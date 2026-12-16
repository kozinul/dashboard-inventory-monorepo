import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { TelegramSession } from '../models/telegramSession.model.js';
import { User } from '../models/user.model.js';
import { Permission } from '../config/rolePermissions.config.js';

/**
 * Telegram Session Assertion service.
 *
 * A session assertion is a short-lived (max 60 s) JWT that carries verified
 * Telegram identity to the backend's own inventory API. It is signed with a
 * DEDICATED secret, TELEGRAM_SESSION_SECRET, that is distinct from
 * TELEGRAM_HANDOFF_SECRET (design §3 secret-key segregation). There is NO
 * fallback to any other secret.
 *
 * The assertion is NOT an authorization token. On every use the backend
 * re-resolves the live User (active status, branch, permissions, current
 * Telegram binding) — it never trusts a role/branch/permission claim.
 */

export const SESSION_ISSUER = 'inventory-backend-ingress';
export const SESSION_AUDIENCE = 'inventory-backend-session';
/** Hard cap: a session assertion may never live longer than 60 seconds. */
export const SESSION_MAX_TTL_SECONDS = 60;

/** Fresh User document shape attached to req.user after verification. */
export interface ResolvedSessionUser {
    _id: import('mongoose').Types.ObjectId;
    role: string;
    branchId: unknown;
    isActive: boolean;
    status: string;
    telegramId?: string | null;
    useCustomPermissions?: boolean;
    customPermissions?: Permission[];
    [key: string]: unknown;
}

export interface VerifiedSession {
    /** The live, freshly-resolved user (authorization source of truth). */
    user: ResolvedSessionUser;
    /** Merged permissions for the user's CURRENT role + custom overrides. */
    permissions: Permission[];
    /** The user's CURRENT branch scope (null = global). */
    branchId: unknown;
    claims: jwt.JwtPayload;
}

interface SignAssertionInput {
    /** The IHT handoff that authorized this session (for the registry link). */
    ihsJti: string;
    /** Live, backend-resolved user (never a Hermes-supplied claim). */
    user: { _id: unknown; telegramId?: string | null };
    /** The verified Telegram identity bound to this session. */
    telegramId: string;
    /** Override for tests; defaults to the 60 s cap. */
    ttlSeconds?: number;
}

/**
 * Mint a session assertion signed with TELEGRAM_SESSION_SECRET and register
 * its jti in the TelegramSession registry.
 *
 * Returns the signed JWT plus the registry doc, or a failure reason.
 * There is NO fallback to any other secret — a missing secret is a hard 500.
 */
export async function signSessionAssertion(
    input: SignAssertionInput
): Promise<{ ok: true; assertion: string; assertionJti: string; expiresIn: number; doc: unknown } | { ok: false; reason: string }> {
    const secret = process.env.TELEGRAM_SESSION_SECRET;
    if (!secret) {
        return { ok: false, reason: 'session_secret_missing' };
    }

    const ttl = Math.min(input.ttlSeconds ?? SESSION_MAX_TTL_SECONDS, SESSION_MAX_TTL_SECONDS);
    const assertionJti = crypto.randomUUID();
    const now = Math.floor(Date.now() / 1000);

    const assertion = jwt.sign({
        iss: SESSION_ISSUER,
        aud: SESSION_AUDIENCE,
        sub: String(input.user._id),
        jti: assertionJti,
        iat: now,
        exp: now + ttl,
        telegramId: input.telegramId
    }, secret, { algorithm: 'HS256' });

    try {
        const doc = await TelegramSession.create({
            assertionJti,
            userId: input.user._id,
            ihsJti: input.ihsJti,
            telegramId: input.telegramId,
            issuedAt: new Date(),
            expiresAt: new Date(Date.now() + ttl * 1000),
            revoked: false
        });
        return { ok: true, assertion, assertionJti, expiresIn: ttl, doc };
    } catch (dbError: any) {
        // The assertion jti is a fresh UUID; a collision is not expected.
        // Fail closed — do not mint an unregistered assertion.
        if (dbError?.code === 11000) {
            return { ok: false, reason: 'registry_collision' };
        }
        throw dbError;
    }
}

/**
 * Verify a presented session assertion and re-resolve the live user.
 *
 * All checks, in order:
 *  1. Signature (HS256, TELEGRAM_SESSION_SECRET — no fallback).
 *  2. iss / aud.
 *  3. exp (jwt enforces) + TTL cap (exp - iat <= 60 s).
 *  4. sub is a valid ObjectId.
 *  5. jti registered in TelegramSession and not revoked / expired.
 *  6. Live User lookup: exists, isActive === true, status === 'Active'.
 *  7. user.telegramId still matches the assertion's telegramId claim
 *     (catches unlink / rebind in the interim).
 *
 * On success the caller receives a VerifiedSession whose `user`,
 * `permissions`, and `branchId` all come from the CURRENT database state —
 * never from the token. On failure a thrown Error carries `.reason`.
 */
