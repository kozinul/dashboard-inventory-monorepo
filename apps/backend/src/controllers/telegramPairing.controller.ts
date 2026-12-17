import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { User } from '../models/user.model.js';
import { revokeSessions } from '../services/telegramSession.service.js';

export interface TelegramPairingGenerateParams {
    userId: string;
}

export interface TelegramPairingLinkParams {
    /** B2: the IHT (JWT) authorizing this pairing handoff. */
    ihs: string;
    tokenHash: string;
    /**
     * B2 (design §8.3): telegramId is NOT part of the request body. It is
     * extracted from the verified IHT `sub` claim by the verifyIhs
     * middleware and placed on `req.ihs.handoff.telegramId`.
     */
    telegramId?: never;
}

export interface TelegramPairingUnlinkParams {
    userId: string;
}

export const generatePairingToken = async (
    req: Request<{}, {}, TelegramPairingGenerateParams>,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const userId = req.body.userId;
        if (!userId) {
            res.status(400);
            throw new Error('userId is required');
        }

        // Fetch the user - pairing logic is scoped to the authenticated user's privileges
        const user = await User.findById(userId);
        if (!user) {
            res.status(404);
            throw new Error('User not found');
        }

        // Pairing token flow is scoped to the authenticated user's own request
        // Verify the user is authorized to generate a pairing token for themselves
        if (req.user?._id?.toString() !== userId) {
            res.status(403);
            res.json({ error: 'Only authenticated users can generate pairing tokens' });
            return;
        }

        if (!user.isActive) {
            res.status(401);
            throw new Error('Cannot generate pairing token for inactive account');
        }

        if (user.status !== 'Active') {
            res.status(401);
            throw new Error('Cannot generate pairing token for account not in Active status');
        }

        // Check for existing telegramId to prevent updates (unlink resets, but re-pairing uses a new user)
        if (user.telegramId) {
            res.status(409);
            throw new Error('User already has a Telegram linked; unlink first');
        }

        // Generate secure random pairing token (32 random bytes = 64 hex chars)
        const randomBytes = crypto.randomBytes(32);
        const rawToken = randomBytes.toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes from now

        // Atomically update the token fields on the user document
        user.telegramPairingTokenHash = tokenHash;
        user.telegramPairingExpiresAt = expiresAt;
        await user.save();

        // The plaintext token is delivered ONCE, over this authenticated,
        // self-only (403-enforced) HTTPS response, so the user can send
        // `/pair <token>` to the bot. Only the SHA-256 hash is persisted;
        // the token is single-use and expires in 5 minutes. This is the
        // intended production delivery path — not a testing-only escape hatch.
        res.json({
            success: true,
            rawToken,
            expiresAt: expiresAt.toISOString()
        });
    } catch (error) {
        next(error);
    }
};

export const linkTelegram = async (
    req: Request<{}, {}, TelegramPairingLinkParams>,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        // B2 (design §8.3): identity comes exclusively from the consumed IHT.
        // The verifyIhs middleware has already: verified signature/iss/aud/
        // time, bound claims to the IdentityHandoff record, checked purpose
        // 'pairing', and atomically consumed the IHT.
        const ctx = (req as any).ihs;
        if (!ctx) {
            res.status(401);
            res.json({ success: false, error: 'ihs_validation_failed', reason: 'ihs context missing' });
            return;
        }

        const { tokenHash } = req.body;
        if (!tokenHash) {
            res.status(400);
            throw new Error('tokenHash is required');
        }
        // telegramId is NEVER read from the request body.
        const telegramId = ctx.handoff.telegramId;

        const now = new Date();

        // Atomically find and match a user with a matching unexpired token
        const user = await User.findOneAndUpdate(
            {
                _id: { $ne: null }, // Ensure we're actually filtering
                telegramPairingTokenHash: tokenHash,
                telegramPairingExpiresAt: { $gt: now },
                isActive: true,
                status: 'Active'
            },
            {
                $set: {
                    telegramId: telegramId,
                    telegramPairingTokenHash: undefined, // Unset to prevent reuse
                    telegramPairingExpiresAt: undefined
                }
            },
            { 
                new: true, // Return the updated document
                runValidators: true
            }
        );

        // ... (existing linkTelegram logic)
        if (!user) {
            res.status(401);
            throw new Error('Invalid or expired pairing token');
        }

        // Send welcome message to Telegram
        try {
            const botToken = process.env.TELEGRAM_BOT_TOKEN;
            if (botToken) {
                const welcomeMsg = `Selamat datang, ${user.name}! Akun Telegram Anda berhasil terhubung dengan Sistem Inventory.`;
                await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        chat_id: telegramId,
                        text: welcomeMsg
                    })
                });
            }
        } catch (err) {
            // Log error but don't fail the pairing
            console.error('Failed to send welcome message:', err);
        }

        res.json({
            success: true,
            userId: user._id.toString(),
            telegramId: user.telegramId
        });
    } catch (error) {
        next(error);
    }
};

export const unlinkTelegram = async (
    req: Request<{}, {}, TelegramPairingUnlinkParams>,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const userId = req.body.userId;
        if (!userId) {
            res.status(400);
            throw new Error('userId is required');
        }

        // Verify the authenticated user is allowed to unlink
        if (req.user?._id?.toString() !== userId) {
            res.status(403);
            res.json({ error: 'Only authenticated users can unlink their own Telegram' });
            return;
        }

        // Fetch the user to check status
        const user = await User.findById(userId);
        if (!user) {
            res.status(404);
            throw new Error('User not found');
        }

        if (!user.isActive) {
            res.status(401);
            throw new Error('Cannot unlink inactive account');
        }

        if (user.status !== 'Active') {
            res.status(401);
            throw new Error('Cannot unlink account not in Active status');
        }

        // Atomically unset telegramId and token fields
        user.telegramId = undefined;
        user.telegramPairingTokenHash = undefined;
        user.telegramPairingExpiresAt = undefined;
        await user.save();

        // Session assertion revocation (item 3): unlinking the Telegram
        // identity immediately revokes every unrevoked session assertion
        // issued to this user, so a stale 60 s assertion cannot be used
        // after the identity is gone. Records are marked, not deleted
        // (audit-retention principle).
        await revokeSessions({ userId: user._id, reason: 'telegram_unlinked' });

        res.json({
            success: true
        });
    } catch (error) {
        next(error);
    }
};
