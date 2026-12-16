import mongoose from 'mongoose';

/**
 * B1 Independent Telegram Webhook Ingress log.
 *
 * B2 (design §4.1) declares — and this pass implements the schema side of —
 * the enum extension `received | issued | duplicate | failed | processed`
 * plus the `normalizedContent` field (bounded deterministic payload of design
 * §2.3, prerequisite for deferred IHT issuance after crash, design §4.7).
 *
 * B1 records remain valid under the extended enum (old documents keep old statuses).
 * No TTL index — B1's permanent-audit behavior is preserved.
 */
const telegramUpdateLogSchema = new mongoose.Schema({
    updateId: {
        type: Number,
        required: true,
        unique: true,
        index: true
    },
    telegramId: {
        type: String,
        required: false,
        index: true
    },
    chatId: {
        type: String,
        required: false
    },
    messageId: {
        type: Number,
        required: false
    },
    /** B2 extension (declared in design §4.1). */
    updateKind: {
        type: String,
        required: false,
        enum: ['message', 'edited_message', 'callback_query']
    },
    /** B2 (design §2.5/§4.7): zone + registry key at classification time. */
    registryKey: {
        type: String,
        required: false
    },
    /**
     * B2 (design §4.7): deterministic normalized payload object (design §2.3),
     * bounded ≤ ~5 KB by the §9.7 text limit. Enables deferred IHT issuance
     * after a crash without any dependency on Telegram re-delivery.
     */
    normalizedContent: {
        type: mongoose.Schema.Types.Mixed,
        required: false
    },
    status: {
        type: String,
        enum: ['received', 'issued', 'processed', 'duplicate', 'failed'],
        default: 'received'
    },
    /** B2: reason when status is 'failed' (e.g. 'ihs_secret_missing', 'expired_before_delivery', 'ihs_issuance_conflict'). */
    failedReason: {
        type: String,
        required: false
    },
    receivedAt: {
        type: Date,
        default: Date.now
    }
});

// TTL index removed to ensure permanent audit/deduplication log retention

export const TelegramUpdateLog = mongoose.model('TelegramUpdateLog', telegramUpdateLogSchema);
