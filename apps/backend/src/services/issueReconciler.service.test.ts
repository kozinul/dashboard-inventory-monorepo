import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import jwt from 'jsonwebtoken';
import {
    reconcileOrphanLogs,
    reconcileStrandedHandoffs,
    sweepExpiredHandoffs,
    escalateStaleLedgerEntries
} from '../services/issueReconciler.service.js';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';
import { OperationLedger } from '../models/operationLedger.model.js';
import { IhtManualReview } from '../models/ihtManualReview.model.js';

/**
 * Crash-recovery tests (design §4.7; AC-2) for the issuance reconciler.
 *
 * Model statics are stubbed (no production DB, no real MongoDB in this
 * environment); the reconciler decision logic, state transitions, and the
 * "same deliveryId across crash-resume" invariant are exercised directly.
 */
describe('IHT issuance crash recovery (W1/W2/W3, design §4.7)', () => {
    before(() => {
        process.env.TELEGRAM_HANDOFF_SECRET = 'test-secret';
    });
    after(() => {
        delete process.env.TELEGRAM_HANDOFF_SECRET;
    });

    const captured: {
        created: any[];
        logUpdates: any[];
        handoffUpdates: any[];
        deliveries: any[];
    } = { created: [], logUpdates: [], handoffUpdates: [], deliveries: [] };

    beforeEach(() => {
        captured.created.length = 0;
        captured.logUpdates.length = 0;
        captured.handoffUpdates.length = 0;
        captured.deliveries.length = 0;

        (IdentityHandoff as any).create = async (doc: any) => {
            const d = { _id: `h_${captured.created.length + 1}`, deliveryId: 'persistent-dlv-id', ...doc };
            captured.created.push(d);
            return d;
        };
        (IdentityHandoff as any).findOne = async () => null; // W1: no record
        (IdentityHandoff as any).find = async () => [];
        (IdentityHandoff as any).findById = async (id: string) => captured.created.find(d => d._id === id) ?? null;
        (IdentityHandoff as any).updateOne = async (_q: any, u: any) => {
            captured.handoffUpdates.push(u);
            return { modifiedCount: 1 };
        };
        (TelegramUpdateLog as any).find = async () => [];
        (TelegramUpdateLog as any).updateOne = async (_q: any, u: any) => {
            captured.logUpdates.push(u);
            return { modifiedCount: 1 };
        };
        (OperationLedger as any).find = async () => [];
        (OperationLedger as any).updateOne = async () => ({ modifiedCount: 1 });
        (IhtManualReview as any).create = async () => ({});
    });

    const noFetch: any = async () => ({ ok: true, status: 200, text: async () => '{}' });

    it('W1: orphan log without IdentityHandoff → deferred issuance + delivery (invariant 2)', async () => {
        const log = {
            _id: 'log1',
            updateId: 5001,
            telegramId: '777',
            chatId: 'c1',
            messageId: 9,
            receivedAt: new Date(Date.now() - 60_000),
            normalizedContent: {
                kind: 'message',
                text: '/asset lookup projector',
                caption: null,
                entities: null,
                parse_mode: null,
                command: '/asset',
                args: 'asset lookup projector',
                messageId: 9,
                chatId: 'c1'
            }
        };
        (TelegramUpdateLog as any).find = async () => [log];
        const okFetch = async () => {
            captured.deliveries.push({ status: 200 });
            return { ok: true, status: 200, text: async () => '{"accepted":true}' };
        };
        const summary = await reconcileOrphanLogs({ fetchImpl: okFetch as any });
        assert.equal(summary.deferredIssuances, 1, 'deferred issuance happened');
        assert.equal(captured.created.length, 1, 'exactly one IdentityHandoff for the updateId (invariant 1)');
        assert.equal(captured.created[0].updateId, 5001);
        // deliveryId is minted ONCE at issuance and persisted (AC-2); the
        // deferred issuance produces a fresh UUID that is then reused by any
        // crash-resume delivery.
        assert.match(captured.created[0].deliveryId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'deliveryId is a persisted UUID');
        assert.deepEqual(captured.logUpdates[0].$set, { status: 'issued' }, 'log transitioned received → issued');
    });

    it('W1 + E11000: concurrent deferred issuance fails closed (invariant 1, AC-2)', async () => {
        const log = {
            _id: 'log1',
            updateId: 5002,
            telegramId: '777',
            normalizedContent: { kind: 'message', text: '/asset lookup x', messageId: 1, chatId: 'c' }
        };
        (TelegramUpdateLog as any).find = async () => [log];
        const e11000: any = new Error('dup');
        e11000.code = 11000;
        (IdentityHandoff as any).create = async () => { throw e11000; };
        const summary = await reconcileOrphanLogs({ fetchImpl: noFetch as any });
        assert.equal(summary.deferredIssuances, 0);
        const failedUpdate = captured.logUpdates.find(u => u.$set?.status === 'failed');
        assert.ok(failedUpdate, 'log marked failed on E11000 (fail closed)');
        assert.equal(failedUpdate.$set.failedReason, 'ihs_issuance_conflict');
    });

    it('W2: record exists → audit-only log fix, NO second IHT (invariant 4)', async () => {
        const log = { _id: 'log2', updateId: 5003, receivedAt: new Date(Date.now() - 60_000), telegramId: '777' };
        (TelegramUpdateLog as any).find = async () => [log];
        const existing: any = { _id: 'hX', jti: 'j', updateId: 5003, deliveryId: 'dlv-x', status: 'issued' };
        (IdentityHandoff as any).findOne = async () => existing;
        (IdentityHandoff as any).findById = async () => null; // no delivery fields → skip resume
        const summary = await reconcileOrphanLogs({ fetchImpl: noFetch as any });
        assert.equal(summary.auditLogFixes, 1, 'W2 is an audit fix');
        assert.equal(captured.created.length, 0, 'no second IHT issued (invariant 4)');
        assert.deepEqual(captured.logUpdates[0].$set, { status: 'issued' });
    });

    it('W3: stranded handoff resumes delivery with the SAME persistent deliveryId (invariant 5, AC-2)', async () => {
        const stranded: any = {
            _id: 'h3',
            jti: 'jti-3',
            updateId: 5004,
            telegramId: '777',
            chatId: 'c',
            messageId: 1,
            messageHash: 'mhash',
            updateKind: 'message',
            purpose: 'action',
            allowedAction: 'asset.lookup',
            intentHash: 'ih',
            deliveryId: 'dlv-persistent',
            deliveryAttempts: 1,
            issuedAt: new Date(Date.now() - 5000),
            expiresAt: new Date(Date.now() + 10_000)
        };
        (IdentityHandoff as any).find = async () => [stranded];
        const deliveries: any[] = [];
        const fetchImpl = async (_url: string, init: any) => {
            deliveries.push(JSON.parse(init.body));
            return { ok: true, status: 200, text: async () => '{"accepted":true}' };
        };
        (IdentityHandoff as any).updateOne = async () => ({ modifiedCount: 1 });
        const summary = await reconcileStrandedHandoffs({ fetchImpl: fetchImpl as any });
        assert.equal(summary.resumedDeliveries, 1);
        assert.equal(deliveries.length, 1);
        assert.equal(deliveries[0].deliveryId, 'dlv-persistent', 'persistent deliveryId reused across crash');
        assert.equal(deliveries[0].attempt, 2, 'attempt = deliveryAttempts + 1');
        assert.ok(deliveries[0].ihs, 'IHT re-signed from the persisted record');
        // The re-signed IHT keeps the same jti identity (invariant 5).
        const claims = jwt.decode(deliveries[0].ihs) as any;
        assert.equal(claims.jti, 'jti-3');
        assert.equal(claims.allowedAction, 'asset.lookup');
    });

    it('expired sweep: issued + past expiry → terminal expired, log failed (expired_before_delivery)', async () => {
        const expired: any = {
            _id: 'h4',
            jti: 'j4',
            updateId: 5005,
            status: 'issued',
            expiresAt: new Date(Date.now() - 1000)
        };
        (IdentityHandoff as any).find = async () => [expired];
        const summary = await sweepExpiredHandoffs({ nowMs: () => Date.now() });
        assert.equal(summary.expiredSweeps, 1);
        assert.deepEqual(captured.handoffUpdates[0].$set, { status: 'expired' });
        const logFail = captured.logUpdates.find(u => u.$set?.status === 'failed');
        assert.equal(logFail?.$set.failedReason, 'expired_before_delivery');
    });

    it('ledger SLO escalation: stale started → ambiguous + manual review (AC-1 eviction)', async () => {
        const stale: any = {
            _id: 'op1',
            operationId: 'op-1',
            stepId: 's1',
            jti: 'j1',
            refJti: null,
            action: 'maintenance.create',
            userId: 'u1',
            businessKey: 'bk',
            state: 'started',
            startedAt: new Date(Date.now() - 31 * 60 * 1000) // past the 30 min SLO
        };
        (OperationLedger as any).find = async () => [stale];
        let reviewCreated: any = null;
        (IhtManualReview as any).create = async (doc: any) => { reviewCreated = doc; return doc; };
        const summary = await escalateStaleLedgerEntries();
        assert.equal(summary.ledgerEscalations, 1);
        assert.ok(reviewCreated, 'manual review record created');
        assert.equal(reviewCreated.evidenceEvictedRisk, true);
        assert.equal(reviewCreated.operationId, 'op-1');
    });
});
