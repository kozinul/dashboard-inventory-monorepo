import mongoose from 'mongoose';

const apiNonceSchema = new mongoose.Schema({
    nonce: {
        type: String,
        required: true,
        unique: true,
        index: true
    },
    createdAt: {
        type: Date,
        default: Date.now,
        expires: 600 // TTL index: 10 minutes (exceeds 300s timestamp validity window)
    }
});

export const ApiNonce = mongoose.model('ApiNonce', apiNonceSchema);
