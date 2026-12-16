import { OperationLedger, deriveOperationId, deriveOperationRef } from '../models/operationLedger.model.js';
import { IhtManualReview } from '../models/ihtManualReview.model.js';
import { evidenceProvesWrite, OperationEvidenceEntry } from './operationEvidence.service.js';

/**
 * OperationLedger protocol (design §5.2–§5.4, R8; AC-1).
 *
 * Standalone MongoDB: no multi-document transactions. The pre-write `started`
 * entry is the replay guard. Post-write completion is a single-document
 * update. Crash between the two leaves an ambiguous state that is routed to
 * manual review — NEVER auto re-executed.
 */

export interface PreWriteResult {
    /** false only when the step was already completed (idempotent skip). */
    executed: boolean;
    skipped: boolean;
    operationId: string;
    stepId: string;
    businessKey: string;
    operationRef: string;
    ledgerId: string;
    storedResult?: unknown;
}

export interface PreWriteInput {
    /** IHT jti of the authorizing update (or confirmation IHT jti). */
    jti: string;
    /** For confirmation flows: the proposal operationId (binds the intent). */
    confirmationId?: string | null;
    stepId: string;
    endpoint: string;
    action: string;
    userId: string;
    /** Synthetic unique business key, e.g. sha256(operationId + stepId + branchId). */
    businessKeyInput?: string;
    refJti?: string | null;
}

/** Step 1: upsert the pre-write ledger entry (replay guard, §5.2). */
export async function preWriteLedger(input: PreWriteInput): Promise<PreWriteResult> {
    const operationId = deriveOperationId(input.jti, input.confirmationId);
    const stepId = input.stepId;
    const operationRef = deriveOperationRef(operationId, stepId);
    const businessKey = input.businessKeyInput ?? operationRef;

    const existing = await OperationLedger.findOne({ operationId, stepId });
    if (existing && existing.state === 'completed') {
        // Idempotent skip: the step already ran; return the stored result.
        return {
            executed: false,
            skipped: true,
            operationId,
            stepId,
            businessKey,
            operationRef,
            ledgerId: existing._id.toString(),
            storedResult: existing.resultRef
        };
    }
    if (existing && (existing.state === 'ambiguous' || existing.state === 'failed')) {
        // Ambiguous or failed: do NOT re-execute. Route to manual review / stop.
        throw new AmbiguousOperationError(operationId, stepId, existing.state);
    }
    // Create or revive a 'started' entry.
    const doc = await OperationLedger.findOneAndUpdate(
        { operationId, stepId },
        {
            $setOnInsert: {
                operationId,
                stepId,
                jti: input.jti,
                refJti: input.refJti ?? undefined,
                endpoint: input.endpoint,
                action: input.action,
                userId: input.userId,
                businessKey,
                state: 'started',
                startedAt: new Date()
            }
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    return {
        executed: true,
        skipped: false,
        operationId,
        stepId,
        businessKey,
        operationRef,
        ledgerId: doc._id.toString()
    };
}

/** Step 3: mark the entry completed after the business write succeeds. */
export async function completeLedger(operationId: string, stepId: string, resultRef?: unknown): Promise<void> {
    await OperationLedger.updateOne(
        { operationId, stepId, state: 'started' },
        { $set: { state: 'completed', completedAt: new Date(), resultRef: resultRef ?? undefined } }
    );
}

/** Step 4: mark the entry failed on a non-ambiguous write failure. */
export async function failLedger(operationId: string, stepId: string, error: string): Promise<void> {
    await OperationLedger.updateOne(
        { operationId, stepId, state: 'started' },
        { $set: { state: 'failed', error } }
    );
}

export class AmbiguousOperationError extends Error {
    operationId: string;
    stepId: string;
    state: string;
    constructor(operationId: string, stepId: string, state: string) {
        super(`Operation ${operationId}/${stepId} is ${state}; manual review required — no auto re-execution`);
        this.operationId = operationId;
        this.stepId = stepId;
        this.state = state;
    }
}

/**
 * Reconciler correlation for a 'started' entry that was not completed
 * (design §5.4). Read-only on domain documents:
 *  - Proven completed (evidence present) → mark completed (audit fix only).
 *  - Ambiguous → open manual review; NEVER re-execute.
 */
export async function reconcileLedgerEntry(entry: {
    operationId: string;
    stepId: string;
    jti?: string | null;
    businessKey?: string | null;
    action?: string;
    userId?: string;
}, domainDoc: { operationEvidence?: OperationEvidenceEntry[] | null }): Promise<'completed' | 'ambiguous'> {
    const ref = deriveOperationRef(entry.operationId, entry.stepId);
    if (entry.jti && evidenceProvesWrite(domainDoc, ref, entry.jti)) {
        await OperationLedger.updateOne(
            { operationId: entry.operationId, stepId: entry.stepId, state: 'started' },
            { $set: { state: 'completed', completedAt: new Date() } }
        );
        return 'completed';
    }
    // Ambiguous: the write may have happened but cannot be proven.
    await OperationLedger.updateOne(
        { operationId: entry.operationId, stepId: entry.stepId, state: 'started' },
        { $set: { state: 'ambiguous', evidenceEvictedRisk: true } }
    );
    await IhtManualReview.create({
        operationId: entry.operationId,
        stepId: entry.stepId,
        jti: entry.jti ?? undefined,
        action: entry.action ?? entry.operationId,
        userId: entry.userId ?? '',
        businessKey: entry.businessKey ?? undefined,
        evidenceEvictedRisk: true,
        correlationEvidence: { ref, expectedJti: entry.jti ?? null, domainEvidencePresent: Boolean(domainDoc.operationEvidence?.length) }
    });
    return 'ambiguous';
}
