import crypto from 'crypto';
import mongoose from 'mongoose';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { rebuildIhtFromRecord } from './iht.service.js';

/**
 * Backend → Hermes IHT delivery (design §3.1, §8.4).
 *
 * - Authenticated internal HTTP channel (verifyHermesHMAC contract, Stage 1A).
 * - deliveryId is persisted in the IdentityHandoff record at issuance and
 *   reused unchanged across retries and crash-resume (design §4.7 invariant 5, AC-2).
 * - Hermes deduplicates on deliveryId; a repeated delivery is re-acknowledged
 *   without reprocessing.
 * - Retry budget: 20 s total (exponential backoff 500 ms / 1 s / 2 s),
 *   because the IHT expires at 30 s and delivery after expiry is pointless.
 * - The IHT is NEVER sent to a Telegram user and never appears in any
 *   Telegram-facing response (design §3.1 "Why not Telegram sendMessage").
 */

export const DELIVERY_RETRY_DELAYS_MS = [500, 1000, 2000];
export const DELIVERY_TOTAL_BUDGET_MS = 20_000;

/**
 * R9 AC-4 §4.5a — advisory delivery lease. The worker that reserved the last
 * attempt number owns the lease for DELIVERY_LEASE_MS (covers the 20 s retry
 * budget). Advisory: the atomic counter reservation is the monotonicity
 * guarantee; the lease only bounds how many workers may be active per record.
 */
export const DELIVERY_LEASE_MS = 30_000;

/** Result of an atomic delivery-attempt reservation (§4.5a). */
export interface DeliveryReservation {
    /** False when another worker holds the counter/lease (0 docs updated). */
    reserved: boolean;
    /** The reserved attempt number (expected+1) when reserved. */
    attempt: number | null;
    /** Lease token (workerId) when reserved and persisted. */
    lease: string | null;
}

/**
 * R9 AC-4 §4.5a — single-document atomic attempt reservation + advisory lease.
 *
 *  - counter condition `deliveryAttempts: expected`: a peer that already
 *    advanced the counter makes this update match 0 docs → reservation lost;
 *  - lease condition (`deliveryLeaseUntil` null or <= now): while a live
 *    lease is held by anyone, no reservation is admitted;
 *  - the reserved number is read back from the SAME update result, so
 *    reservation + number are one atomic operation (crash between the two
 *    is impossible); a crash AFTER reservation still counts the number —
 *    it becomes an observed gap, never a reuse.
 *
 * Degrade: without a live DB connection the reservation is a no-op that
 * assumes a single writer (unit tests / single-process setups). This is a
 * documented limit, NOT a substitute for the guard in multi-process
 * deployments (§4.5a "single active worker per record").
 */
export async function reserveDeliveryAttempt(
    jti: string | undefined,
    expected: number,
    leaseOwner: string,
    leaseMs: number = DELIVERY_LEASE_MS
): Promise<DeliveryReservation> {
    if (!jti) {
        // Token jti unreadable AND no live DB connection: degraded single-writer
        // mode — fall back to the pre-reservation counter semantics so the
        // send loop still works (documented limit, §4.5a).
        return mongoose.connection.readyState === 1
            ? { reserved: false, attempt: null, lease: null }
            : { reserved: true, attempt: expected + 1, lease: null };
    }
    if (mongoose.connection.readyState !== 1) {
        return { reserved: true, attempt: expected + 1, lease: null };
    }
    const res = await IdentityHandoff.findOneAndUpdate(
        {
            jti,
            deliveryState: 'pending',
            deliveryAttempts: expected,
            // A live lease held by ANYONE else blocks; the same worker may
            // re-reserve its own next number after a send failure (its retries
            // must not be starved by its own advisory lease).
            $or: [
                { deliveryLeaseOwner: null },
                { deliveryLeaseOwner: leaseOwner },
                { deliveryLeaseUntil: { $lte: new Date() } }
            ]
        },
        {
            $inc: { deliveryAttempts: 1 },
            $set: {
                deliveryLeaseOwner: leaseOwner,
                deliveryLeaseUntil: new Date(Date.now() + leaseMs)
            }
        },
        { new: true }
    );
    if (!res) return { reserved: false, attempt: null, lease: null };
    return { reserved: true, attempt: res.deliveryAttempts, lease: leaseOwner };
}

export type FetchImpl = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

const defaultFetch: FetchImpl = async (url, init) => {
    const res = await fetch(url, init);
    const text = await res.text();
    return { ok: res.ok, status: res.status, text: async () => text };
};

function handoffEndpointUrl(): string {
    return process.env.HERMES_HANDOFF_URL || 'http://hermes-gateway/internal/telegram/handoff';
}

/**
 * Build the Hermes HMAC-authenticated request for a handoff delivery
 * (mirrors the verifyHermesHMAC canonical string: method\npath\ntimestamp\nnonce\nsha256(rawBody)).
 */
