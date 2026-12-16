import mongoose from 'mongoose';

/**
 * IdentityHandoff — B2 IHT registry (design §4.2, R9 AC-3).
 *
 * One record per issued IHT (jti). Lifecycle: issued -> consumed | revoked | expired.
 *
 * Indexes (declared here; created automatically only where autoIndex is enabled —
 * test/non-production. In production autoIndex is disabled by config/db.ts, so
 * NO production index is created by this module; the production index is a
 * separately approved migration, design §4.5.3):
 *  - jti unique: one record per IHT, one-time consumption.
 *  - updateId PERMANENT UNIQUE `{ updateId: 1 }` with NO partial filter
 *    (R9 §4.2/§4.5, supersedes the R8 partial-unique filter and its
 *    IndexKeySpecsConflict post-note): exactly ONE IdentityHandoff document
 *    ever exists per Telegram updateId, in ANY status. The app-level
 *    re-issuance guard (issueIHTForUpdate) remains as defense-in-depth;
 *    historical duplicates are retained read-only (design §4.5.1).
 *  - { status, expiresAt }: expired-record sweeper (§9.6).
 *
 * deliveryId is minted ONCE at issuance and persists across crash-resume
 * delivery (design §3.1, §4.7 invariant 5, AC-2). deliveryAttempts is a
 * crash-monotonic counter reserved atomically before every outbound request
 * (R9 §4.5a, AC-4); deliveryLeaseOwner/deliveryLeaseUntil are the advisory
 * per-record delivery lease (R9 §4.5a worker-lease hardening).
 */
const identityHandoffSchema = new mongoose.Schema({
    jti: { type: String, required: true, unique: true, index: true },
    updateId: { type: Number, required: true, unique: true, index: true },
    telegramId: { type: String, required: true, index: true },
    chatId: { type: String, required: false },
    messageId: { type: Number, required: false },
    messageHash: { type: String, required: true },
    updateKind: { type: String, required: true, enum: ['message', 'edited_message', 'callback_query'] },
    purpose: { type: String, required: true, enum: ['action', 'session', 'pairing'] },
    allowedAction: { type: String, required: false },
    intentHash: { type: String, required: false },
    status: {
        type: String,
        enum: ['issued', 'consumed', 'revoked', 'expired'],
        default: 'issued'
    },
    endpoint: { type: String, required: false, enum: ['action', 'session_assert', 'pairing_link'] },
    deliveryId: { type: String, required: false },
    deliveryAttempts: { type: Number, default: 0 },
    deliveryState: { type: String, enum: ['pending', 'delivered', 'failed'], default: 'pending' },
    deliveryLastError: { type: String, required: false },
    /**
     * R9 §4.5a advisory delivery lease (worker-lease hardening, multi-process
     * deployments running Query B): the worker that atomically reserved the
     * last delivery attempt number owns the lease until deliveryLeaseUntil.
     * A worker holding no live lease may not send. Advisory only — the
     * counter reservation remains the monotonicity guarantee.
     */
    deliveryLeaseOwner: { type: String, required: false },
    deliveryLeaseUntil: { type: Date, required: false },
    issuedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, required: false },
    revokeReason: { type: String, required: false }
    // No TTL index: expired records are swept by status only (design §4.2).
});

// R9 AC-3: the `updateId` field already declares the PERMANENT unique index
// (`updateId_1`, { updateId: 1 }, unique) — one IHT record per updateId for
// the DB lifetime, regardless of status (C6a: terminal states no longer free
// the updateId). This supersedes the R8 partial-unique `updateId_issued_partial`
// guard, which only constrained status='issued' and is therefore removed:
// declaring it alongside `updateId_1` risks an IndexKeySpecsConflict (code 86)
// on a live server and adds no protection beyond the permanent index.
//
// Production note: autoIndex is disabled in production, so `updateId_1` is
// created only via the explicit migration path
// (`runPermanentUpdateIdIndexMigration`) after the duplicate inventory is
// resolved — see updateIdReconciliation.service.ts (§4.5.3).
identityHandoffSchema.index({ status: 1, expiresAt: 1 });

export const IdentityHandoff = mongoose.model('IdentityHandoff', identityHandoffSchema);
