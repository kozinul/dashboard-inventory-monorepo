import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { ApiNonce } from '../models/apiNonce.model.js';

// Extend Express Request type to include rawBody if needed
declare global {
    namespace Express {
        interface Request {
            rawBody?: Buffer;
        }
    }
}

export const verifyHermesHMAC = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const signature = req.headers['x-hermes-signature'] as string;
        const timestampHeader = req.headers['x-hermes-timestamp'] as string;
        const nonce = req.headers['x-hermes-nonce'] as string;

        if (!signature || !timestampHeader || !nonce) {
            res.status(401).json({ error: 'Missing required Hermes HMAC authentication headers' });
            return;
        }

        const timestamp = parseInt(timestampHeader, 10);
        if (isNaN(timestamp)) {
            res.status(401).json({ error: 'Invalid timestamp format' });
            return;
        }

        const now = Math.floor(Date.now() / 1000);
        const tolerance = 300; // 5 minutes

        // Reject timestamps outside the 300-second window (both past and future)
        if (Math.abs(now - timestamp) > tolerance) {
            res.status(401).json({ error: 'Request timestamp outside acceptable validity window' });
            return;
        }

        // Use raw body buffer, fail closed if missing
        const rawBody = req.rawBody;
        if (!rawBody || !Buffer.isBuffer(rawBody)) {
            res.status(401).json({ error: 'Raw request body not available for HMAC verification' });
            return;
        }
        const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');

        const canonicalString = `${req.method}\n${req.baseUrl || ''}${req.path}\n${timestamp}\n${nonce}\n${bodyHash}`;
        
        const secret = process.env.HERMES_HMAC_SECRET;
        if (!secret) {
            res.status(500).json({ error: 'Server HMAC secret not configured' });
            return;
        }

        const expectedSignature = crypto.createHmac('sha256', secret).update(canonicalString).digest('hex');

        const sigBuffer = Buffer.from(signature, 'utf-8');
        const expectedBuffer = Buffer.from(expectedSignature, 'utf-8');

        if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
            res.status(401).json({ error: 'Invalid HMAC signature' });
            return;
        }

        // Verify and persist nonce before accepting request (fail closed on DB error)
        try {
            await ApiNonce.create({ nonce });
        } catch (dbError: any) {
            // Duplicate key error (E11000) indicates nonce replay
            if (dbError && dbError.code === 11000) {
                res.status(401).json({ error: 'Nonce already used (replay attack detected)' });
                return;
            }
            // Fail closed if nonce persistence fails
            console.error('Nonce persistence error:', dbError);
            res.status(500).json({ error: 'Authentication infrastructure failure' });
            return;
        }

        next();
    } catch (error) {
        console.error('HMAC verification error:', error);
        res.status(401).json({ error: 'Authentication failed' });
        return;
    }
};