export function buildHandoffRequest(opts: {
    deliveryId: string;
    attempt: number;
    ihsToken: string;
    normalizedPayload: unknown;
    issuedAt: number; // unix seconds
    expiresAt: number; // unix seconds
    path?: string;
    timestampOverride?: number;
    nonceOverride?: string;
}): { url: string; method: string; headers: Record<string, string>; body: string } {
    const url = handoffEndpointUrl();
    const path = opts.path ?? new URL(url).pathname;
    const body = JSON.stringify({
        ihs: opts.ihsToken,
        normalizedPayload: opts.normalizedPayload,
        deliveryId: opts.deliveryId,
        attempt: opts.attempt,
        issuedAt: opts.issuedAt,
        expiresAt: opts.expiresAt
    });
    const rawBody = Buffer.from(body, 'utf-8');
    const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
    const timestamp = opts.timestampOverride ?? Math.floor(Date.now() / 1000);
    const nonce = opts.nonceOverride ?? crypto.randomUUID();
    const secret = process.env.HERMES_HMAC_SECRET || '';
    const canonicalString = `POST\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`;
    const signature = crypto.createHmac('sha256', secret).update(canonicalString).digest('hex');
    return {
        url,
        method: 'POST',
        headers: {
            'X-Hermes-Signature': signature,
            'X-Hermes-Timestamp': String(timestamp),
            'X-Hermes-Nonce': nonce,
            'Content-Type': 'application/json'
        },
        body
    };
}

export interface DeliveryOutcome {
    delivered: boolean;
    attempts: number;
    lastError?: string;
}

/**
 * Deliver a handoff to Hermes with bounded retries (same deliveryId, attempt
 * increments). `fetchImpl` is injectable for tests; `sleep` for backoff.
 *
 * R9 AC-4 (§4.5a): every outbound request is preceded by an atomic attempt
 * reservation (reserveDeliveryAttempt) — no send without a completed
 * reservation. A lost reservation means a peer worker is active: this
 * worker stands down (re-reads the counter, takes the next free number, or
 * exits without marking `failed` while a peer owns the lease). Terminal
 * writes are fenced on the reserved counter value so a stale worker can
 * never overwrite state a peer has advanced.
 */
export async function deliverHandoff(opts: {
    handoffId: string;
    deliveryId: string;
    startAttempt: number;
    ihsToken: string;
    normalizedPayload: unknown;
    issuedAt: number;
    expiresAt: number;
    fetchImpl?: FetchImpl;
    sleep?: (ms: number) => Promise<void>;
    nowMs?: () => number;
    /** §4.5a worker-lease token; defaults to a per-call worker id. */
    workerId?: string;
}): Promise<DeliveryOutcome> {
    const fetchImpl = opts.fetchImpl ?? defaultFetch;
    const sleep = opts.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));
    const nowMs = opts.nowMs ?? (() => Date.now());
    const start = nowMs();
    const workerId = opts.workerId ?? `worker-${crypto.randomUUID()}`;

    // Counter value BEFORE the first send (record.deliveryAttempts on resume,
    // 0 on fresh issuance). The first reservation takes startAttempt+1.
    let expected = opts.startAttempt;
    let highWater = expected; // highest counter value this worker reserved
    let lastSentAttempt: number | null = null;
    let lastRound: 'send_fail' | 'lease_lost' | null = null;
    let lastError: string | undefined;

    for (let i = 0; i <= DELIVERY_RETRY_DELAYS_MS.length; i++) {
        // Stop if we would exceed the total retry budget.
        if (i > 0 && nowMs() - start >= DELIVERY_TOTAL_BUDGET_MS) break;

        // Reconcile with peers: a fresh counter read (when a DB is live)
        // keeps our reservation monotonic even after a crash-resume race
        // (C13–C16: the reserved-but-unsent number of a crashed peer stays
        // spent — an observed gap, never reused).
        const jti = jtiFromToken(opts);
        if (mongoose.connection.readyState === 1 && jti) {
            const rec = await IdentityHandoff.findOne({ jti }, { deliveryState: 1, deliveryAttempts: 1 });
            if (rec && rec.deliveryState !== 'pending') {
                // A peer completed the delivery (or it was revoked/expired):
                // stand down WITHOUT marking failed (§4.5a C16).
                return { delivered: false, attempts: rec.deliveryAttempts, lastError: 'delivery_state_terminal' };
            }
            if (rec) expected = Math.max(rec.deliveryAttempts, expected);
        }

        // AC-4: atomic reservation BEFORE the outbound request.
        const res = await reserveDeliveryAttempt(jti, expected, workerId);
        if (!res.reserved || res.attempt === null) {
            // Lost the counter/lease race — a peer is active (C16). Stand down
            // for this round; the next round re-reads the counter and may take
            // the next free number ("reserves N+2" semantics).
            lastRound = 'lease_lost';
            lastError = 'delivery_lease_lost';
            const delay = DELIVERY_RETRY_DELAYS_MS[i];
            if (delay === undefined) break;
            await sleep(delay);
            continue;
        }
        lastRound = 'send_fail';
        const attempt = res.attempt;
        highWater = attempt;
        expected = attempt; // keep advancing when no peer/DB read is available
        lastSentAttempt = attempt;

        const req = buildHandoffRequest({
            deliveryId: opts.deliveryId,
            attempt,
            ihsToken: opts.ihsToken,
            normalizedPayload: opts.normalizedPayload,
            issuedAt: opts.issuedAt,
            expiresAt: opts.expiresAt
        });

        let status = 0;
        try {
            const res2 = await fetchImpl(req.url, {
                method: req.method,
                headers: req.headers,
                body: req.body
            });
            status = res2.status;
            if (res2.ok && status === 200) {
                // Fenced terminal write: only the worker that reserved this
                // counter value may close the record (AC-4 §4.5a fencing).
                // deliveryAttempts was persisted by the reservation ($inc);
                // D6: attempts made = the reserved number.
                await IdentityHandoff.updateOne(
                    { _id: opts.handoffId, deliveryState: 'pending', deliveryAttempts: attempt },
                    { $set: { deliveryState: 'delivered', deliveryAttempts: attempt, deliveryLeaseOwner: null, deliveryLeaseUntil: null } }
                );
                return { delivered: true, attempts: attempt };
            }
            lastError = `Hermes responded ${status}`;
        } catch (err: any) {
            lastError = `delivery transport error: ${err?.message ?? err}`;
        }

        const delay = DELIVERY_RETRY_DELAYS_MS[i];
        if (delay === undefined) break;
        // Do not sleep past IHT expiry.
        const nowSec = Math.floor(nowMs() / 1000);
        if (nowSec + delay / 1000 >= opts.expiresAt) break;
        await sleep(delay);
    }

    // Mark failed only when our last action was a real (reserved) send
    // failure. If we merely lost the lease race, a peer is doing the work —
    // leave the record pending (C16 stand-down, no premature failed).
    if (lastRound === 'lease_lost') {
        return { delivered: false, attempts: highWater, lastError: lastError ?? 'delivery_lease_lost' };
    }
    if (lastSentAttempt !== null) {
        await IdentityHandoff.updateOne(
            { _id: opts.handoffId, deliveryState: 'pending', deliveryAttempts: lastSentAttempt },
            {
                $set: {
                    deliveryState: 'failed',
                    deliveryAttempts: lastSentAttempt,
                    deliveryLastError: lastError ?? 'unknown',
                    deliveryLeaseOwner: null,
                    deliveryLeaseUntil: null
                }
            }
        );
    }
    return { delivered: false, attempts: lastSentAttempt ?? expected, lastError };
}

