import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';
import { classifyUpdate, CommandRegistryEntry, deriveIntentHash } from '../config/commandRegistry.js';
import { classifyUpdateIdDuplicateError } from './updateIdReconciliation.service.js';

/**
 * B2 Identity Handoff Token (IHT) service (design §2, §4.7).
 *
 * The IHT is a backend-signed JWT (HS256) that transports verified Telegram
 * identity evidence to Hermes. It is NOT an authorization token — authorization
 * is re-evaluated by the backend on every presentation (§7.2).
 */

export const IHT_ISSUER = 'inventory-backend-ingress';
export const IHT_AUDIENCE = 'inventory-backend-action';
export const IHT_MAX_TTL_SECONDS = 30;

export interface NormalizedTelegramUpdate {
    kind: 'message' | 'edited_message' | 'callback_query';
    // callback_query
    data?: string | null;
    // message / edited_message
    text?: string | null;
    caption?: string | null;
    entities?: unknown;
    parse_mode?: string | null;
    command?: string | null;
    args?: string | null;
    /**
     * B2 READ-ONLY media: largest-size photo file_id (or document file_id)
     * of the update, when present. Internal transport only — never exposed
     * to Telegram or the user. Lets the Hermes agent fetch + decode the
     * barcode/QR; the backend re-validates any decoded value at
     * /telegram/action.
     */
    mediaFileId?: string | null;
    messageId: number | null;
    chatId: string | null;
}

/**
 * Deterministic JSON normalization of the Telegram message payload (design §2.3).
 * Frozen contract: any change invalidates all previously issued IHTs.
 */
export function normalizeTelegramUpdate(update: {
    kind: 'message' | 'edited_message' | 'callback_query';
    text?: string | null;
    caption?: string | null;
    entities?: unknown;
    parse_mode?: string | null;
    mediaFileId?: string | null;
    callbackData?: string | null;
    messageId: number | null;
    chatId: string | null;
}): NormalizedTelegramUpdate {
    if (update.kind === 'callback_query') {
        return {
            kind: 'callback_query',
            data: update.callbackData ?? null,
            messageId: update.messageId,
            chatId: update.chatId
        };
    }
    const command = typeof update.text === 'string' && update.text.startsWith('/')
        ? update.text.split(' ')[0]
        : null;
    const args = typeof update.text === 'string' && update.text.startsWith('/')
        ? update.text.substring(1)
        : null;
    return {
        kind: update.kind,
        text: update.text ?? null,
        caption: update.caption ?? null,
        entities: update.entities ?? null,
        parse_mode: update.parse_mode ?? null,
        command,
        args,
        mediaFileId: update.mediaFileId ?? null,
        messageId: update.messageId,
        chatId: update.chatId
    };
}

/** messageHash = sha256(JSON.stringify(normalized, sortedKeys)). */
export function computeMessageHash(normalized: NormalizedTelegramUpdate): string {
    const json = JSON.stringify(normalized, Object.keys(normalized).sort());
    return crypto.createHash('sha256').update(json).digest('hex');
}

export interface IhtIssuanceInput {
    updateId: number;
    telegramId: string;
    chatId?: string | null;
    messageId?: number | null;
    normalized: NormalizedTelegramUpdate;
    entry: CommandRegistryEntry;
    args: Record<string, string> | null;
}

export interface IhtIssuanceResult {
    ok: boolean;
    failureReason?: string;
    handoffId?: string;
    /** Persisted on the record at issuance; reused across retries and crash-resume (AC-2). */
    deliveryId?: string;
    /**
     * In-memory only: the signed IHT JWT, handed to the delivery service.
     * Never persisted, never logged, never sent to Telegram or the user.
     */
    ihsToken?: string;
}

/**
 * Issue an IHT for a verified Telegram update (design §2.4, §4.7).
 *
 * Concurrency safety (AC-2): the partial-unique index on updateId (filter
 * status: 'issued') guarantees at most one outstanding IHT per update. A
 * concurrent issuance fails E11000 → fail closed, logged `failed`.
 */
