import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { User } from '../models/user.model.js';
import { verifyIhtClaims } from '../services/iht.service.js';
import { CommandRegistryEntry, argsForUpdate, deriveIntentHash } from '../config/commandRegistry.js';
import { COMMAND_REGISTRY } from '../config/commandRegistry.js';
import { rebindPayloadAgainstCanonical } from '../controllers/telegramIht.controller.js';
import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';

declare global {
    namespace Express {
        interface Request {
            ihs?: IhtResolvedContext;
        }
    }
}

/** Resolved IHT context attached to req.ihs after successful verifyIhs. */
export interface IhtResolvedContext {
    handoff: InstanceType<typeof IdentityHandoff>;
    user: InstanceType<typeof User>;
    claims: Record<string, any>;
}

/**
 * verifyIhs — the SINGLE IHT consumption authority (design §3.2, §3.3).
 *
 * Mounted on all three IHT-accepting endpoints. All validation is
 * read-only; the atomic consume is the final, only mutating step.
 * A validation failure NEVER spends a still-valid IHT.
 */

export type IhsEndpoint = 'action' | 'session_assert' | 'pairing_link';

const PURPOSE_FOR_ENDPOINT: Record<IhsEndpoint, string> = {
    action: 'action',
    session_assert: 'session',
    pairing_link: 'pairing'
};

interface VerifyIhsContext {
    endpoint: IhsEndpoint;
    /** For /action: the request action + payload, for intent recompute. */
    action?: string;
    payload?: Record<string, unknown>;
    registryEntry?: CommandRegistryEntry;
}

