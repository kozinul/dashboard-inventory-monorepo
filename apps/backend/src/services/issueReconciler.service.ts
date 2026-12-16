import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { OperationLedger } from '../models/operationLedger.model.js';
import { IhtManualReview } from '../models/ihtManualReview.model.js';
import { issueIHTForLog } from './iht.service.js';
import { resumeStrandedDelivery, FetchImpl } from './ihsDelivery.service.js';

/**
 * B2 issuance reconciler (design §4.7, R8).
 *
 * Periodic backend recovery that does NOT depend on Telegram re-delivery:
 *  - Query A: orphan logs (W1) — deferred issuance from stored normalizedContent.
 *  - Query B: stranded handoffs (W2/W3) — delivery resume with the persistent
 *    deliveryId (no new UUID; design §4.7 invariant 5).
 *  - Expired sweep: issued + past expiry → 'expired' + log 'failed'
 *    (expired_before_delivery).
 *  - Ledger escalation: 'started' entries older than the 30-minute SLO window
 *    → 'ambiguous' + manual review record (design §5.3/§5.4, AC-1).
 *
 * Invariants enforced (design §4.7):
 *  1. No two IHTs for the same updateId (partial-unique index + issue only when
 *     no record exists; E11000 fails closed).
 *  2. No permanent loss of un-IHT'd updates (W1 recovered from normalizedContent).
 *  3. Recovery triggered by backend timers, never by Telegram redelivery.
 *  4. No second IHT for an update that already has one.
 *  5. Delivery retries use the same deliveryId for the same IHT.
 */

export const ORPHON_LOG_OLDER_THAN_MS = 10_000;
export const LEDGER_SLO_MS = 30 * 60 * 1000;

export interface ReconcileOptions {
    nowMs?: () => number;
    fetchImpl?: FetchImpl;
}

export interface ReconcileSummary {
    deferredIssuances: number;
    auditLogFixes: number;
    resumedDeliveries: number;
    expiredSweeps: number;
    ledgerEscalations: number;
}

const emptySummary = (): ReconcileSummary => ({
    deferredIssuances: 0,
    auditLogFixes: 0,
    resumedDeliveries: 0,
    expiredSweeps: 0,
    ledgerEscalations: 0
});

/** Query A — orphan logs (W1 deferred issuance / W2 audit fix). */
export async function reconcileOrphanLogs(opts: ReconcileOptions = {}): Promise<ReconcileSummary> {
    const now = new Date(opts.nowMs ? opts.nowMs() : Date.now());
    const summary = emptySummary();

    const orphans = await TelegramUpdateLog.find({
        status: 'received',
        receivedAt: { $lt: new Date(now.getTime() - ORPHON_LOG_OLDER_THAN_MS) }
    });

    for (const log of orphans) {
        const existing = await IdentityHandoff.findOne({ updateId: log.updateId });
        if (existing) {
            // W2: record exists; audit-only log fix, no second IHT (invariant 4).
            // The log mirrors the record's lifecycle state (design §4.3):
            // 'issued' record → log 'issued'; consumed → 'processed';
            // expired/revoked → 'failed'.
            let logStatus: string;
            if (existing.status === 'consumed') logStatus = 'processed';
            else if (existing.status === 'issued') logStatus = 'issued';
            else logStatus = 'failed';
            await TelegramUpdateLog.updateOne(
                { _id: log._id, status: 'received' },
                {
                    $set: logStatus === 'failed'
                        ? { status: 'failed', failedReason: `handoff_${existing.status}` }
                        : { status: logStatus }
                }
            );
            summary.auditLogFixes += 1;
            continue;
        }
        // W1: no record → deferred issuance (invariant 2). Deterministic from
        // stored normalizedContent; E11000 from the partial-unique index
        // fails closed and is logged 'failed' (invariant 1, AC-2).
        const result = await issueIHTForLog(log);
        if (result.ok) {
            await TelegramUpdateLog.updateOne(
                { _id: log._id, status: 'received' },
                { $set: { status: 'issued' } }
            );
            summary.deferredIssuances += 1;
            // Delivery of the deferred issuance: resume via the persistent deliveryId.
            const handoff = await IdentityHandoff.findById(result.handoffId);
            if (handoff && handoff.deliveryId) {
                const outcome = await resumeStrandedDelivery(
                    {
                        _id: handoff._id,
                        jti: handoff.jti,
                        updateId: handoff.updateId,
                        telegramId: handoff.telegramId,
                        chatId: handoff.chatId,
                        messageId: handoff.messageId,
                        messageHash: handoff.messageHash,
                        updateKind: handoff.updateKind,
                        purpose: handoff.purpose,
                        allowedAction: handoff.allowedAction,
                        intentHash: handoff.intentHash,
                        deliveryId: handoff.deliveryId,
                        deliveryAttempts: handoff.deliveryAttempts,
                        issuedAt: handoff.issuedAt,
                        expiresAt: handoff.expiresAt,
                        normalizedContent: log.normalizedContent
                    },
                    { fetchImpl: opts.fetchImpl }
                );
                if (outcome.delivered) summary.resumedDeliveries += 1;
            }
        } else {
            // issueIHTForLog already set the log to 'failed' with the reason
            // on failure paths that touched the DB; ensure status consistency.
            await TelegramUpdateLog.updateOne(
                { _id: log._id, status: 'received' },
                { $set: { status: 'failed', failedReason: result.failureReason ?? 'deferred_issuance_failed' } }
            );
        }
    }
    return summary;
}

