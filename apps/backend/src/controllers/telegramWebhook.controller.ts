import crypto from 'crypto';
import mongoose from 'mongoose';
import { Request, Response, NextFunction } from 'express';
import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';
import { classifyUpdate } from '../config/commandRegistry.js';
import { normalizeTelegramUpdate, issueIHTForUpdate } from '../services/iht.service.js';
import { deliverHandoff } from '../services/ihsDelivery.service.js';

/**
 * B1 ingress + B2 IHT issuance/delivery (design §2.4, §4.1).
 *
 * After `TelegramUpdateLog.create` (status 'received' + normalizedContent),
 * the controller classifies the message through the frozen Command Registry,
 * issues an IHT (IdentityHandoff), and enqueues delivery to Hermes over the
 * authenticated internal transport. The IHT is NEVER sent to a Telegram user
 * and the webhook HTTP response remains B1's `{ success: true }`.
 */
export const handleTelegramWebhook = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const secretHeader = req.header('X-Telegram-Bot-Api-Secret-Token');
        const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;

        // Verify secret token presence and timing-safe equality
        if (!expectedSecret || !secretHeader) {
            res.status(401);
            res.json({ error: 'Unauthorized: Missing webhook secret token' });
            return;
        }

        const headerBuffer = Buffer.from(secretHeader);
        const expectedBuffer = Buffer.from(expectedSecret);

        if (headerBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(headerBuffer, expectedBuffer)) {
            res.status(401);
            res.json({ error: 'Unauthorized: Invalid webhook secret token' });
            return;
        }

        // Validate payload structure
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            res.status(400);
            res.json({ error: 'Bad Request: Malformed Telegram update payload' });
            return;
        }

        const updateId = body.update_id;
        if (
            updateId === undefined ||
            updateId === null ||
            typeof updateId !== 'number' ||
            !Number.isSafeInteger(updateId) ||
            updateId < 0
        ) {
            res.status(400);
            res.json({ error: 'Bad Request: Missing or invalid update_id' });
            return;
        }

        // Determine the update kind (B2 extension, design §4.1/§2.2).
        let telegramId: string | undefined;
        let chatId: string | undefined;
        let messageId: number | undefined;

        let updateKind: 'message' | 'edited_message' | 'callback_query' = 'message';
        let text: string | null | undefined;
        let callbackData: string | null | undefined;
        let mediaFileId: string | null | undefined;
        if (body.callback_query) {
            updateKind = 'callback_query';
            callbackData = body.callback_query.data ?? null;
            // callback_query identity: the user who pressed the button.
            if (body.callback_query.from?.id !== undefined && body.callback_query.from?.id !== null) {
                telegramId = String(body.callback_query.from.id);
            }
            if (body.callback_query.message?.chat?.id !== undefined && body.callback_query.message?.chat?.id !== null) {
                chatId = String(body.callback_query.message.chat.id);
            }
            if (
                body.callback_query.message?.message_id !== undefined &&
                body.callback_query.message?.message_id !== null &&
                Number.isSafeInteger(body.callback_query.message.message_id)
            ) {
                messageId = Number(body.callback_query.message.message_id);
            }
        } else if (body.edited_message) {
            updateKind = 'edited_message';
            text = body.edited_message.text ?? body.edited_message.caption ?? null;
            mediaFileId = body.edited_message.photo?.[body.edited_message.photo.length - 1]?.file_id
                ?? body.edited_message.document?.file_id ?? null;
        } else {
            const message = body.message;
            text = message?.text ?? message?.caption ?? null;
            // B2 media (READ-ONLY barcode/QR): largest-size photo variant, else
            // document. Internal transport only — never exposed to the user.
            mediaFileId = message?.photo?.[message.photo.length - 1]?.file_id
                ?? message?.document?.file_id ?? null;
        }
        if (updateKind !== 'callback_query') {
            const message = body.edited_message || body.message;
            if (message?.from?.id !== undefined && message?.from?.id !== null) {
                telegramId = String(message.from.id);
            }
            if (message?.chat?.id !== undefined && message?.chat?.id !== null) {
                chatId = String(message.chat.id);
            }
            if (
                message?.message_id !== undefined &&
                message?.message_id !== null &&
                Number.isSafeInteger(message.message_id)
            ) {
                messageId = Number(message.message_id);
            }
        }

        // B2 §9.7: bound the content cost of IHT issuance (Telegram caps text
        // at 4096; oversized/malformed → log 'failed' BEFORE any IHT work).
        const textLen = typeof text === 'string' ? text.length : 0;
        const oversized = textLen > 4096;

        // B2 §2.3/§4.7: deterministic normalized content (crash-recovery
        // prerequisite — deferred issuance recomputes from this field).
        const normalized = normalizeTelegramUpdate({
            kind: updateKind,
            text,
            caption: undefined,
            entities: undefined,
            parse_mode: undefined,
            mediaFileId,
            callbackData,
            messageId: messageId ?? null,
            chatId: chatId ?? null
        });

        // B2 §2.5: classify through the frozen Command Registry.
        const { entry, args } = classifyUpdate({
            kind: updateKind,
            text: text ?? undefined,
            mediaFileId: mediaFileId ?? undefined,
            callbackData: callbackData ?? undefined
        });

        try {
            // Attempt atomic insert for deduplication (B1 contract unchanged)
            const logDoc = await TelegramUpdateLog.create({
                updateId,
                telegramId,
                chatId,
                messageId,
                updateKind,
                registryKey: entry.registryKey,
                normalizedContent: normalized,
                status: oversized ? 'failed' : 'received',
                ...(oversized ? { failedReason: 'content_oversized' } : {})
            });

            // ---- B2 IHT issuance + delivery (only for non-failed logs) ----
            if (!oversized) {
                const issueResult = await issueIHTForUpdate({
                    updateId,
                    telegramId: telegramId ?? '',
                    chatId,
                    messageId: messageId ?? null,
                    normalized,
                    entry,
                    args
                });
                if (issueResult.ok && issueResult.handoffId) {
                    // Mark issued (atomic by updateId, design §2.4 step 6).
                    // Guarded: in DB-less unit tests the status transition is
                    // skipped (the reconciler is the recovery authority, §4.7).
                    if (mongoose.connection.readyState === 1) {
                        await TelegramUpdateLog.updateOne(
                            { _id: logDoc._id },
                            { $set: { status: 'issued' } }
                        );
                    }
                    // Enqueue delivery to Hermes (fire-and-track; delivery
                    // state updates happen in the delivery job). The IHT
                    // token itself is passed in-memory only; deliveryId is
                    // the persistent one-per-IHT UUID (design §3.1, §4.7).
                    if (issueResult.deliveryId && issueResult.ihsToken) {
                        void deliverHandoff({
                            handoffId: issueResult.handoffId,
                            deliveryId: issueResult.deliveryId,
                            // §4.5a: startAttempt = counter value BEFORE the
                            // first send (fresh issuance = 0 → first reserved
                            // attempt number is 1).
                            startAttempt: 0,
                            ihsToken: issueResult.ihsToken,
                            normalizedPayload: normalized,
                            issuedAt: Math.floor(Date.now() / 1000),
                            expiresAt: Math.floor(Date.now() / 1000) + 30
                        });
                    }
                } else {
                    // Fail closed: IHT could not be issued (secret missing,
                    // E11000 conflict). Log the terminal failure reason.
                    if (mongoose.connection.readyState === 1) {
                        await TelegramUpdateLog.updateOne(
                            { _id: logDoc._id },
                            { $set: { status: 'failed', failedReason: issueResult.failureReason ?? 'ihs_issuance_failed' } }
                        );
                    }
                }
            }

            res.status(200).json({
                success: true,
                duplicate: false,
                updateId
            });
        } catch (dbError: any) {
            // Handle duplicate key error (MongoDB E11000)
            if (dbError.code === 11000 || dbError.code === 11050 || (dbError.message && dbError.message.includes('duplicate key'))) {
                res.status(200).json({
                    success: true,
                    duplicate: true,
                    updateId,
                    message: 'Update already processed (duplicate)'
                });
                return;
            }
            // Fail closed on other database errors
            console.error('Telegram webhook DB error:', dbError);
            res.status(500);
            throw new Error('Internal Server Error: Database failure during update logging');
        }
    } catch (error) {
        next(error);
    }
};