export async function verifyIhsHandler(
    req: Request,
    res: Response,
    next: NextFunction,
    ctx: VerifyIhsContext
): Promise<void> {
    const body = req.body as { ihs?: string; action?: string; payload?: Record<string, unknown>; normalizedPayload?: Record<string, unknown>; tokenHash?: string };
    const ihs = body?.ihs;

    if (!ihs || typeof ihs !== 'string') {
        res.status(401);
        res.json({ success: false, error: 'ihs_validation_failed', reason: 'missing_ihs', ihsStateAfterRequest: 'none' });
        return;
    }

    // ---- Steps 1–3: signature, iss/aud, time bounds (read-only, no record) ----
    let claims: Record<string, any>;
    try {
        // Record needed for binding checks; fetch it first (step 4) but only
        // after signature-level checks can run without it. We fetch the record
        // to validate time bounds + unknown-jti, then run full binding.
        // (Design §3.3 orders: signature → iss/aud → time → record lookup.)
        claims = jwtVerifyStep(ihs);
    } catch (err: any) {
        return failPreConsume(res, err.reason ?? 'ihs_validation_failed', 401);
    }

    // ---- Step 4: record lookup (read) ----
    const handoff = await IdentityHandoff.findOne({ jti: claims.jti });
    if (!handoff) {
        return failPreConsume(res, 'unknown_jti', 401);
    }
    if (handoff.status === 'revoked') {
        return failPreConsume(res, 'ihs_revoked', 401, 'ihsStateAfterRequest', 'terminal');
    }
    if (handoff.status === 'consumed') {
        return failPreConsume(res, `already_consumed:${handoff.endpoint ?? 'unknown'}`, 401, 'ihsStateAfterRequest', 'terminal');
    }
    if (handoff.expiresAt.getTime() <= Date.now()) {
        return failPreConsume(res, 'ihs_expired', 401, 'ihsStateAfterRequest', 'expired_by_clock');
    }

    // ---- Step 5: claim ↔ record binding ----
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
        // Binding mismatch: high-severity, IHT NOT consumed.
        if (err.severity === 'high') {
            console.error('[verifyIhs] HIGH-SEVERITY integrity event: IHT binding mismatch', {
                jti: claims.jti,
                field: err.message
            });
        }
        return failPreConsume(res, err.reason ?? 'ihs_binding_mismatch', 403);
    }

    // ---- Step 6: payload hash + updateKind + purpose/action/intent + user ----
    // 6a. Payload hash recompute (design §3.3 step 6): Hermes echoes back the
    //     `normalizedPayload` it received in the handoff delivery. The backend
    //     re-hashes it with the frozen §2.3 normalization and compares to the
    //     IHT messageHash. Any substitution (compromised Hermes, TH1) fails
    //     here WITHOUT consuming the IHT.
    const normalizedPayload = body?.normalizedPayload;
    if (!normalizedPayload || typeof normalizedPayload !== 'object' || Array.isArray(normalizedPayload)) {
        return failPreConsume(res, 'ihs_missing_normalized_payload', 403, 'ihsStateAfterRequest', 'issued');
    }
    const recomputedHash = computePayloadHash(normalizedPayload);
    if (recomputedHash !== handoff.messageHash) {
        console.error('[verifyIhs] payload hash mismatch (IHT unspent)', {
            jti: claims.jti,
            expected: handoff.messageHash,
            got: recomputedHash
        });
        return failPreConsume(res, 'ihs_message_hash_mismatch', 403, 'ihsStateAfterRequest', 'issued');
    }

    // 6b. updateKind allowed for endpoint: all three endpoints accept all three
    //     kinds; pairing additionally requires zone-2 content (enforced at
    //     issuance by the registry — a pairing IHT was only issued for the
    //     pairing grammar, and its messageHash binds that content).

    // 6c. Purpose + action binding (design R8 §3.3 step 6, §2.5).
    const expectedPurpose = PURPOSE_FOR_ENDPOINT[ctx.endpoint];
    if (claims.purpose !== expectedPurpose) {
        return failPreConsume(res, 'ihs_purpose_mismatch', 403, 'ihsStateAfterRequest', 'issued');
    }
    if (ctx.endpoint === 'action') {
        // Zone-1 only: allowedAction must be non-null and match the request action.
        if (!handoff.allowedAction) {
            // Free-text (zone 3) IHT can never produce a business action (design §2.5, T13).
            return failPreConsume(res, 'ihs_action_not_allowed', 403, 'ihsStateAfterRequest', 'issued');
        }
        const reqAction = ctx.action ?? body?.action;
        if (handoff.allowedAction !== reqAction) {
            return failPreConsume(res, 'ihs_action_not_allowed', 403, 'ihsStateAfterRequest', 'issued');
        }
        // Resolve the registry entry once; used by both intent re-derivation
        // (6c) and canonical payload re-binding (6c.5).
        const entry = COMMAND_REGISTRY.find(e => e.action === handoff.allowedAction);
        if (handoff.intentHash) {
            // intentHash: re-derive the args from the verified message content
            // (normalizedPayload) through the registry grammar, recompute, compare.
            // This proves the presented payload is the exact interpretation of the
            // message that authorized the IHT — not a Hermes-chosen action.
            if (!entry || !entry.renderCanonical) {
                return failPreConsume(res, 'ihs_intent_mismatch', 403, 'ihsStateAfterRequest', 'issued');
            }
            const args = extractArgsFromNormalized(entry, normalizedPayload, handoff.updateKind);
            if (!args) {
                // Message content does not re-match the registry grammar →
                // the payload is not the authorizing interpretation.
                return failPreConsume(res, 'ihs_intent_mismatch', 403, 'ihsStateAfterRequest', 'issued');
            }
            const recomputed = deriveIntentHash(entry.registryKey, entry.renderCanonical(args));
            if (recomputed !== handoff.intentHash) {
                return failPreConsume(res, 'ihs_intent_mismatch', 403, 'ihsStateAfterRequest', 'issued');
            }
        }
        // 6c.5 — canonical payload re-binding (design PHASE_1B_B2_ZONE1_
        // ACTIONS_DESIGN.md §1): the Hermes-supplied payload must not deviate
        // from the message-authorized args. PRE-consume: a deviation fails
        // with 400 ihs_payload_not_bound and the IHT state stays 'issued',
        // so a corrected payload can still spend it.
        if (entry) {
            const payload = ctx.payload ?? (body?.payload ?? {});
            if (!rebindPayloadAgainstCanonical(handoff.allowedAction, entry, handoff, normalizedPayload, payload, res)) {
                return; // response already written; IHT unspent
            }
        }
    }

    // 6d. Resolve the linked User (design §3.3 step 6).
    const user = await User.findOne({
        telegramId: handoff.telegramId,
        isActive: true,
        status: 'Active'
    });
    if (!user) {
        return failPreConsume(res, 'ihs_no_linked_active_user', 403, 'ihsStateAfterRequest', 'issued');
    }

    // ---- Step 7: atomic consumption gate (last step, the only mutation) ----
    const now = new Date();
    const consumed = await IdentityHandoff.findOneAndUpdate(
        { _id: handoff._id, status: 'issued', expiresAt: { $gt: now } },
        { $set: { status: 'consumed', consumedAt: now, endpoint: ctx.endpoint } },
        { new: true }
    );
    if (!consumed) {
        // Race lost or expiry between check and gate — IHT not available.
        return failPreConsume(res, 'ihs_consumption_race_lost', 401, 'ihsStateAfterRequest', 'consumed_or_expired');
    }

    // Post-consumption: mark the TelegramUpdateLog as processed (audit fix;
    // failure here is a log-level anomaly — the IHT is already spent).
    await TelegramUpdateLog.updateOne(
        { updateId: handoff.updateId },
        { $set: { status: 'processed' } }
    ).catch(() => { /* audit anomaly, resolved by §4.6 reconciler */ });

    // ---- Step 8: attach context ----
    req.ihs = { handoff: consumed, user, claims };
    next();
}