/**
 * Best-effort jti extraction from a signed IHT header (for peer reconciliation
 * when only the token is available). Returns undefined when it cannot be
 * read; the reservation then keys on the caller-supplied jti.
 */
export function jtiFromToken(opts: { ihsToken: string }): string | undefined {
    const parts = opts.ihsToken.split('.');
    if (parts.length < 2) return undefined;
    // node-jsonwebtoken places `jti` in the PAYLOAD, not the header — check
    // both. This is a read-only extraction for peer reconciliation only;
    // signature/claim verification happens in Hermes (B2 §3.3).
    for (const segment of [parts[0], parts[1]]) {
        try {
            const obj = JSON.parse(Buffer.from(segment, 'base64url').toString('utf-8'));
            if (typeof obj.jti === 'string' && obj.jti) return obj.jti;
        } catch { /* keep looking */ }
    }
    return undefined;
}

/**
 * Crash-resume (design §4.7 Query B): continue delivery for a stranded
 * handoff using the PERSISTENT deliveryId from the record. The IHT is
 * re-signed deterministically from the record (same jti, fresh 30 s
 * window) — no new UUID is minted (invariant 5).
 */
export async function resumeStrandedDelivery(handoff: {
    _id: string | number | { toString(): string };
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
    deliveryId: string;
    deliveryAttempts: number;
    issuedAt: Date;
    expiresAt: Date;
    normalizedContent?: unknown;
}, opts?: {
    fetchImpl?: FetchImpl;
    sleep?: (ms: number) => Promise<void>;
    /** §4.5a worker-lease token (advisory; the counter reservation is the guarantee). */
    workerId?: string;
}): Promise<DeliveryOutcome> {
    const ihsToken = rebuildIhtFromRecord(handoff);
    if (!ihsToken) {
        // Signing secret unavailable: fail closed, leave the record pending.
        return { delivered: false, attempts: handoff.deliveryAttempts, lastError: 'ihs_secret_missing_on_resume' };
    }
    // startAttempt = counter value BEFORE the first send (§4.5a): the first
    // reservation takes deliveryAttempts+1 (monotonic, crash-safe).
    return deliverHandoff({
        handoffId: handoff._id.toString(),
        deliveryId: handoff.deliveryId,
        startAttempt: handoff.deliveryAttempts,
        ihsToken,
        normalizedPayload: handoff.normalizedContent ?? {
            kind: handoff.updateKind,
            messageId: handoff.messageId ?? null,
            chatId: handoff.chatId ?? null
        },
        issuedAt: Math.floor(handoff.issuedAt.getTime() / 1000),
        expiresAt: Math.floor(handoff.expiresAt.getTime() / 1000),
        fetchImpl: opts?.fetchImpl,
        sleep: opts?.sleep,
        workerId: opts?.workerId
    });
}
