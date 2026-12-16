import crypto from 'crypto';

/**
 * operationEvidence helpers (design R8 §5.1, §5.3; AC-1).
 *
 * A single overwritable `operationRef` scalar was the defect R8 eliminated:
 * the next operation on the same document would clobber the previous
 * operation's evidence. Instead, a bounded `operationEvidence` array is
 * written ATOMICALLY with the business write (single-document update —
 * standalone MongoDB has no multi-document transactions).
 *
 * Retention is by size (default slice 8, per-collection override §9.10),
 * not by age. The 30-minute SLO window (escalation in issueReconciler)
 * bounds how long a 'started' ledger entry can remain provable.
 */

export interface OperationEvidenceEntry {
    /** operationRef = sha256(operationId + "|" + stepId) (first 16 bytes, hex). */
    ref: string;
    /** IHT jti that authorized the operation. */
    jti: string;
    stepId: string;
    at: Date;
}

export const DEFAULT_EVIDENCE_SLICE = 8;
/** Correlation SLO: 'started' entries older than this escalate to manual review. */
export const EVIDENCE_SLO_MS = 30 * 60 * 1000;

export function deriveOperationRef(operationId: string, stepId: string): string {
    return crypto.createHash('sha256').update(`${operationId}|${stepId}`).digest('hex').slice(0, 32);
}

/**
 * Build the atomic UPDATE pattern that applies business fields and appends
 * the evidence entry in ONE single-document update ($push + $sort + $slice).
 * A crash mid-update cannot yield "evidence without business fields" or vice
 * versa (AC-1: atomicity).
 */
export function buildUpdatePattern(
    businessFields: Record<string, unknown>,
    evidence: OperationEvidenceEntry,
    slice: number = DEFAULT_EVIDENCE_SLICE
): { $set: Record<string, unknown>; $push: Record<string, unknown> } {
    return {
        $set: businessFields,
        $push: {
            operationEvidence: {
                $each: [evidence],
                $sort: { at: -1 },
                $slice: slice
            }
        }
    };
}

/** CREATE pattern: evidence embedded on the inserted document (inherently atomic). */
export function buildCreateEmbed(doc: Record<string, unknown>, evidence: OperationEvidenceEntry): Record<string, unknown> {
    return { ...doc, operationEvidence: [evidence] };
}

/**
 * Simulate the Mongo `$push { $each, $sort: {at: -1}, $slice }` semantics on an
 * in-memory array (used by tests and by the eviction-risk check; production
 * relies on the native operator).
 */
export function applyEvidencePush(
    existing: Array<{ ref: string; jti: string; stepId: string; at: Date }>,
    entry: OperationEvidenceEntry,
    slice: number = DEFAULT_EVIDENCE_SLICE
): Array<{ ref: string; jti: string; stepId: string; at: Date }> {
    const combined = [...existing, entry].sort((a, b) => b.at.getTime() - a.at.getTime());
    return combined.slice(0, slice);
}

/**
 * Would a 'started' ledger entry still be covered by its evidence?
 * (Design §5.3 SLO; the reconciler escalates when this returns false and the
 * entry is unresolved — AC-1 eviction detection.)
 */
export function evidenceStillCovered(entryStartedAt: Date, nowMs: number, sloMs: number = EVIDENCE_SLO_MS): boolean {
    return nowMs - entryStartedAt.getTime() < sloMs;
}

/**
 * Prove a business write from a domain document (read-only; design §5.3
 * reconciler inspection). Both ref AND jti must match — a ref collision
 * without jti match is treated as unproven.
 */
export function evidenceProvesWrite(
    domainDoc: { operationEvidence?: Array<{ ref: string; jti: string; stepId: string }> | null },
    expectedRef: string,
    expectedJti: string
): boolean {
    const arr = domainDoc.operationEvidence;
    if (!Array.isArray(arr)) return false;
    return arr.some(e => e.ref === expectedRef && e.jti === expectedJti);
}