export async function issueIHTForUpdate(input: IhtIssuanceInput): Promise<IhtIssuanceResult> {
    const secret = process.env.TELEGRAM_HANDOFF_SECRET;
    if (!secret) {
        return { ok: false, failureReason: 'ihs_secret_missing' };
    }

    const registryKey = input.entry.registryKey;
    const canonical = input.entry.renderCanonical && input.args ? input.entry.renderCanonical(input.args) : null;
    const intentHash = deriveIntentHash(registryKey, canonical);
    const messageHash = computeMessageHash(input.normalized);

    const now = Math.floor(Date.now() / 1000);
    const jti = crypto.randomUUID();
    const iat = now;
    const exp = iat + IHT_MAX_TTL_SECONDS;

    // AC-3 historical uniqueness (design R9 §4.5): at most ONE IdentityHandoff
    // record per updateId, ever. The permanent unique updateId index enforces
    // this at DB level; this application-level guard blocks re-issuance up front
    // when ANY record for the updateId exists (defense-in-depth; keeps the
    // common path off E11000).
    // Runs only when a DB connection is live (unit tests stay DB-less,
    // matching the controller's readyState pattern); the reconciler (W1)
    // enforces the same check before deferred issuance.
    if (mongoose.connection.readyState === 1) {
        const existing = await IdentityHandoff.findOne({ updateId: input.updateId });
        if (existing) {
            return { ok: false, failureReason: 'ihs_update_already_issued' };
        }
    }

    const claims = {
        iss: IHT_ISSUER,
        aud: IHT_AUDIENCE,
        sub: input.telegramId,
        jti,
        iat,
        exp,
        updateId: input.updateId,
        chatId: input.chatId ?? undefined,
        messageId: input.messageId ?? undefined,
        messageHash,
        updateKind: input.normalized.kind,
        purpose: input.entry.purpose,
        allowedAction: input.entry.action,
        intentHash
    };
    const ihs = jwt.sign(claims, secret, { algorithm: 'HS256' });

    try {
        const handoff = await IdentityHandoff.create({
            jti,
            updateId: input.updateId,
            telegramId: input.telegramId,
            chatId: input.chatId ?? undefined,
            messageId: input.messageId ?? undefined,
            messageHash,
            updateKind: input.normalized.kind,
            purpose: input.entry.purpose,
            allowedAction: input.entry.action ?? undefined,
            intentHash: intentHash ?? undefined,
            status: 'issued',
            deliveryId: crypto.randomUUID(),
            deliveryAttempts: 0,
            deliveryState: 'pending',
            issuedAt: new Date(),
            expiresAt: new Date(exp * 1000)
        });
        // The IHT travels only via the delivery transport (design §3.1); it is
        // never persisted, never logged in plaintext, never exposed to Telegram.
        return { ok: true, handoffId: handoff._id.toString(), deliveryId: handoff.deliveryId ?? undefined, ihsToken: ihs };
    } catch (dbError: any) {
        if (dbError.code === 11000) {
            // E11000 last resort (design §4.5.2, R9 AC-3): the permanent unique
            // updateId index rejected the insert. Diagnose the existing record:
            // a terminal/out-of-window record → historical duplicate; an
            // in-window issued record → concurrent race. Fail closed either way
            // (no second record, no 5xx — the webhook answers 200).
            const classified = await classifyUpdateIdDuplicateError(dbError, input.updateId);
            return {
                ok: false,
                failureReason: classified ?? 'ihs_issuance_conflict'
            };
        }
        throw dbError;
    }
}

/**
 * Deferred issuance for crash window W1 (design §4.7): re-issue an IHT for a
 * `received` log that has no IdentityHandoff record, deterministically from the
 * stored normalizedContent. The 30 s TTL restarts from the deferred issuance time.
 */
export async function issueIHTForLog(log: {
    updateId: number;
    telegramId?: string | null;
    chatId?: string | null;
    messageId?: number | null;
    normalizedContent?: unknown;
    registryKey?: string | null;
}): Promise<IhtIssuanceResult> {
    if (!log.normalizedContent || !log.telegramId) {
        return { ok: false, failureReason: 'normalized_content_missing' };
    }
    const normalized = log.normalizedContent as NormalizedTelegramUpdate;
    // Re-classify through the frozen registry (deterministic; same result as ingress).
    const { entry, args } = classifyUpdate({
        kind: normalized.kind,
        text: normalized.text,
        mediaFileId: normalized.mediaFileId,
        callbackData: normalized.data
    });
    const result = await issueIHTForUpdate({
        updateId: log.updateId,
        telegramId: log.telegramId,
        chatId: log.chatId,
        messageId: log.messageId ?? null,
        normalized,
        entry,
        args
    });
    if (!result.ok) {
        // Guarded by status: a concurrent worker may have already moved the log
        // to 'issued' (its deferred issuance won the E11000 race); only touch
        // logs still 'received' (I11 concurrency, design §4.7).
        await TelegramUpdateLog.updateOne(
            { updateId: log.updateId, status: 'received' },
            { $set: { status: 'failed', failedReason: result.failureReason ?? 'deferred_issuance_failed' } }
        ).catch(() => { /* log-level anomaly; handoff-level is source of truth */ });
    }
    return result;
}

/**
 * Re-sign an IHT deterministically from a persisted IdentityHandoff record
 * (crash-resume, design §4.7 Query B). The IHT is intentionally never
 * persisted; all claims are reconstructable from the record. The 30 s window
 * restarts, but jti, binding and deliveryId are unchanged (invariant 5).
 */