/** Steps 1–3 of §3.3: signature / iss/aud / time — throws with `.reason`. */
function jwtVerifyStep(ihs: string): Record<string, any> {
    const secret = process.env.TELEGRAM_HANDOFF_SECRET;
    if (!secret) {
        const e: any = new Error('IHT signing secret not configured');
        e.reason = 'ihs_secret_missing';
        throw e;
    }
    let claims: Record<string, any>;
    try {
        claims = jwt.verify(ihs, secret, {
            algorithms: ['HS256'],
            issuer: 'inventory-backend-ingress',
            audience: 'inventory-backend-action'
        }) as Record<string, any>;
    } catch (err: any) {
        const e: any = new Error(err.message ?? 'invalid signature');
        if (err.name === 'TokenExpiredError') e.reason = 'ihs_expired';
        else if (err.name === 'NotBeforeError') e.reason = 'ihs_future_issued';
        else if (err.name === 'JsonWebTokenError') e.reason = 'invalid_signature';
        else if (err.name === 'TokenInvalidError') e.reason = 'wrong_issuer_audience';
        else e.reason = 'ihs_validation_failed';
        throw e;
    }

    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.iat === 'number' && claims.iat > now + 5) {
        const e: any = new Error('iat in the future beyond clock-skew tolerance');
        e.reason = 'ihs_future_issued';
        throw e;
    }
    if (typeof claims.exp === 'number' && typeof claims.iat === 'number' && claims.exp - claims.iat > 30) {
        const e: any = new Error('IHT TTL exceeds maximum');
        e.reason = 'ihs_ttl_exceeded';
        throw e;
    }
    return claims;
}

function failPreConsume(res: Response, reason: string, status: number, ...kv: Array<string | string>): void {
    const payload: Record<string, unknown> = { success: false, error: 'ihs_validation_failed', reason };
    for (let i = 0; i < kv.length; i += 2) {
        payload[kv[i]] = kv[i + 1];
    }
    res.status(status);
    res.json(payload);
}

/**
 * Recompute the §2.3 messageHash over an echoed normalized payload:
 * sha256(JSON.stringify(obj, keysSorted)) — identical to the issuance-time
 * computeMessageHash when obj equals the normalized object issued with the IHT.
 */
function computePayloadHash(normalizedPayload: Record<string, unknown>): string {
    const json = JSON.stringify(normalizedPayload, Object.keys(normalizedPayload).sort());
    return crypto.createHash('sha256').update(json).digest('hex');
}

/**
 * Re-derive registry args from verified message content (the echoed
 * normalizedPayload) through the frozen grammar matchers — the SAME shared
 * derivation (argsForUpdate) that ran at issuance, so the IHT-bound intent
 * hash matches byte-for-byte, including the media (photo/document) grammar.
 */
function extractArgsFromNormalized(
    entry: CommandRegistryEntry,
    normalizedPayload: Record<string, unknown>,
    updateKind: string
): Record<string, string> | null {
    return argsForUpdate(entry, {
        kind: updateKind as 'message' | 'edited_message' | 'callback_query',
        text: normalizedPayload.text as string | null | undefined,
        mediaFileId: normalizedPayload.mediaFileId as string | null | undefined,
        callbackData: normalizedPayload.data as string | null | undefined
    });
}

export function verifyIhs(endpoint: IhsEndpoint, registryEntry?: CommandRegistryEntry) {
    return (req: Request, res: Response, next: NextFunction) =>
        verifyIhsHandler(req, res, next, { endpoint, registryEntry });
}