export async function verifySessionAssertion(
    assertion: string,
    getPermissions: (user: ResolvedSessionUser) => Promise<Permission[]>
): Promise<VerifiedSession> {
    const secret = process.env.TELEGRAM_SESSION_SECRET;
    if (!secret) {
        const e: any = new Error('session signing secret not configured');
        e.reason = 'session_secret_missing';
        throw e;
    }

    let claims: jwt.JwtPayload;
    try {
        claims = jwt.verify(assertion, secret, {
            algorithms: ['HS256'],
            issuer: SESSION_ISSUER,
            audience: SESSION_AUDIENCE
        }) as jwt.JwtPayload;
    } catch (err: any) {
        const e: any = new Error(err.message ?? 'invalid assertion');
        e.reason =
            err.name === 'TokenExpiredError' ? 'session_expired'
            : err.name === 'NotBeforeError' ? 'session_future_issued'
            : err.name === 'TokenInvalidError' ? 'wrong_issuer_audience'
            : 'session_invalid_signature';
        throw e;
    }

    // TTL cap: even a valid-signature token that outlives the 60 s cap is
    // rejected (defense against an issuer mis-configuration).
    if (typeof claims.exp === 'number' && typeof claims.iat === 'number' && claims.exp - claims.iat > SESSION_MAX_TTL_SECONDS) {
        const e: any = new Error('session assertion TTL exceeds maximum');
        e.reason = 'session_ttl_exceeded';
        throw e;
    }

    // sub must be a valid ObjectId before we trust it into a User lookup.
    if (!mongoose.Types.ObjectId.isValid(String(claims.sub))) {
        const e: any = new Error('session assertion subject is not a valid user id');
        e.reason = 'session_bad_subject';
        throw e;
    }

    // jti registry: must exist, not revoked, not expired.
    const registry = await TelegramSession.findOne({ assertionJti: claims.jti });
    if (!registry) {
        const e: any = new Error('assertion jti not registered');
        e.reason = 'session_unknown_jti';
        throw e;
    }
    if (registry.revoked) {
        const e: any = new Error('assertion revoked');
        e.reason = 'session_revoked';
        throw e;
    }
    if (registry.expiresAt.getTime() <= Date.now()) {
        const e: any = new Error('assertion expired');
        e.reason = 'session_expired';
        throw e;
    }

    // Live user resolution: current active status, branch, permissions.
    const user = await User.findById(claims.sub).select('-password');
    if (!user) {
        const e: any = new Error('session subject user no longer exists');
        e.reason = 'session_user_missing';
        throw e;
    }
    if (user.isActive !== true || user.status !== 'Active') {
        const e: any = new Error('session subject user is not active');
        e.reason = 'session_user_inactive';
        throw e;
    }
    // Telegram identity must still match — unlink or rebind in the interim
    // voids the assertion (the user.telegramId was cleared / changed).
    if (claims.telegramId === undefined || String(user.telegramId ?? '') !== String(claims.telegramId)) {
        const e: any = new Error('telegram identity no longer matches the session subject');
        e.reason = 'session_identity_mismatch';
        throw e;
    }

    const resolved = user as unknown as ResolvedSessionUser;
    const permissions = await getPermissions(resolved);
    return {
        user: resolved,
        permissions,
        branchId: user.branchId ?? null,
        claims
    };
}

/**
 * Revoke every unrevoked session assertion for a user / telegram identity.
 * Marks records (audit-retained), never deletes. Idempotent.
 *
 * Used on Telegram unlink and on deactivation.
 */
export async function revokeSessions(opts: {
    userId?: unknown;
    telegramId?: string;
    reason: string;
}): Promise<number> {
    const filter: Record<string, unknown> = { revoked: false };
    if (opts.userId !== undefined) filter.userId = opts.userId;
    if (opts.telegramId !== undefined) filter.telegramId = opts.telegramId;
    const result = await TelegramSession.updateMany(
        filter,
        { $set: { revoked: true, revokedAt: new Date(), revokeReason: opts.reason } }
    );
    return result.modifiedCount;
}

/**
 * Revoke a single session assertion by its jti. Marks the record
 * (audit-retained), never deletes. Idempotent: an already-revoked or
 * unknown jti is a no-op reporting 0.
 *
 * Used by POST /telegram/session/revoke (design §6.2) — the explicit,
 * operator-driven revocation path.
 */
export async function revokeSessionByJti(jti: string, reason: string): Promise<number> {
    const result = await TelegramSession.updateOne(
        { assertionJti: jti, revoked: false },
        { $set: { revoked: true, revokedAt: new Date(), revokeReason: reason } }
    );
    return result.modifiedCount;
}

/**
 * Registry cleanup without destroying audit evidence: mark unrevoked
 * assertions whose TTL has elapsed as revoked with reason 'expired'.
 * No TTL index, no delete — records are retained for the audit log.
 * Intended to run from a backend timer.
 */
export async function sweepExpiredSessions(now: Date = new Date()): Promise<number> {
    const result = await TelegramSession.updateMany(
        { revoked: false, expiresAt: { $lt: now } },
        { $set: { revoked: true, revokedAt: now, revokeReason: 'expired' } }
    );
    return result.modifiedCount;
}

/**
 * Startup configuration validation for the session-assertion secret.
 * There is NO fallback to any other secret.
 *
 * Returns true when configured; false otherwise. The caller decides the
 * policy (in this app: log an error and refuse to start, see index.ts).
 */
export function validateSessionSecretConfigured(): boolean {
    return Boolean(process.env.TELEGRAM_SESSION_SECRET);
}