export function rebuildIhtFromRecord(handoff: {
    jti: string;
    updateId: number;
    telegramId: string;
    chatId?: string | null;
    messageId?: number | null;
    messageHash: string;
    updateKind: string;
    purpose: string;
    allowedAction?: string | null;
    intentHash?: string | null;
}, ttlSeconds: number = IHT_MAX_TTL_SECONDS): string | null {
    const secret = process.env.TELEGRAM_HANDOFF_SECRET;
    if (!secret) return null;
    const iat = Math.floor(Date.now() / 1000);
    return jwt.sign({
        iss: IHT_ISSUER,
        aud: IHT_AUDIENCE,
        sub: handoff.telegramId,
        jti: handoff.jti,
        iat,
        exp: iat + ttlSeconds,
        updateId: handoff.updateId,
        chatId: handoff.chatId ?? undefined,
        messageId: handoff.messageId ?? undefined,
        messageHash: handoff.messageHash,
        updateKind: handoff.updateKind,
        purpose: handoff.purpose,
        allowedAction: handoff.allowedAction ?? null,
        intentHash: handoff.intentHash ?? null
    }, secret, { algorithm: 'HS256' });
}

/**
 * Decode + verify the IHT claims (design §3.3 steps 1–3, 5).
 * Returns the verified claims or throws a descriptive Error with `reason` set.
 * All checks are read-only — no record state is mutated here.
 */
export function verifyIhtClaims(ihs: string, handoff: {
    jti: string;
    telegramId: string;
    updateId: number;
    chatId?: string | null;
    messageId?: number | null;
    messageHash: string;
    updateKind: string;
    purpose: string;
    allowedAction?: string | null;
    intentHash?: string | null;
}): Record<string, any> {
    const secret = process.env.TELEGRAM_HANDOFF_SECRET;
    if (!secret) {
        const e: any = new Error('IHT signing secret not configured');
        e.reason = 'ihs_secret_missing';
        throw e;
    }
    let claims: jwt.JwtPayload;
    try {
        claims = jwt.verify(ihs, secret, {
            algorithms: ['HS256'],
            issuer: IHT_ISSUER,
            audience: IHT_AUDIENCE
        }) as jwt.JwtPayload;
    } catch (err: any) {
        const e: any = new Error(err.message ?? 'invalid signature');
        e.reason = err.name === 'TokenExpiredError' ? 'ihs_expired' : 'invalid_signature';
        if (err.name === 'JsonWebTokenError') e.reason = 'invalid_signature';
        if (err.name === 'NotBeforeError') e.reason = 'ihs_future_issued';
        if (err.name === 'TokenInvalidError') e.reason = 'wrong_issuer_audience';
        if (err.name === 'JsonWebTokenError') e.reason = 'invalid_signature';
        throw e;
    }

    const now = Math.floor(Date.now() / 1000);
    // Time bounds (§3.3 step 3): exp > now (jwt.verify already enforced),
    // iat <= now, and TTL cap.
    if (typeof claims.iat === 'number' && claims.iat > now + 5) {
        const e: any = new Error('iat in the future beyond clock-skew tolerance');
        e.reason = 'ihs_future_issued';
        throw e;
    }
    if (typeof claims.exp === 'number' && typeof claims.iat === 'number' && claims.exp - claims.iat > IHT_MAX_TTL_SECONDS) {
        const e: any = new Error('IHT TTL exceeds maximum');
        e.reason = 'ihs_ttl_exceeded';
        throw e;
    }

    // Claim ↔ record binding (§3.3 step 5).
    if (claims.jti !== handoff.jti) bindingMismatch('jti');
    if (String(claims.sub) !== handoff.telegramId) bindingMismatch('telegramId');
    if (Number(claims.updateId) !== handoff.updateId) bindingMismatch('updateId');
    if (handoff.chatId && claims.chatId !== undefined && String(claims.chatId) !== handoff.chatId) bindingMismatch('chatId');
    if (handoff.messageId !== null && handoff.messageId !== undefined && claims.messageId !== undefined && Number(claims.messageId) !== handoff.messageId) bindingMismatch('messageId');
    if (claims.messageHash !== handoff.messageHash) bindingMismatch('messageHash');
    if (claims.updateKind !== handoff.updateKind) bindingMismatch('updateKind');
    if (claims.purpose !== handoff.purpose) bindingMismatch('purpose');
    if ((claims.allowedAction ?? null) !== (handoff.allowedAction ?? null)) bindingMismatch('allowedAction');
    if ((claims.intentHash ?? null) !== (handoff.intentHash ?? null)) bindingMismatch('intentHash');

    return claims;
}

function bindingMismatch(field: string): never {
    const e: any = new Error(`IHT claim/record binding mismatch on ${field}`);
    e.reason = 'ihs_binding_mismatch';
    e.severity = 'high';
    throw e;
}
