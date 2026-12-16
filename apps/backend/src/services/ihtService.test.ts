import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import jwt from 'jsonwebtoken';
import {
    normalizeTelegramUpdate,
    computeMessageHash,
    issueIHTForUpdate,
    issueIHTForLog,
    rebuildIhtFromRecord,
    IHT_MAX_TTL_SECONDS
} from '../services/iht.service.js';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';
import { COMMAND_REGISTRY, FREE_TEXT_ENTRY } from '../config/commandRegistry.js';

const SECRET = 'test-handoff-secret';
let createdDocs: any[] = [];

function stubIdentityHandoffCreate(impl?: (doc: any) => any) {
    (IdentityHandoff as any).create = impl
        ? impl
        : async (doc: any) => {
            const d = { _id: `h_${createdDocs.length + 1}`, deliveryAttempts: 0, deliveryState: 'pending', ...doc };
            createdDocs.push(d);
            return d;
        };
}

describe('IHT service (B2 §2, §4.7)', () => {
    before(() => {
        process.env.TELEGRAM_HANDOFF_SECRET = SECRET;
        createdDocs = [];
    });
    after(() => {
        delete process.env.TELEGRAM_HANDOFF_SECRET;
    });

    const assetEntry = COMMAND_REGISTRY.find(e => e.registryKey === 'asset.lookup')!;
    const normalizedMsg = normalizeTelegramUpdate({
        kind: 'message',
        text: '/asset lookup projector',
        messageId: 42,
        chatId: '87654321'
    });

    it('normalizeTelegramUpdate is deterministic', () => {
        const a = normalizeTelegramUpdate({ kind: 'message', text: '/asset lookup x', messageId: 1, chatId: 'c' });
        const b = normalizeTelegramUpdate({ kind: 'message', text: '/asset lookup x', messageId: 1, chatId: 'c' });
        assert.equal(computeMessageHash(a), computeMessageHash(b));
        // Different content → different hash
        const c = normalizeTelegramUpdate({ kind: 'message', text: '/asset lookup y', messageId: 1, chatId: 'c' });
        assert.notEqual(computeMessageHash(a), computeMessageHash(c));
    });

    it('normalizeTelegramUpdate for callback_query omits text fields', () => {
        const n = normalizeTelegramUpdate({
            kind: 'callback_query',
            callbackData: 'asset:lookup:room',
            messageId: 7,
            chatId: 'c'
        });
        assert.equal(n.kind, 'callback_query');
        assert.equal(n.data, 'asset:lookup:room');
        assert.equal(n.text, undefined);
    });

    it('issueIHTForUpdate signs a valid JWT with all R8 claims (AC-2: issuance path)', async () => {
        stubIdentityHandoffCreate();
        const result = await issueIHTForUpdate({
            updateId: 1001,
            telegramId: '12345678',
            chatId: '87654321',
            messageId: 42,
            normalized: normalizedMsg,
            entry: assetEntry,
            args: { query: 'projector' }
        });
        assert.equal(result.ok, true);
        assert.ok(result.ihsToken);
        assert.ok(result.deliveryId, 'deliveryId persisted at issuance');

        const claims = jwt.decode(result.ihsToken!) as any;
        assert.equal(claims.iss, 'inventory-backend-ingress');
        assert.equal(claims.aud, 'inventory-backend-action');
        assert.equal(claims.sub, '12345678');
        assert.equal(claims.updateId, 1001);
        assert.equal(claims.updateKind, 'message');
        assert.equal(claims.purpose, 'action');
        assert.equal(claims.allowedAction, 'asset.lookup');
        assert.ok(claims.intentHash);
        assert.equal(claims.exp - claims.iat, IHT_MAX_TTL_SECONDS);
        assert.equal(claims.messageHash, computeMessageHash(normalizedMsg));

        // The record persists the same binding.
        const doc = createdDocs[createdDocs.length - 1];
        assert.equal(doc.jti, claims.jti);
        assert.equal(doc.deliveryId, result.deliveryId);
        assert.equal(doc.status, 'issued');
    });

    it('issueIHTForUpdate fails closed when the signing secret is missing', async () => {
        const saved = process.env.TELEGRAM_HANDOFF_SECRET;
        delete process.env.TELEGRAM_HANDOFF_SECRET;
        try {
            const r = await issueIHTForUpdate({
                updateId: 1002,
                telegramId: '12345678',
                normalized: normalizedMsg,
                entry: assetEntry,
                args: { query: 'x' }
            });
            assert.equal(r.ok, false);
            assert.equal(r.failureReason, 'ihs_secret_missing');
        } finally {
            process.env.TELEGRAM_HANDOFF_SECRET = saved;
        }
    });

    it('issueIHTForUpdate fails closed on E11000 (concurrent issuance, AC-2 concurrency safety)', async () => {
        const err: any = new Error('duplicate key');
        err.code = 11000;
        (IdentityHandoff as any).create = async () => { throw err; };
        const r = await issueIHTForUpdate({
            updateId: 1003,
            telegramId: '12345678',
            normalized: normalizedMsg,
            entry: assetEntry,
            args: { query: 'x' }
        });
        assert.equal(r.ok, false);
        assert.equal(r.failureReason, 'ihs_issuance_conflict');
    });

    it('issueIHTForLog performs deferred issuance (crash window W1, design §4.7)', async () => {
        stubIdentityHandoffCreate();
        const originalUpdateOne = (TelegramUpdateLog as any).updateOne;
        (TelegramUpdateLog as any).updateOne = async () => ({ modifiedCount: 1 });

        try {
            const log = {
                updateId: 2001,
                telegramId: '555001',
                chatId: '77',
                messageId: 9,
                registryKey: 'asset.lookup',
                normalizedContent: normalizeTelegramUpdate({
                    kind: 'message',
                    text: '/asset lookup deferred',
                    messageId: 9,
                    chatId: '77'
                })
            };
            const r = await issueIHTForLog(log);
            assert.equal(r.ok, true);
            assert.ok(r.ihsToken);
            const claims = jwt.decode(r.ihsToken!) as any;
            assert.equal(claims.updateId, 2001);
            assert.equal(claims.allowedAction, 'asset.lookup');
        } finally {
            (TelegramUpdateLog as any).updateOne = originalUpdateOne;
        }
    });

    it('rebuildIhtFromRecord re-signs with the same jti and binding (crash-resume, invariant 5)', async () => {
        const doc: any = createdDocs[0];
        const rebuilt = rebuildIhtFromRecord({
            jti: doc.jti,
            updateId: doc.updateId,
            telegramId: doc.telegramId,
            chatId: doc.chatId,
            messageId: doc.messageId,
            messageHash: doc.messageHash,
            updateKind: doc.updateKind,
            purpose: doc.purpose,
            allowedAction: doc.allowedAction,
            intentHash: doc.intentHash
        });
        assert.ok(rebuilt);
        const claims = jwt.decode(rebuilt!) as any;
        assert.equal(claims.jti, doc.jti, 'same jti across crash-resume');
        assert.equal(claims.sub, doc.telegramId);
        assert.equal(claims.allowedAction, doc.allowedAction);
        assert.equal(claims.exp - claims.iat, IHT_MAX_TTL_SECONDS, 'fresh 30 s window');
    });

    it('a free-text (zone 3) issue carries allowedAction null', async () => {
        stubIdentityHandoffCreate();
        const normalizedFree = normalizeTelegramUpdate({
            kind: 'message',
            text: 'please check the projector',
            messageId: 5,
            chatId: 'c'
        });
        const r = await issueIHTForUpdate({
            updateId: 3001,
            telegramId: '1',
            normalized: normalizedFree,
            entry: FREE_TEXT_ENTRY,
            args: null
        });
        assert.equal(r.ok, true);
        const claims = jwt.decode(r.ihsToken!) as any;
        assert.equal(claims.purpose, 'session');
        assert.equal(claims.allowedAction ?? null, null);
        assert.equal(claims.intentHash ?? null, null);
    });
});
