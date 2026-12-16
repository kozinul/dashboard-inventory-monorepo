import mongoose from 'mongoose';

/**
 * IhtManualReview — audit queue for ambiguous operation states (design §5.4, AC-1/AC-2).
 *
 * Created ONLY when the reconciler cannot prove a business write from
 * operationEvidence / business key. Records are human-resolved; the system
 * NEVER automatically re-executes the underlying business write.
 */
const ihtManualReviewSchema = new mongoose.Schema({
    operationId: { type: String, required: true },
    stepId: { type: String, required: true },
    jti: { type: String, required: false },
    refJti: { type: String, required: false },
    action: { type: String, required: true },
    userId: { type: String, required: true },
    businessKey: { type: String, required: false },
    evidenceEvictedRisk: { type: Boolean, default: false },
    correlationEvidence: { type: mongoose.Schema.Types.Mixed, required: false },
    resolved: { type: Boolean, default: false },
    resolutionNote: { type: String, required: false },
    resolvedBy: { type: String, required: false },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
});

ihtManualReviewSchema.index({ resolved: 1, createdAt: 1 });

export const IhtManualReview = mongoose.model('IhtManualReview', ihtManualReviewSchema);
