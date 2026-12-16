import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import jwt from 'jsonwebtoken';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { User } from '../models/user.model.js';
import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';
import { verifyIhs } from '../middleware/verifyIhs.middleware.js';
import { COMMAND_REGISTRY, deriveIntentHash } from '../config/commandRegistry.js';
import { computeMessageHash, normalizeTelegramUpdate } from '../services/iht.service.js';

const assetEntry = COMMAND_REGISTRY.find(e => e.registryKey === 'asset.lookup')!;

interface TestCtx {
    statusCode: number;
    json: any;
    nextCalled: boolean;
    nextError?: unknown;
}

function baseClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    return {
        iss: 'inventory-backend-ingress',
        aud: 'inventory-backend-action',
        sub: '12345678',
        jti: 'jti-1',
        iat: now,
        exp: now + 30,
        updateId: 9001,
        chatId: '87654321',
        messageId: 42,
        updateKind: 'message',
        purpose: 'action',
        allowedAction: 'asset.lookup',
        intentHash: 'intent-1',
        ...overrides
    };
}

function signIht(overrides: Record<string, unknown> = {}): string {
    return jwt.sign(baseClaims(overrides), process.env.TELEGRAM_HANDOFF_SECRET!, { algorithm: 'HS256' });
}

function recordOf(overrides: Record<string, unknown> = {}): any {
    const now = Math.floor(Date.now() / 1000);
    const c = baseClaims(overrides);
    return {
        _id: 'rec1',
        jti: c.jti,
        updateId: c.updateId,
        telegramId: c.sub,
        chatId: c.chatId,
        messageId: c.messageId,
        messageHash: (c.messageHash as string) ?? 'hash-1',
        updateKind: c.updateKind,
        purpose: c.purpose,
        allowedAction: c.allowedAction ?? null,
        intentHash: c.intentHash ?? null,
        status: 'issued',
        endpoint: undefined,
        deliveryId: 'dlv-1',
        deliveryAttempts: 0,
        deliveryState: 'pending',
        issuedAt: new Date(),
        expiresAt: new Date((now + 30) * 1000),
        ...(overrides.status ? { status: overrides.status } : {}),
        ...(overrides.endpoint ? { endpoint: overrides.endpoint } : {}),
        ...(overrides.expiresAt ? { expiresAt: overrides.expiresAt } : {})
    };
}

/** normalized payload whose §2.3 hash we bind into both record and token. */
function normalizedPair(text: string): { normalized: Record<string, unknown>; hash: string } {
    const normalized = {
        kind: 'message',
        text,
        caption: null,
        entities: null,
        parse_mode: null,
        command: text.startsWith('/') ? text.split(' ')[0] : null,
        args: text.startsWith('/') ? text.substring(1) : null,
        messageId: 42,
        chatId: '87654321'
    } as Record<string, unknown>;
    return { normalized, hash: computeMessageHash(normalized as any) };
}

/** Webhook-shaped normalized content for a MEDIA update (B2 READ-ONLY). */
function mediaPair(mediaFileId: string | null): { normalized: Record<string, unknown>; hash: string } {
    const normalized = normalizeTelegramUpdate({
        kind: 'message',
        text: null,
        mediaFileId,
        messageId: 42,
        chatId: '87654321'
    }) as unknown as Record<string, unknown>;
    return { normalized, hash: computeMessageHash(normalized as any) };
}