/** Query B — stranded handoffs (W2/W3 delivery resume). */
export async function reconcileStrandedHandoffs(opts: ReconcileOptions = {}): Promise<ReconcileSummary> {
    const now = new Date(opts.nowMs ? opts.nowMs() : Date.now());
    const summary = emptySummary();

    const stranded = await IdentityHandoff.find({
        status: 'issued',
        deliveryState: 'pending',
        expiresAt: { $gt: now }
    });

    for (const handoff of stranded) {
        if (!handoff.deliveryId) continue; // malformed record; cannot resume delivery
        const outcome = await resumeStrandedDelivery({
            _id: handoff._id,
            jti: handoff.jti,
            updateId: handoff.updateId,
            telegramId: handoff.telegramId,
            chatId: handoff.chatId,
            messageId: handoff.messageId,
            messageHash: handoff.messageHash,
            updateKind: handoff.updateKind,
            purpose: handoff.purpose,
            allowedAction: handoff.allowedAction,
            intentHash: handoff.intentHash,
            deliveryId: handoff.deliveryId,
            deliveryAttempts: handoff.deliveryAttempts,
            issuedAt: handoff.issuedAt,
            expiresAt: handoff.expiresAt
        }, { fetchImpl: opts.fetchImpl });
        if (outcome.delivered) summary.resumedDeliveries += 1;
    }
    return summary;
}

/** Expired sweep (design §4.7/§9.6 usage-side; no TTL, status-only). */
export async function sweepExpiredHandoffs(opts: ReconcileOptions = {}): Promise<ReconcileSummary> {
    const now = new Date(opts.nowMs ? opts.nowMs() : Date.now());
    const summary = emptySummary();

    const expired = await IdentityHandoff.find({ status: 'issued', expiresAt: { $lte: now } });
    for (const handoff of expired) {
        await IdentityHandoff.updateOne(
            { _id: handoff._id, status: 'issued' },
            { $set: { status: 'expired' } }
        );
        await TelegramUpdateLog.updateOne(
            { updateId: handoff.updateId, status: 'issued' },
            { $set: { status: 'failed', failedReason: 'expired_before_delivery' } }
        );
        summary.expiredSweeps += 1;
    }
    return summary;
}

/**
 * Ledger escalation (design §5.3 SLO, §5.4, AC-1): 'started' entries older
 * than the 30-minute correlation window are escalated to 'ambiguous' with
 * evidenceEvictedRisk and a manual review record. NEVER auto-re-executed.
 */
export async function escalateStaleLedgerEntries(opts: ReconcileOptions = {}): Promise<ReconcileSummary> {
    const now = new Date(opts.nowMs ? opts.nowMs() : Date.now());
    const summary = emptySummary();

    const stale = await OperationLedger.find({
        state: 'started',
        startedAt: { $lt: new Date(now.getTime() - LEDGER_SLO_MS) }
    });

    for (const entry of stale) {
        const updated = await OperationLedger.updateOne(
            { _id: entry._id, state: 'started' },
            { $set: { state: 'ambiguous', evidenceEvictedRisk: true } }
        );
        if (updated.modifiedCount > 0) {
            await IhtManualReview.create({
                operationId: entry.operationId,
                stepId: entry.stepId,
                jti: entry.jti ?? undefined,
                refJti: entry.refJti ?? undefined,
                action: entry.action,
                userId: entry.userId,
                businessKey: entry.businessKey ?? undefined,
                evidenceEvictedRisk: true,
                correlationEvidence: { escalated: true, startedAt: entry.startedAt, reason: 'slo_window_lapsed' }
            });
            summary.ledgerEscalations += 1;
        }
    }
    return summary;
}

export interface ReconcilerHandle {
    stop: () => void;
}

export function startIssueReconciler(opts: { intervalMs?: number; fetchImpl?: FetchImpl } = {}): ReconcilerHandle {
    const intervalMs = opts.intervalMs ?? 30_000;
    const timer = setInterval(() => {
        (async () => {
            try {
                await reconcileOrphanLogs({ fetchImpl: opts.fetchImpl });
                await reconcileStrandedHandoffs({ fetchImpl: opts.fetchImpl });
                await sweepExpiredHandoffs();
                await escalateStaleLedgerEntries();
            } catch (error) {
                console.error('Issue reconciler tick failed:', error);
            }
        })();
    }, intervalMs);
    // Keep the process alive only if explicitly wanted; unref by default so tests
    // and tooling can exit cleanly.
    timer.unref?.();
    return { stop: () => clearInterval(timer) };
}
