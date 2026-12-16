import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { handleTelegramMediaRelay, fetchTelegramMediaStream, MAX_MEDIA_BYTES, MEDIA_TIMEOUT_MS } from '../controllers/telegramMedia.controller.js';
import { handleTelegramAction } from '../controllers/telegramIht.controller.js';
import { verifyHermesHMAC } from '../middleware/hermesAuth.middleware.js';
import { verifyIhs } from '../middleware/verifyIhs.middleware.js';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';
import { ApiNonce } from '../models/apiNonce.model.js';
import { Asset } from '../models/asset.model.js';
import { User } from '../models/user.model.js';
import { IHT_AUDIENCE, IHT_ISSUER, normalizeTelegramUpdate } from '../services/iht.service.js';
import { COMMAND_REGISTRY } from '../config/commandRegistry.js';

describe('Telegram Media Relay (B2 photo handoff)', () => {
    const TEST_HMAC_SECRET = 'test-hmac-secret-12345';
    const TEST_HANDOFF_SECRET = 'test-handoff-secret-67890';
    const TEST_BOT_TOKEN = '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11';

    before(() => {
        process.env.HERMES_HMAC_SECRET = TEST_HMAC_SECRET;
        process.env.TELEGRAM_HANDOFF_SECRET = TEST_HANDOFF_SECRET;
        process.env.TELEGRAM_BOT_TOKEN = TEST_BOT_TOKEN;
    });

    after(() => {
        delete process.env.HERMES_HMAC_SECRET;
        delete process.env.TELEGRAM_HANDOFF_SECRET;
        delete process.env.TELEGRAM_BOT_TOKEN;
    });

    function mockRes() {
        const headers: Record<string, string> = {};
        const res: any = {
            statusCode: 200,
            body: null,
            headers,
            status(c: number) { res.statusCode = c; return res; },
            json(d: any) { res.body = d; return res; },
            setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; },
            send(buf: any) { res.body = buf; return res; }
        };
        return res;
    }

    function signHmac(method: string, path: string, bodyObj: any, timestamp: number, nonce: string) {
        const bodyStr = JSON.stringify(bodyObj);
        const rawBody = Buffer.from(bodyStr, 'utf-8');
        const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
        const canonical = `${method}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`;
        const signature = crypto.createHmac('sha256', TEST_HMAC_SECRET).update(canonical).digest('hex');
        return { signature, rawBody, bodyStr };
    }

    function makeIht(payload: Record<string, any>, expiresAtSecondsFromNow = 30) {
        const iat = Math.floor(Date.now() / 1000);
        return jwt.sign({
            iss: IHT_ISSUER,
            aud: IHT_AUDIENCE,
            sub: payload.telegramId || 'tg-user-1',
            jti: payload.jti || 'jti-test-1',
            iat,
            exp: iat + expiresAtSecondsFromNow,
            updateId: payload.updateId || 5001,
            messageHash: payload.messageHash || 'hash-1',
            updateKind: payload.updateKind || 'message',
            purpose: payload.purpose || 'action',
            allowedAction: payload.allowedAction || 'asset.lookup',
            intentHash: payload.intentHash || null
        }, TEST_HANDOFF_SECRET, { algorithm: 'HS256' });
    }

    it('verifyHermesHMAC validates signature and rejects invalid HMAC or timestamp', async () => {
        const now = Math.floor(Date.now() / 1000);
        const nonce = crypto.randomUUID();
        const bodyObj = { ihs: 'test', mediaFileId: 'f1' };
        const { signature, rawBody } = signHmac('POST', '/api/v1/telegram/media', bodyObj, now, nonce);

        // Stub ApiNonce create
        (ApiNonce as any).create = async () => ({ nonce });

        // Valid HMAC
        let nextCalled = false;
        const reqValid: any = {
            method: 'POST',
            baseUrl: '/api/v1',
            path: '/telegram/media',
            headers: {
                'x-hermes-signature': signature,
                'x-hermes-timestamp': String(now),
                'x-hermes-nonce': nonce
            },
            rawBody,
            body: bodyObj
        };
        const resValid = mockRes();
        await verifyHermesHMAC(reqValid, resValid, () => { nextCalled = true; });
        assert.equal(nextCalled, true, 'valid HMAC should pass');

        // Invalid signature
        const reqBadSig: any = {
            ...reqValid,
            headers: { ...reqValid.headers, 'x-hermes-signature': '0000badbadbad' }
        };
        const resBadSig = mockRes();
        await verifyHermesHMAC(reqBadSig, resBadSig, () => { assert.fail('should not call next'); });
        assert.equal(resBadSig.statusCode, 401);
        assert.equal(resBadSig.body.error, 'Invalid HMAC signature');
    });

    it('rejects expired or consumed IHT, or unknown jti', async () => {
        const jti = 'jti-consumed-1';
        const updateId = 8801;
        const iht = makeIht({ jti, updateId });

        // Stub consumed record
        (IdentityHandoff as any).findOne = async ({ jti: queryJti }: any) => {
            if (queryJti === jti) {
                return {
                    jti,
                    status: 'consumed',
                    updateId,
                    telegramId: 'tg-user-1',
                    messageHash: 'hash-1',
                    updateKind: 'message',
                    purpose: 'action',
                    expiresAt: new Date(Date.now() + 10000)
                };
            }
            return null;
        };

        const req: any = {
            body: { ihs: iht, mediaFileId: 'file-1' }
        };
        const res = mockRes();
        await handleTelegramMediaRelay(req, res, (e) => { throw e; });
        assert.equal(res.statusCode, 401);
        assert.equal(res.body.reason, 'ihs_consumed');

        // Unknown jti
        const unknownIht = makeIht({ jti: 'jti-unknown', updateId: 8802 });
        const reqUnknown: any = { body: { ihs: unknownIht, mediaFileId: 'file-1' } };
        const resUnknown = mockRes();
        await handleTelegramMediaRelay(reqUnknown, resUnknown, (e) => { throw e; });
        assert.equal(resUnknown.statusCode, 401);
        assert.equal(resUnknown.body.reason, 'unknown_jti');

        // Expired by date
        (IdentityHandoff as any).findOne = async () => ({
            jti: 'jti-exp',
            status: 'issued',
            updateId: 8803,
            telegramId: 'tg-user-1',
            messageHash: 'hash-1',
            updateKind: 'message',
            purpose: 'action',
            expiresAt: new Date(Date.now() - 5000)
        });
        const expIht = makeIht({ jti: 'jti-exp', updateId: 8803 }, 60);
        const reqExp: any = { body: { ihs: expIht, mediaFileId: 'file-1' } };
        const resExp = mockRes();
        await handleTelegramMediaRelay(reqExp, resExp, (e) => { throw e; });
        assert.equal(resExp.statusCode, 401);
        assert.equal(resExp.body.reason, 'ihs_expired');
    });

    it('rejects unauthorized mediaFileId mismatch against IHT normalized payload', async () => {
        const jti = 'jti-mismatch-1';
        const updateId = 8804;
        const iht = makeIht({ jti, updateId });

        (IdentityHandoff as any).findOne = async () => ({
            jti,
            status: 'issued',
            updateId,
            telegramId: 'tg-user-1',
            messageHash: 'hash-1',
            updateKind: 'message',
            purpose: 'action',
            allowedAction: 'asset.lookup',
            intentHash: null,
            expiresAt: new Date(Date.now() + 20000)
        });

        (TelegramUpdateLog as any).findOne = async () => ({
            updateId,
            normalizedContent: { mediaFileId: 'authorized-file-id-777' }
        });

        const req: any = {
            body: { ihs: iht, mediaFileId: 'unauthorized-free-file-id' }
        };
        const res = mockRes();
        await handleTelegramMediaRelay(req, res, (e) => { throw e; });
        assert.equal(res.statusCode, 403);
        assert.equal(res.body.error, 'media_file_id_mismatch');
    });

    it('streams media without exposing Bot Token, enforces size and content-type, does not consume IHT', async () => {
        const jti = 'jti-stream-1';
        const updateId = 8805;
        const targetFileId = 'AgACAgUAAxkBAAIC...';
        const iht = makeIht({ jti, updateId });

        let handoffStatus = 'issued';
        const handoffDoc = {
            jti,
            status: handoffStatus,
            updateId,
            telegramId: 'tg-user-1',
            messageHash: 'hash-1',
            updateKind: 'message',
            purpose: 'action',
            allowedAction: 'asset.lookup',
            intentHash: null,
            expiresAt: new Date(Date.now() + 25000)
        };
        (IdentityHandoff as any).findOne = async () => handoffDoc;

        (TelegramUpdateLog as any).findOne = async () => ({
            updateId,
            normalizedContent: { mediaFileId: targetFileId }
        });

        const dummyJpegBytes = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]);

        // Mock fetch custom implementation
        const requestedUrls: string[] = [];
        const mockFetch = async (url: string | URL | Request, init?: any) => {
            const urlStr = String(url);
            requestedUrls.push(urlStr);
            if (urlStr.includes('/getFile?')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        result: {
                            file_id: targetFileId,
                            file_path: 'photos/file_99.jpg',
                            file_size: dummyJpegBytes.length
                        }
                    })
                } as any;
            }
            if (urlStr.includes('/photos/file_99.jpg')) {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers({ 'content-type': 'image/jpeg' }),
                    arrayBuffer: async () => dummyJpegBytes.buffer
                } as any;
            }
            return { ok: false, status: 404 } as any;
        };

        const req: any = {
            body: { ihs: iht, mediaFileId: targetFileId },
            _customFetch: mockFetch
        };
        const res = mockRes();
        await handleTelegramMediaRelay(req, res, (e) => { throw e; });

        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['content-type'], 'image/jpeg');
        assert.equal(res.headers['cache-control'], 'no-store, no-cache, must-revalidate, proxy-revalidate');
        assert.ok(Buffer.isBuffer(res.body));
        assert.deepEqual(res.body, dummyJpegBytes);

        // Security assertion: Bot token never leaks to response
        const resBodyString = res.body.toString();
        assert.equal(resBodyString.includes(TEST_BOT_TOKEN), false);
        assert.equal(JSON.stringify(res.headers).includes(TEST_BOT_TOKEN), false);

        // IHT status was NOT changed
        assert.equal(handoffDoc.status, 'issued', 'media relay MUST NOT consume or change IHT state');
    });

    it('rejects oversized file or disallowed content type', async () => {
        // 1. Oversized
        const mockFetchOversized = async (url: string | URL | Request) => {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ok: true,
                    result: {
                        file_id: 'big-1',
                        file_path: 'photos/big.jpg',
                        file_size: 15 * 1024 * 1024 // 15MB > 10MB
                    }
                })
            } as any;
        };
        const resBig = await fetchTelegramMediaStream('big-1', TEST_BOT_TOKEN, mockFetchOversized as any);
        assert.equal(resBig.ok, false);
        assert.equal(resBig.status, 413);
        assert.equal(resBig.error, 'file_size_exceeded');

        // 2. Disallowed content-type
        const mockFetchHtml = async (url: string | URL | Request) => {
            const urlStr = String(url);
            if (urlStr.includes('/getFile?')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        result: { file_id: 'bad-type', file_path: 'docs/page.html', file_size: 100 }
                    })
                } as any;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'text/html' }),
                arrayBuffer: async () => Buffer.from('<html></html>').buffer
            } as any;
        };
        const resType = await fetchTelegramMediaStream('bad-type', TEST_BOT_TOKEN, mockFetchHtml as any);
        assert.equal(resType.ok, false);
        assert.equal(resType.status, 415);
        assert.equal(resType.error, 'unsupported_media_type');
    });

    it('handles Telegram API timeout or failure gracefully', async () => {
        const mockFetchTimeout = async () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
        };
        const resTimeout = await fetchTelegramMediaStream('timeout-file', TEST_BOT_TOKEN, mockFetchTimeout as any);
        assert.equal(resTimeout.ok, false);
        assert.equal(resTimeout.status, 504);
        assert.equal(resTimeout.error, 'telegram_timeout');
    });

    it('rejects when the declared Content-Length alone exceeds 10MB, before consuming the body', async () => {
        let bodyTouched = false;
        const mockFetch = async (url: string | URL | Request) => {
            const urlStr = String(url);
            if (urlStr.includes('/getFile?')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, result: { file_id: 'cl-big', file_path: 'photos/cl.jpg', file_size: 100 } })
                } as any;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers({
                    'content-type': 'image/jpeg',
                    'content-length': String(15 * 1024 * 1024) // 15MB declared
                }),
                // Must never be reached: the Content-Length pre-check rejects first
                arrayBuffer: async () => { bodyTouched = true; throw new Error('body must not be read'); }
            } as any;
        };
        const res = await fetchTelegramMediaStream('cl-big', TEST_BOT_TOKEN, mockFetch as any);
        assert.equal(res.ok, false);
        assert.equal(res.status, 413);
        assert.equal(res.error, 'file_size_exceeded');
        assert.equal(bodyTouched, false, 'body must not be consumed when Content-Length pre-check fails');
    });

    it('enforces the 10MB cap DURING the streaming read when Content-Length is absent, and cancels the stream', async () => {
        // No content-length header; the stream itself exceeds the cap
        const chunkSize = Math.ceil((MAX_MEDIA_BYTES + 1) / 2); // 2 chunks → total > 10MB
        const chunks = [new Uint8Array(chunkSize), new Uint8Array(chunkSize)];
        const stream = new ReadableStream<Uint8Array>({
            start(c) {
                for (const ch of chunks) c.enqueue(ch);
                c.close();
            }
        });
        const realReader = stream.getReader();
        let cancelCalled = false;
        const bodyObj = {
            getReader: () => ({
                read: () => realReader.read(),
                cancel: async () => { cancelCalled = true; return realReader.cancel(); }
            })
        };

        const mockFetch = async (url: string | URL | Request) => {
            const urlStr = String(url);
            if (urlStr.includes('/getFile?')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, result: { file_id: 'stream-big', file_path: 'photos/s.jpg', file_size: 100 } })
                } as any;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'image/jpeg' }), // no content-length
                body: bodyObj
            } as any;
        };
        const res = await fetchTelegramMediaStream('stream-big', TEST_BOT_TOKEN, mockFetch as any);
        assert.equal(res.ok, false);
        assert.equal(res.status, 413);
        assert.equal(res.error, 'file_size_exceeded');
        assert.equal(cancelCalled, true, 'stream reader must be cancelled when the cap is exceeded mid-read');
    });

    it('rejects when the actual body exceeds 10MB despite a wrong (small) Content-Length', async () => {
        const chunkSize = Math.ceil((MAX_MEDIA_BYTES + 1) / 2);
        const chunks = [new Uint8Array(chunkSize), new Uint8Array(chunkSize)];
        const stream = new ReadableStream<Uint8Array>({
            start(c) {
                for (const ch of chunks) c.enqueue(ch);
                c.close();
            }
        });
        const realReader = stream.getReader();
        let cancelCalled = false;
        const bodyObj = {
            getReader: () => ({
                read: () => realReader.read(),
                cancel: async () => { cancelCalled = true; return realReader.cancel(); }
            })
        };

        const mockFetch = async (url: string | URL | Request) => {
            const urlStr = String(url);
            if (urlStr.includes('/getFile?')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, result: { file_id: 'cl-wrong', file_path: 'photos/w.jpg', file_size: 100 } })
                } as any;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers({
                    'content-type': 'image/jpeg',
                    'content-length': '100' // wrong: actual body is > 10MB
                }),
                body: bodyObj
            } as any;
        };
        const res = await fetchTelegramMediaStream('cl-wrong', TEST_BOT_TOKEN, mockFetch as any);
        assert.equal(res.ok, false);
        assert.equal(res.status, 413);
        assert.equal(res.error, 'file_size_exceeded');
        assert.equal(cancelCalled, true);
    });

    it('aborts the download when the single 10s deadline is exhausted (download gets no fresh window)', async () => {
        const realNow = Date.now.bind(Date);
        const base = realNow();
        let drift = 0;
        Date.now = () => base + drift;
        try {
            const mockFetch = async (url: string | URL | Request, init?: any) => {
                const urlStr = String(url);
                if (urlStr.includes('/getFile?')) {
                    // After getFile completes, push the clock PAST the single deadline
                    drift = MEDIA_TIMEOUT_MS + 1000;
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({ ok: true, result: { file_id: 'dl-slow', file_path: 'photos/dl.jpg', file_size: 10 } })
                    } as any;
                }
                // Simulate a slow download; the remaining-time timer (0ms left) must abort it
                await new Promise(r => setTimeout(r, 50));
                if (init?.signal?.aborted) {
                    const err = new Error('aborted');
                    err.name = 'AbortError';
                    throw err;
                }
                throw new Error('download was NOT aborted although the shared deadline had passed');
            };
            const res = await fetchTelegramMediaStream('dl-slow', TEST_BOT_TOKEN, mockFetch as any);
            assert.equal(res.ok, false);
            assert.equal(res.status, 504);
            assert.equal(res.error, 'telegram_timeout');
        } finally {
            Date.now = realNow;
        }
    });

    it('rejects a disallowed MIME type (image/gif) served by a real body stream', async () => {
        const chunk = new Uint8Array([0x47, 0x49, 0x46]);
        const stream = new ReadableStream<Uint8Array>({
            start(c) {
                c.enqueue(chunk);
                c.close();
            }
        });
        const mockFetch = async (url: string | URL | Request) => {
            const urlStr = String(url);
            if (urlStr.includes('/getFile?')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, result: { file_id: 'gif-1', file_path: 'photos/x.gif', file_size: 3 } })
                } as any;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'image/gif' }),
                body: { getReader: () => stream.getReader() }
            } as any;
        };
        const res = await fetchTelegramMediaStream('gif-1', TEST_BOT_TOKEN, mockFetch as any);
        assert.equal(res.ok, false);
        assert.equal(res.status, 415);
        assert.equal(res.error, 'unsupported_media_type');
    });

    it('leaves IHT status issued even when the media fetch fails (oversized), and leaks no token', async () => {
        const jti = 'jti-fail-1';
        const updateId = 8807;
        const iht = makeIht({ jti, updateId });
        const handoffDoc = {
            jti,
            status: 'issued',
            updateId,
            telegramId: 'tg-user-1',
            messageHash: 'hash-1',
            updateKind: 'message',
            purpose: 'action',
            allowedAction: 'asset.lookup',
            intentHash: null,
            expiresAt: new Date(Date.now() + 20000)
        };
        (IdentityHandoff as any).findOne = async () => handoffDoc;
        (TelegramUpdateLog as any).findOne = async () => ({ updateId, normalizedContent: { mediaFileId: 'big-file-9' } });

        const mockFetch = async (url: string | URL | Request) => {
            if (String(url).includes('/getFile?')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, result: { file_id: 'big-file-9', file_path: 'photos/big.jpg', file_size: 15 * 1024 * 1024 } })
                } as any;
            }
            return { ok: false, status: 404 } as any;
        };

        const req: any = { body: { ihs: iht, mediaFileId: 'big-file-9' }, _customFetch: mockFetch };
        const res = mockRes();
        await handleTelegramMediaRelay(req, res, (e) => { throw e; });
        assert.equal(res.statusCode, 413);
        assert.equal(res.body.error, 'file_size_exceeded');
        assert.equal(handoffDoc.status, 'issued', 'IHT state must remain issued after a failed media fetch');
        assert.equal(JSON.stringify(res.body).includes(TEST_BOT_TOKEN), false, 'error body must not leak the Bot Token');
    });

    it('treats a non-function _customFetch as unusable and falls back to global fetch (HTTP input cannot control the injector)', async () => {
        const jti = 'jti-inject-1';
        const updateId = 8808;
        const iht = makeIht({ jti, updateId });
        (IdentityHandoff as any).findOne = async () => ({
            jti,
            status: 'issued',
            updateId,
            telegramId: 'tg-user-1',
            messageHash: 'hash-1',
            updateKind: 'message',
            purpose: 'action',
            allowedAction: 'asset.lookup',
            intentHash: null,
            expiresAt: new Date(Date.now() + 20000)
        });
        (TelegramUpdateLog as any).findOne = async () => ({ updateId, normalizedContent: { mediaFileId: 'f-1' } });

        const origFetch = globalThis.fetch;
        let globalFetchCalled = false;
        (globalThis as any).fetch = async () => {
            globalFetchCalled = true;
            return { ok: false, status: 404 } as any;
        };
        try {
            const req: any = { body: { ihs: iht, mediaFileId: 'f-1' }, _customFetch: 'attacker-injected-string' };
            const res = mockRes();
            await handleTelegramMediaRelay(req, res, (e) => { throw e; });
            assert.equal(globalFetchCalled, true, 'non-function injection must fall back to global fetch');
            assert.equal(res.statusCode, 502, 'failed getFile surfaces as generic telegram_getfile_failed');
            assert.equal(res.body.error, 'telegram_getfile_failed');
        } finally {
            (globalThis as any).fetch = origFetch;
        }
    });

    it('Hermes can still use the IHT for asset.lookup after fetching media', async () => {
        const jti = 'jti-flow-1';
        const updateId = 8806;
        const fileId = 'photo-file-xyz';
        const normalized = normalizeTelegramUpdate({
            kind: 'message',
            mediaFileId: fileId
        });
        const messageHash = crypto.createHash('sha256').update(JSON.stringify(normalized, Object.keys(normalized).sort())).digest('hex');
        // The IHT claim must carry the same intentHash the record binds to,
        // otherwise the claim↔record binding check rejects it (403).
        const intentHash = crypto.createHash('sha256').update(`v1|asset.lookup|${JSON.stringify({ query: null })}`).digest('hex');

        const iht = makeIht({
            jti,
            updateId,
            telegramId: 'tg-user-1',
            messageHash,
            purpose: 'action',
            allowedAction: 'asset.lookup',
            intentHash
        });

        let status = 'issued';
        const handoffDoc = {
            jti,
            status,
            updateId,
            telegramId: 'tg-user-1',
            messageHash,
            updateKind: 'message',
            purpose: 'action',
            allowedAction: 'asset.lookup',
            intentHash,
            deliveryAttempts: 1,
            expiresAt: new Date(Date.now() + 25000),
            endpoint: undefined as any,
            consumedAt: undefined as any
        };

        (IdentityHandoff as any).findOne = async () => handoffDoc;
        (TelegramUpdateLog as any).findOne = async () => ({ updateId, normalizedContent: normalized });

        // Step 1: Hermes requests media
        const dummyJpg = Buffer.from([0xFF, 0xD8, 0xFF]);
        const mockFetch = async (url: string | URL | Request) => {
            if (String(url).includes('/getFile?')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, result: { file_id: fileId, file_path: 'p.jpg', file_size: 3 } })
                } as any;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'image/jpeg' }),
                arrayBuffer: async () => dummyJpg.buffer
            } as any;
        };

        const mediaReq: any = { body: { ihs: iht, mediaFileId: fileId }, _customFetch: mockFetch };
        const mediaRes = mockRes();
        await handleTelegramMediaRelay(mediaReq, mediaRes, (e) => { throw e; });
        assert.equal(mediaRes.statusCode, 200);
        assert.equal(handoffDoc.status, 'issued', 'handoff still issued after media fetch');

        // Step 2: Hermes extracts barcode and calls asset.lookup using the SAME IHT
        // Stub verifyIhs prerequisite models
        const userDoc = {
            _id: 'user-db-id',
            telegramId: 'tg-user-1',
            role: 'technician',
            branchId: 'branch-A',
            isActive: true,
            status: 'Active',
            useCustomPermissions: false,
            customPermissions: []
        };
        (User as any).findOne = async () => userDoc;

        (IdentityHandoff as any).findOneAndUpdate = async (filter: any, update: any) => {
            if (filter.status === 'issued') {
                handoffDoc.status = 'consumed';
                handoffDoc.endpoint = update.$set.endpoint;
                handoffDoc.consumedAt = update.$set.consumedAt;
                return handoffDoc;
            }
            return null;
        };

        (Asset as any).find = () => ({
            limit: () => Promise.resolve([{
                _id: '69a45010c62dc66c69587040',
                name: 'Decoded Scanner Item',
                alias: 'DSI-1',
                serial: 'SN-DECODED-123',
                status: 'active',
                branchId: 'branch-A'
            }])
        });

        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        (RolePermission as any).findOne = async () => null;

        try {
            const actionEntry = COMMAND_REGISTRY.find(e => e.registryKey === 'asset.lookup')!;
            const verifyMiddleware = verifyIhs('action', actionEntry);

            const actionReq: any = {
                body: {
                    ihs: iht,
                    action: 'asset.lookup',
                    normalizedPayload: normalized,
                    payload: { query: 'SN-DECODED-123' }
                }
            };
            const actionRes = mockRes();
            let verifyPassed = false;
            await verifyMiddleware(actionReq, actionRes, () => { verifyPassed = true; });

            assert.equal(verifyPassed, true, 'verifyIhs passed after media fetch');
            assert.equal(handoffDoc.status, 'consumed', 'handoff consumed during action call');

            await handleTelegramAction(actionReq, actionRes, (e) => { throw e; });
            assert.equal(actionRes.body.success, true);
            assert.equal(actionRes.body.action, 'asset.lookup');
            assert.equal(actionRes.body.result[0].serial, 'SN-DECODED-123');
        } finally {
            (RolePermission as any).findOne = origRP;
        }
    });
});
