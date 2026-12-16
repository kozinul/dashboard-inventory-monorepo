import mongoose from 'mongoose';
import crypto from 'crypto';

/**
 * OperationLedger (design §5.1–§5.4, R8 §5.3/§5.4).
 *
 * Identifier separation (R8 §5.1):
 *  - jti: IHT identity (30 s, consumed exactly once)
 *  - operationId: uuidv5(namespace-inventory, jti | confirmationId) — one logical intent
 *  - stepId: one step within an operation
 *  - refJti: jti of the IHT that authorized this step (confirmation steps carry
 *    the confirmation IHT's jti; the operationId links both steps)
 *  - operationRef: sha256(operationId + "|" + stepId) — correlation handle stamped
 *    into domain documents via operationEvidence (R8 §5.1/§5.3)
 *
 * Standalone MongoDB: no multi-document transactions. Pre-write `started`
 * entry is the replay guard; ambiguous post-write states go to manual review
 * and are NEVER auto-re-executed (§5.4, AC-1).
 */

export const OPERATION_NAMESPACE = 'inventory-op';

/** uuidv5 (SHA-1 based) — deterministic operationId from backend-trusted values. */
export function uuidv5(name: string, namespace: string): string {
    // namespace → 16 raw bytes (sha256 of the namespace string, first 16 bytes)
    const nsBytes = crypto.createHash('sha256').update(namespace, 'utf-8').digest().subarray(0, 16);
    const digest = crypto.createHash('sha1').update(Buffer.concat([nsBytes, Buffer.from(name, 'utf-8')])).digest();
    digest[6] = (digest[6] & 0x0f) | 0x50;
    digest[8] = (digest[8] & 0x3f) | 0x80;
    const h = digest.toString('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** operationId = uuidv5(namespace-inventory, jti || confirmationId). */
export function deriveOperationId(jti: string, confirmationId?: string | null): string {
    return uuidv5(`${jti}${confirmationId ? '|' + confirmationId : ''}`, OPERATION_NAMESPACE);
}

/** operationRef = sha256(operationId + "|" + stepId), 16 bytes → 32 hex chars (R8 §5.1). */
export function deriveOperationRef(operationId: string, stepId: string): string {
    return crypto.createHash('sha256').update(`${operationId}|${stepId}`).digest('hex').slice(0, 32);
}

const operationLedgerSchema = new mongoose.Schema({
    operationId: { type: String, required: true },
    stepId: { type: String, required: true },
    jti: { type: String, required: false },
    refJti: { type: String, required: false },
    endpoint: { type: String, enum: ['action', 'session_assert', 'pairing_link'] },
    action: { type: String, required: true },
    userId: { type: String, required: true },
    state: {
        type: String,
        enum: ['started', 'completed', 'failed', 'ambiguous'],
        default: 'started'
    },
    businessKey: { type: String, required: false },
    evidenceEvictedRisk: { type: Boolean, default: false },
    error: { type: String, required: false },
    resultRef: { type: String, required: false },
    startedAt: { type: Date, default: Date.now },
    completedAt: { type: Date, required: false },
    reviewedAt: { type: Date, required: false }
});

// Unique guard: one ledger document per (operationId, stepId) — the replay guard (§5.2).
operationLedgerSchema.index({ operationId: 1, stepId: 1 }, { unique: true });
operationLedgerSchema.index({ state: 1, startedAt: 1 });

export const OperationLedger = mongoose.model('OperationLedger', operationLedgerSchema);