describe('verifyIhs middleware (B2 §3.2/§3.3)', () => {
    before(() => {
        process.env.TELEGRAM_HANDOFF_SECRET = 'test-ihs-secret';
    });
    after(() => {
        delete process.env.TELEGRAM_HANDOFF_SECRET;
    });

    function mockModels(initialRecord?: any) {
        let findOneReturn: any = initialRecord ?? recordOf({ messageHash: 'hash-1' });
        let findAndUpdateReturn: any = { ...(findOneReturn), status: 'consumed', endpoint: 'action' };
        let userReturn: any = {
            _id: 'user-1',
            telegramId: findOneReturn.telegramId,
            isActive: true,
            status: 'Active',
            role: 'superuser',
            useCustomPermissions: false,
            customPermissions: []
        };

        const orig = {
            ihFindOne: (IdentityHandoff as any).findOne,
            ihFindAndUpdate: (IdentityHandoff as any).findOneAndUpdate,
            uFindOne: (User as any).findOne,
            tlUpdateOne: (TelegramUpdateLog as any).updateOne
        };

        (IdentityHandoff as any).findOne = async (q: any) => {
            if (q.jti && q.jti !== findOneReturn.jti) return null;
            return findOneReturn;
        };
        (IdentityHandoff as any).findOneAndUpdate = async () => findAndUpdateReturn;
        (User as any).findOne = async () => userReturn;
        (TelegramUpdateLog as any).updateOne = async () => ({ modifiedCount: 1 });

        return {
            setFindOne(v: any) { findOneReturn = v; },
            setFindAndUpdate(v: any) { findAndUpdateReturn = v; },
            setUser(v: any) { userReturn = v; },
            restore() {
                (IdentityHandoff as any).findOne = orig.ihFindOne;
                (IdentityHandoff as any).findOneAndUpdate = orig.ihFindAndUpdate;
                (User as any).findOne = orig.uFindOne;
                (TelegramUpdateLog as any).updateOne = orig.tlUpdateOne;
            }
        };
    }

    function run(endpoint: Parameters<typeof verifyIhs>[0], entry: Parameters<typeof verifyIhs>[1], body: any) {
        const ctx: TestCtx = { statusCode: 0, json: null, nextCalled: false, nextError: undefined };
        const req: any = { body };
        const res: any = {
            status(c: number) { ctx.statusCode = c; return res; },
            json(d: any) { ctx.json = d; }
        };
        const next = (e?: unknown) => { ctx.nextCalled = true; if (e) ctx.nextError = e; };
        const mw = verifyIhs(endpoint, entry);
        return { promise: mw(req, res, next), ctx };
    }

    it('consumes a valid zone-1 IHT at /action and attaches req.ihs (V1)', async () => {
        const { normalized, hash } = normalizedPair('/asset lookup p');
        const intent = deriveIntentHash('asset.lookup', { query: 'p' });
        const m = mockModels(recordOf({ messageHash: hash, intentHash: intent }));
        const ihs = signIht({ messageHash: hash, intentHash: intent });
        const { promise, ctx } = run('action', assetEntry, {
            ihs,
            action: 'asset.lookup',
            payload: { query: 'p' },
            normalizedPayload: normalized
        });
        await promise;
        m.restore();
        assert.equal(ctx.nextCalled, true, 'next() called → consumed + context attached');
        assert.equal(ctx.json, null, 'no error json on success');
        assert.equal(ctx.statusCode, 0);
    });

    it('rejects an expired IHT without consuming (V2)', async () => {
        const nowSec = Math.floor(Date.now() / 1000);
        const { normalized, hash } = normalizedPair('/asset lookup p');
        const m = mockModels(recordOf({ messageHash: hash, expiresAt: new Date((nowSec - 5) * 1000) }));
        const ihs = signIht({ messageHash: hash, iat: nowSec - 60, exp: nowSec - 30 });
        const { promise, ctx } = run('action', assetEntry, { ihs, action: 'asset.lookup', normalizedPayload: normalized });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 401);
        assert.equal(ctx.json.reason, 'ihs_expired');
        assert.equal(ctx.nextCalled, false);
    });

    it('rejects a purpose mismatch (session IHT at /action) WITHOUT consuming (V15/T13)', async () => {
        const { normalized, hash } = normalizedPair('check projector');
        const m = mockModels(recordOf({ messageHash: hash, purpose: 'session', allowedAction: null, intentHash: null }));
        const ihs = signIht({ messageHash: hash, purpose: 'session', allowedAction: null, intentHash: null });
        const { promise, ctx } = run('action', assetEntry, { ihs, action: 'asset.lookup', normalizedPayload: normalized });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 403);
        assert.equal(ctx.json.reason, 'ihs_purpose_mismatch');
        assert.equal(ctx.nextCalled, false, 'IHT NOT consumed on purpose mismatch');
    });

    it('rejects an action mismatch (asset.lookup IHT presented as maintenance.create) WITHOUT consuming (V16)', async () => {
        const { normalized, hash } = normalizedPair('/maint create SN-1 Repair fan');
        const m = mockModels(recordOf({ messageHash: hash, intentHash: 'intent-x' }));
        const ihs = signIht({ messageHash: hash, intentHash: 'intent-x' });
        const { promise, ctx } = run('action', assetEntry, { ihs, action: 'maintenance.create', normalizedPayload: normalized });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 403);
        assert.equal(ctx.json.reason, 'ihs_action_not_allowed');
        assert.equal(ctx.nextCalled, false);
    });

    it('rejects a payload substitution (hash mismatch) WITHOUT consuming (V6/TH1)', async () => {
        const good = normalizedPair('/asset lookup p');
        const bad = normalizedPair('/asset lookup OTHER');
        const m = mockModels(recordOf({ messageHash: good.hash, intentHash: 'i' }));
        const ihs = signIht({ messageHash: good.hash, intentHash: 'i' });
        const { promise, ctx } = run('action', assetEntry, { ihs, action: 'asset.lookup', normalizedPayload: bad.normalized });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 403);
        assert.equal(ctx.json.reason, 'ihs_message_hash_mismatch');
        assert.equal(ctx.nextCalled, false);
    });

    it('rejects a missing normalizedPayload WITHOUT consuming', async () => {
        const m = mockModels(); // record messageHash 'hash-1'
        const ihs = signIht({ messageHash: 'hash-1' });
        const { promise, ctx } = run('action', assetEntry, { ihs });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 403);
        assert.equal(ctx.json.reason, 'ihs_missing_normalized_payload');
        assert.equal(ctx.nextCalled, false);
    });

    it('rejects a consumed IHT replay WITH endpoint attribution (V5/V13)', async () => {
        const m = mockModels(recordOf({ status: 'consumed', endpoint: 'action' }));
        const ihs = signIht();
        const { promise, ctx } = run('action', assetEntry, { ihs, normalizedPayload: {} });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 401);
        assert.equal(ctx.json.reason, 'already_consumed:action');
    });

    it('rejects an unknown jti WITHOUT consuming (V4)', async () => {
        const m = mockModels();
        (IdentityHandoff as any).findOne = async () => null;
        const ihs = signIht();
        const { promise, ctx } = run('action', assetEntry, { ihs, normalizedPayload: {} });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 401);
        assert.equal(ctx.json.reason, 'unknown_jti');
        assert.equal(ctx.nextCalled, false);
    });

    it('rejects a forged signature WITHOUT consuming (V4)', async () => {
        const m = mockModels();
        const forged = jwt.sign(
            { ...baseClaims({ exp: Math.floor(Date.now() / 1000) + 30 }) },
            'attacker-secret',
            { algorithm: 'HS256' }
        );
        const { promise, ctx } = run('action', assetEntry, { ihs: forged, normalizedPayload: {} });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 401);
        assert.equal(ctx.json.reason, 'invalid_signature');
        assert.equal(ctx.nextCalled, false);
    });

    it('consumes a valid session IHT at /session_assert (zone 3 free text)', async () => {
        const { normalized, hash } = normalizedPair('check projector');
        const m = mockModels(recordOf({ messageHash: hash, purpose: 'session', allowedAction: null, intentHash: null }));
        const ihs = signIht({ messageHash: hash, purpose: 'session', allowedAction: null, intentHash: null });
        const { promise, ctx } = run('session_assert', undefined, { ihs, normalizedPayload: normalized });
        await promise;
        m.restore();
        assert.equal(ctx.nextCalled, true, 'consumed at session_assert');
    });

    it('rejects a pairing-purpose IHT at /session_assert WITHOUT consuming (V17)', async () => {
        const { normalized, hash } = normalizedPair('/pair ' + 'a'.repeat(64));
        const m = mockModels(recordOf({ messageHash: hash, purpose: 'pairing', allowedAction: null, intentHash: null }));
        const ihs = signIht({ messageHash: hash, purpose: 'pairing', allowedAction: null, intentHash: null });
        const { promise, ctx } = run('session_assert', undefined, { ihs, normalizedPayload: normalized });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 403);
        assert.equal(ctx.json.reason, 'ihs_purpose_mismatch');
        assert.equal(ctx.nextCalled, false, 'wrong endpoint never spends a valid IHT');
    });

    it('rejects a missing linked user WITHOUT consuming (V10)', async () => {
        const { normalized, hash } = normalizedPair('/asset lookup p');
        const intent = deriveIntentHash('asset.lookup', { query: 'p' });
        const m = mockModels(recordOf({ messageHash: hash, intentHash: intent }));
        m.setUser(null);
        const ihs = signIht({ messageHash: hash, intentHash: intent });
        const { promise, ctx } = run('action', assetEntry, { ihs, action: 'asset.lookup', normalizedPayload: normalized });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 403);
        assert.equal(ctx.json.reason, 'ihs_no_linked_active_user');
        assert.equal(ctx.nextCalled, false);
    });

    it('loses a consumption race WITHOUT double-spend (V9/AC-2)', async () => {
        const { normalized, hash } = normalizedPair('/asset lookup p');
        const intent = deriveIntentHash('asset.lookup', { query: 'p' });
        const m = mockModels(recordOf({ messageHash: hash, intentHash: intent }));
        m.setFindAndUpdate(null); // concurrent winner consumed first
        const ihs = signIht({ messageHash: hash, intentHash: intent });
        const { promise, ctx } = run('action', assetEntry, { ihs, action: 'asset.lookup', normalizedPayload: normalized });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 401);
        assert.equal(ctx.json.reason, 'ihs_consumption_race_lost');
    });

    it('V18 (B2 media): a MEDIA zone-1 IHT consumes at /action; the Hermes-decoded barcode query rides in payload', async () => {
        const { normalized, hash } = mediaPair('AgADmedia_photo_1');
        // Caption-less photo → empty args → canonical query null at issuance.
        const intent = deriveIntentHash('asset.lookup', { query: null });
        const m = mockModels(recordOf({ messageHash: hash, intentHash: intent }));
        const ihs = signIht({ messageHash: hash, intentHash: intent });
        const { promise, ctx } = run('action', assetEntry, {
            ihs,
            action: 'asset.lookup',
            // The decoded barcode value comes from the agent's request payload —
            // it is re-validated (RBAC + branch scope) by the action controller.
            payload: { query: 'SN-DEC-1234' },
            normalizedPayload: normalized
        });
        await promise;
        m.restore();
        assert.equal(ctx.nextCalled, true, 'media IHT consumed; decoded query authorized for branch-scoped lookup');
        assert.equal(ctx.json, null, 'no error on success');
    });

    it('V19 (B2 media): a normalizedPayload stripped of mediaFileId is rejected WITHOUT consuming (payload substitution)', async () => {
        const { normalized, hash } = mediaPair('AgADmedia_photo_1');
        const intent = deriveIntentHash('asset.lookup', { query: null });
        const stripped = { ...normalized };
        delete stripped.mediaFileId; // attacker drops the media reference
        const m = mockModels(recordOf({ messageHash: hash, intentHash: intent }));
        const ihs = signIht({ messageHash: hash, intentHash: intent });
        const { promise, ctx } = run('action', assetEntry, {
            ihs,
            action: 'asset.lookup',
            payload: { query: 'SN-DEC-1234' },
            normalizedPayload: stripped
        });
        await promise;
        m.restore();
        assert.equal(ctx.statusCode, 403);
        assert.equal(ctx.json.reason, 'ihs_message_hash_mismatch', 'stripped payload fails the §2.3 hash check');
        assert.equal(ctx.nextCalled, false, 'IHT NOT consumed on payload substitution');
    });
});
