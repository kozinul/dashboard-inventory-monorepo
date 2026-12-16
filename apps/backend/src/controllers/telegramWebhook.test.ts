import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { handleTelegramWebhook } from './telegramWebhook.controller.js';
import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';

describe('Telegram Webhook Controller (B1 Ingress)', () => {
    const originalSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
    const originalCreate = TelegramUpdateLog.create;

    beforeEach(() => {
        process.env.TELEGRAM_WEBHOOK_SECRET = 'test-secret-token';
    });

    afterEach(() => {
        process.env.TELEGRAM_WEBHOOK_SECRET = originalSecret;
        TelegramUpdateLog.create = originalCreate;
    });

    it('rejects requests with missing secret token', async () => {
        let statusCode = 0;
        let responseJson: any = null;

        const req: any = {
            header: () => undefined,
            body: { update_id: 12345 }
        };
        const res: any = {
            status: (code: number) => { statusCode = code; return res; },
            json: (data: any) => { responseJson = data; }
        };
        const next = (err: any) => { throw err; };

        await handleTelegramWebhook(req, res, next);
        assert.equal(statusCode, 401);
        assert.ok(responseJson.error.includes('Unauthorized'));
    });

    it('rejects requests with invalid secret token', async () => {
        let statusCode = 0;
        let responseJson: any = null;

        const req: any = {
            header: (name: string) => name === 'X-Telegram-Bot-Api-Secret-Token' ? 'wrong-token' : undefined,
            body: { update_id: 12345 }
        };
        const res: any = {
            status: (code: number) => { statusCode = code; return res; },
            json: (data: any) => { responseJson = data; }
        };
        const next = (err: any) => { throw err; };

        await handleTelegramWebhook(req, res, next);
        assert.equal(statusCode, 401);
        assert.ok(responseJson.error.includes('Unauthorized'));
    });

    it('rejects payloads missing or with invalid update_id', async () => {
        const invalidUpdateIds = [undefined, null, '123', -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 10];

        for (const updateId of invalidUpdateIds) {
            let statusCode = 0;
            let responseJson: any = null;

            const req: any = {
                header: (name: string) => name === 'X-Telegram-Bot-Api-Secret-Token' ? 'test-secret-token' : undefined,
                body: { update_id: updateId }
            };
            const res: any = {
                status: (code: number) => { statusCode = code; return res; },
                json: (data: any) => { responseJson = data; }
            };
            const next = (err: any) => { throw err; };

            await handleTelegramWebhook(req, res, next);
            assert.equal(statusCode, 400, `Expected 400 for update_id: ${updateId}`);
            assert.ok(responseJson.error.includes('Missing or invalid update_id'));
        }
    });

    it('successfully processes new update and logs it', async () => {
        let statusCode = 0;
        let responseJson: any = null;
        let createdData: any = null;

        TelegramUpdateLog.create = async (data: any) => {
            createdData = data;
            return data;
        };

        const req: any = {
            header: (name: string) => name === 'X-Telegram-Bot-Api-Secret-Token' ? 'test-secret-token' : undefined,
            body: {
                update_id: 999111,
                message: {
                    message_id: 42,
                    from: { id: 12345678 },
                    chat: { id: 87654321 }
                }
            }
        };
        const res: any = {
            status: (code: number) => { statusCode = code; return res; },
            json: (data: any) => { responseJson = data; }
        };
        const next = (err: any) => { throw err; };

        await handleTelegramWebhook(req, res, next);
        assert.equal(statusCode, 200);
        assert.equal(responseJson.success, true);
        assert.equal(responseJson.duplicate, false);
        assert.equal(createdData.updateId, 999111);
        assert.equal(createdData.telegramId, '12345678');
        assert.equal(createdData.chatId, '87654321');
        assert.equal(createdData.messageId, 42);
    });

    it('handles duplicate updateId gracefully (E11000 duplicate key)', async () => {
        let statusCode = 0;
        let responseJson: any = null;

        TelegramUpdateLog.create = async () => {
            const err: any = new Error('E11000 duplicate key error collection');
            err.code = 11000;
            throw err;
        };

        const req: any = {
            header: (name: string) => name === 'X-Telegram-Bot-Api-Secret-Token' ? 'test-secret-token' : undefined,
            body: {
                update_id: 999111
            }
        };
        const res: any = {
            status: (code: number) => { statusCode = code; return res; },
            json: (data: any) => { responseJson = data; }
        };
        const next = (err: any) => { throw err; };

        await handleTelegramWebhook(req, res, next);
        assert.equal(statusCode, 200);
        assert.equal(responseJson.success, true);
        assert.equal(responseJson.duplicate, true);
    });

    it('extracts callback_query user identity and avoids original message sender or callback_query.id as messageId', async () => {
        let createdData: any = null;

        TelegramUpdateLog.create = async (data: any) => {
            createdData = data;
            return data;
        };

        const req: any = {
            header: (name: string) => name === 'X-Telegram-Bot-Api-Secret-Token' ? 'test-secret-token' : undefined,
            body: {
                update_id: 888222,
                callback_query: {
                    id: 'cb_query_99999',
                    from: { id: 555001 }, // The user who clicked the button
                    message: {
                        message_id: 101, // Actual message ID where button was attached
                        from: { id: 999002 }, // The bot who sent the message
                        chat: { id: 777003 }
                    }
                }
            }
        };
        const res: any = {
            status: () => res,
            json: () => {}
        };
        const next = (err: any) => { throw err; };

        await handleTelegramWebhook(req, res, next);

        // 1. callback_query uses identity of user who clicked button
        assert.equal(createdData.telegramId, '555001');
        // 2. callback_query does NOT use original message sender (bot)
        assert.notEqual(createdData.telegramId, '999002');
        // 3. callback_query.id is NOT used as messageId
        assert.equal(createdData.messageId, 101);
        assert.notEqual(createdData.messageId, 'cb_query_99999');
        assert.equal(createdData.chatId, '777003');
    });
});
