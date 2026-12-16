import mongoose from 'mongoose';

/**
 * TelegramSession — session-assertion registry (design §3.2 post-handoff, §9.5).
 *
 * A session assertion is a fresh 60-second JWT minted by the backend after an
 * IHT with purpose "session" is consumed at /telegram/session/assert. The
 * assertion's jti (assertionJti) is distinct from the IHT jti and tracked
 * here.
 *
 * Revocation / cleanup:
 *  - `revoked` / `revokedAt` / `revokeReason` support instant revocation on
 *    Telegram unlink (and expiry sweep) WITHOUT deleting the record — the
 *    B1 audit-retention principle is preserved (no TTL index, no delete).
 *  - Expired records are swept (marked revoked with reason 'expired') by a
 *    backend timer; they are never auto-deleted.
 */
const telegramSessionSchema = new mongoose.Schema({
    assertionJti: { type: String, required: true, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, ref: 'User', index: true },
    ihsJti: { type: String, required: true },
    telegramId: { type: String, required: true, index: true },
    issuedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    revoked: { type: Boolean, default: false },
    revokedAt: { type: Date },
    revokeReason: { type: String }
    // No TTL index: audit-retention principle (design §4.2 note).
}, {
    timestamps: true
});

// Support the expiry sweeper + revocation lookups.
telegramSessionSchema.index({ revoked: 1, expiresAt: 1 });

export const TelegramSession = mongoose.model('TelegramSession', telegramSessionSchema);
