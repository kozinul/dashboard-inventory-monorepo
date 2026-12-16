import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';
import { IHT_AUDIENCE, IHT_ISSUER, verifyIhtClaims } from '../services/iht.service.js';

export const MAX_MEDIA_BYTES = 10 * 1024 * 1024; // 10MB limit
export const MEDIA_TIMEOUT_MS = 10000; // 10s timeout
export const ALLOWED_MEDIA_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp'
]);

export type FetchFunction = typeof fetch;

/**
 * Fetch a Telegram media file (getFile → file download) with hard limits:
 * - a single 10s deadline covering BOTH the getFile and download phases,
 * - a 10MB cap enforced during the streaming read (not only after),
 *   so it holds even when Content-Length is absent or wrong,
 * - only JPEG/PNG/WebP MIME types,
 * - file_path validation before building the download URL.
 * The Bot Token is only ever used inside the Telegram URLs built here;
 * no URL, token, or raw error is echoed into the returned error strings.
 */
export async function fetchTelegramMediaStream(
    fileId: string,
    botToken: string,
    fetchImpl: FetchFunction = fetch
): Promise<{ ok: boolean; status?: number; error?: string; contentType?: string; stream?: NodeJS.ReadableStream | ReadableStream<Uint8Array> | null; size?: number; buffer?: Buffer }> {
    // ONE absolute deadline for the whole process (getFile + download).
    const deadline = Date.now() + MEDIA_TIMEOUT_MS;
    const remainingMs = (): number => Math.max(0, deadline - Date.now());

    try {
        const getFileUrl = `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remainingMs());

        let getFileRes: globalThis.Response;
        try {
            getFileRes = await fetchImpl(getFileUrl, {
                method: 'GET',
                signal: controller.signal
            });
        } finally {
            clearTimeout(timer);
        }

        if (!getFileRes.ok) {
            return { ok: false, status: 502, error: 'telegram_getfile_failed' };
        }

        const data: any = await getFileRes.json().catch(() => null);
        if (!data || !data.ok || !data.result || !data.result.file_path) {
            return { ok: false, status: 502, error: 'telegram_file_not_found' };
        }

        const filePath: string = String(data.result.file_path);
        // Security check: reject paths trying directory traversal
        if (filePath.includes('..') || filePath.startsWith('/') || filePath.startsWith('\\')) {
            return { ok: false, status: 502, error: 'invalid_telegram_file_path' };
        }

        const fileSize: number = Number(data.result.file_size || 0);
        if (fileSize > MAX_MEDIA_BYTES) {
            return { ok: false, status: 413, error: 'file_size_exceeded' };
        }

        // Download phase uses the REMAINING time of the same deadline,
        // never a fresh 10-second window.
        const downloadUrl = `https://api.telegram.org/file/bot${botToken}/${filePath}`;
        const downloadController = new AbortController();
        const dlTimer = setTimeout(() => downloadController.abort(), remainingMs());

        let dlRes: globalThis.Response;
        try {
            dlRes = await fetchImpl(downloadUrl, {
                method: 'GET',
                signal: downloadController.signal
            });
        } finally {
            clearTimeout(dlTimer);
        }

        if (!dlRes.ok) {
            return { ok: false, status: 502, error: 'telegram_download_failed' };
        }

        // Pre-check Content-Length before consuming the body. If the header is
        // missing or wrong this still passes — the streaming cap below catches it.
        const contentLengthHeader = dlRes.headers.get('content-length');
        if (contentLengthHeader) {
            const declared = Number(contentLengthHeader);
            if (!isNaN(declared) && declared > MAX_MEDIA_BYTES) {
                return { ok: false, status: 413, error: 'file_size_exceeded' };
            }
        }

        let contentType = dlRes.headers.get('content-type')?.toLowerCase() || '';
        // Fallback or sanitize content-type based on extension if generic
        if (!contentType || contentType === 'application/octet-stream') {
            if (filePath.endsWith('.jpg') || filePath.endsWith('.jpeg')) contentType = 'image/jpeg';
            else if (filePath.endsWith('.png')) contentType = 'image/png';
            else if (filePath.endsWith('.webp')) contentType = 'image/webp';
        }

        // Clean parameters (e.g. image/jpeg; charset=utf-8)
        contentType = contentType.split(';')[0].trim();

        if (!ALLOWED_MEDIA_TYPES.has(contentType)) {
            return { ok: false, status: 415, error: 'unsupported_media_type' };
        }

        // Stream the body and enforce the size cap DURING the read, aborting
        // the download as soon as the limit is exceeded (bounded memory).
        const body: any = (dlRes as any).body;
        const reader = typeof body?.getReader === 'function' ? body.getReader() : null;

        if (!reader) {
            // Fallback for implementations without a readable body
            // (unit-test mocks): consume fully, then cap.
            const arrayBuffer = await dlRes.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            if (buffer.length > MAX_MEDIA_BYTES) {
                return { ok: false, status: 413, error: 'file_size_exceeded' };
            }
            return {
                ok: true,
                contentType,
                buffer,
                size: buffer.length
            };
        }

        const chunks: Uint8Array[] = [];
        let received = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
                received += value.length;
                if (received > MAX_MEDIA_BYTES) {
                    // Stop reading and abort the underlying download early.
                    await reader.cancel().catch(() => { /* stream may already be closed */ });
                    return { ok: false, status: 413, error: 'file_size_exceeded' };
                }
                chunks.push(value);
            }
        }

        const buffer = Buffer.concat(chunks);
        if (buffer.length > MAX_MEDIA_BYTES) {
            return { ok: false, status: 413, error: 'file_size_exceeded' };
        }

        return {
            ok: true,
            contentType,
            buffer,
            size: buffer.length
        };
    } catch (err: any) {
        // Generic error codes only: no URL, no Bot Token, no raw exception text.
        if (err.name === 'AbortError') {
            return { ok: false, status: 504, error: 'telegram_timeout' };
        }
        return { ok: false, status: 502, error: 'telegram_fetch_exception' };
    }
}

/**
 * POST /api/v1/telegram/media
 * Internal endpoint protected by verifyHermesHMAC.
 *
 * Payload:
 * {
 *   "ihs": "<IHT JWT>",
 *   "mediaFileId": "<Telegram file_id>"
 * }
 *
 * Read-only with respect to the IHT: this endpoint NEVER consumes or mutates
 * the IdentityHandoff record; Hermes may still use the same IHT for its
 * authorized action afterwards.
 */
export const handleTelegramMediaRelay = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const ihs = body.ihs;
        const requestedMediaFileId = body.mediaFileId;

        if (!ihs || typeof ihs !== 'string') {
            res.status(401).json({ success: false, error: 'ihs_validation_failed', reason: 'missing_ihs' });
            return;
        }

        if (!requestedMediaFileId || typeof requestedMediaFileId !== 'string') {
            res.status(400).json({ success: false, error: 'bad_request', reason: 'mediaFileId required' });
            return;
        }

        const secret = process.env.TELEGRAM_HANDOFF_SECRET;
        if (!secret) {
            res.status(500).json({ success: false, error: 'ihs_secret_missing' });
            return;
        }

        let claims: any;
        try {
            claims = jwt.verify(ihs, secret, {
                algorithms: ['HS256'],
                audience: IHT_AUDIENCE,
                issuer: IHT_ISSUER
            });
        } catch (err: any) {
            const reason = err.name === 'TokenExpiredError' ? 'ihs_expired' : 'ihs_signature_invalid';
            res.status(401).json({ success: false, error: 'ihs_validation_failed', reason });
            return;
        }

        const handoff = await IdentityHandoff.findOne({ jti: claims.jti });
        if (!handoff) {
            res.status(401).json({ success: false, error: 'ihs_validation_failed', reason: 'unknown_jti' });
            return;
        }

        if (handoff.status !== 'issued') {
            res.status(401).json({
                success: false,
                error: 'ihs_validation_failed',
                reason: handoff.status === 'consumed' ? 'ihs_consumed' : `ihs_${handoff.status}`
            });
            return;
        }

        if (handoff.expiresAt.getTime() <= Date.now()) {
            res.status(401).json({ success: false, error: 'ihs_validation_failed', reason: 'ihs_expired' });
            return;
        }

        // Verify claims binding to handoff record
        try {
            verifyIhtClaims(ihs, {
                jti: handoff.jti,
                telegramId: handoff.telegramId,
                updateId: handoff.updateId,
                chatId: handoff.chatId ?? null,
                messageId: handoff.messageId ?? null,
                messageHash: handoff.messageHash,
                updateKind: handoff.updateKind,
                purpose: handoff.purpose,
                allowedAction: handoff.allowedAction ?? null,
                intentHash: handoff.intentHash ?? null
            });
        } catch (err: any) {
            res.status(403).json({ success: false, error: 'ihs_binding_mismatch', reason: err.reason ?? 'binding_mismatch' });
            return;
        }

        // Retrieve authorized mediaFileId from update log normalized content
        const updateLog = await TelegramUpdateLog.findOne({ updateId: handoff.updateId });
        const normalized = updateLog?.normalizedContent as any;
        const authorizedMediaFileId = normalized?.mediaFileId;

        if (!authorizedMediaFileId) {
            res.status(404).json({ success: false, error: 'no_media_attached_to_iht' });
            return;
        }

        if (requestedMediaFileId !== authorizedMediaFileId) {
            res.status(403).json({ success: false, error: 'media_file_id_mismatch', reason: 'unauthorized_file_id' });
            return;
        }

        const botToken = process.env.TELEGRAM_BOT_TOKEN;
        if (!botToken) {
            res.status(500).json({ success: false, error: 'telegram_bot_token_missing' });
            return;
        }

        // _customFetch is an in-process dependency-injection hook for tests only.
        // It can only be set on the Express Request object by backend code; an
        // external HTTP client cannot influence it (headers/body are irrelevant).
        // Anything that is not a function falls back to the global fetch.
        const injectedFetch: unknown = (req as any)._customFetch;
        const fetchImpl = typeof injectedFetch === 'function' ? injectedFetch : fetch;
        const result = await fetchTelegramMediaStream(authorizedMediaFileId, botToken, fetchImpl as FetchFunction);

        if (!result.ok || !result.buffer) {
            res.status(result.status || 502).json({ success: false, error: result.error || 'media_fetch_failed' });
            return;
        }

        // Relay media without mutating IdentityHandoff state
        res.setHeader('Content-Type', result.contentType || 'image/jpeg');
        res.setHeader('Content-Length', String(result.size));
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.status(200).send(result.buffer);
    } catch (error) {
        next(error);
    }
};
