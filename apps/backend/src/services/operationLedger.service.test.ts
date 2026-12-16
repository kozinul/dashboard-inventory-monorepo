import assert from 'node:assert/strict';
import { describe, it, beforeEach, after } from 'node:test';
import {
    uuidv5,
    deriveOperationId,
    deriveOperationRef,
    OPERATION_NAMESPACE
} from '../models/operationLedger.model.js';
import {
    preWriteLedger,
    completeLedger,
    failLedger,
    reconcileLedgerEntry,
    AmbiguousOperationError
} from '../services/operationLedger.service.js';
import { OperationLedger } from '../models/operationLedger.model.js';
import { IhtManualReview } from '../models/ihtManualReview.model.js';

/**
 * OperationLedger protocol tests (design §5.2–§5.4; AC-1/AC-2).
 */
describe('OperationLedger identifier separation (B2 §5.1)', () => {
    it('uuidv5 is deterministic and RFC-9562-shaped', () => {
        const a = uuidv5('name', OPERATION_NAMESPACE);
        const b = uuidv5('name', OPERATION_NAMESPACE);
        const c = uuidv5('other', OPERATION_NAMESPACE);
        assert.equal(a, b);
        assert.notEqual(a, c);
        assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    it('operationId is stable across retries of the same intent (same jti)', () => {
        assert.equal(deriveOperationId('jti-A'), deriveOperationId('jti-A'));
        assert.notEqual(deriveOperationId('jti-A'), deriveOperationId('jti-B'));
    });

    it('confirmation flows bind to the same operationId via confirmationId', () => {
        const proposal = deriveOperationId('jti-A', 'confirm-1');
        const confirmation = deriveOperationId('jti-B', 'confirm-1');
        assert.notEqual(proposal, confirmation, 'different underlying IHT jti → different intent');
        // But a retry of the SAME confirmation keeps the same operationId.
        assert.equal(deriveOperationId('jti-B', 'confirm-1'), confirmation);
    });

    it('operationRef derives from operationId+stepId only', () => {
        assert.equal(
            deriveOperationRef('op-1', 'step-1'),
            deriveOperationRef('op-1', 'step-1')
        );
        assert.notEqual(deriveOperationRef('op-1', 'step-1'), deriveOperationRef('op-1', 'step-2'));
    });
});

describe('OperationLedger pre-write protocol (B2 §5.2)', () => {
    after(() => {
        delete (OperationLedger as any).findOne;
        delete (OperationLedger as any).findOneAndUpdate;
        delete (OperationLedger as any).updateOne;
    });

    it('preWriteLedger creates a started entry (replay guard)', async () => {
        let upserted: any = null;
        (OperationLedger as any).findOne = async () => null; // no existing entry
        (OperationLedger as any).findOneAndUpdate = async (_q: any, _u: any, opts: any) => {
            upserted = { _id: 'ledger-1', operationId: 'op', stepId: 's1', state: 'started', __v: 0 };
            return upserted;
        };
        const r = await preWriteLedger({
            jti: 'jti-1',
            stepId: 'maintenance.create',
            endpoint: 'action',
            action: 'maintenance.create',
            userId: 'u1',
            businessKeyInput: 'bk'
        });
        assert.equal(r.executed, true);
        assert.equal(r.skipped, false);
        assert.equal(r.stepId, 'maintenance.create');
        assert.ok(r.operationRef, 'operationRef derived');
    });

    it('preWriteLedger SKIPS a completed step idempotently (no double write)', async () => {
        (OperationLedger as any).findOne = async () => ({ _id: 'L1', operationId: 'op', stepId: 's', state: 'completed', resultRef: 'stored-result' });
        const r = await preWriteLedger({ jti: 'j', stepId: 's', endpoint: 'action', action: 'a', userId: 'u' });
        assert.equal(r.skipped, true, 'completed step is skipped');
        assert.equal(r.executed, false);
        assert.equal(r.storedResult, 'stored-result');
    });

    it('preWriteLedger throws AmbiguousOperationError for ambiguous/failed (no auto re-run)', async () => {
        (OperationLedger as any).findOne = async () => ({ _id: 'L2', state: 'ambiguous' });
        await assert.rejects(
            preWriteLedger({ jti: 'j', stepId: 's', endpoint: 'action', action: 'a', userId: 'u' }),
            (err: any) => err instanceof AmbiguousOperationError && err.state === 'ambiguous'
        );
    });

    it('completeLedger / failLedger transition the entry', async () => {
        const updates: any[] = [];
        (OperationLedger as any).updateOne = async (_q: any, u: any) => { updates.push(u); return { modifiedCount: 1 }; };
        await completeLedger('op', 's', 'result-ref');
        assert.deepEqual(updates[0].$set, { state: 'completed', completedAt: updates[0].$set.completedAt, resultRef: 'result-ref' });
        await failLedger('op', 's', 'boom');
        assert.equal(updates[1].$set.state, 'failed');
        assert.equal(updates[1].$set.error, 'boom');
    });
});

describe('OperationLedger crash reconciliation (B2 §5.4)', () => {
    after(() => {
        delete (OperationLedger as any).updateOne;
        delete (IhtManualReview as any).create;
    });

    it('proven completed via operationEvidence → mark completed (audit fix only)', async () => {
        let marked: any = null;
        (OperationLedger as any).updateOne = async (_q: any, u: any) => { marked = u; return { modifiedCount: 1 }; };
        (IhtManualReview as any).create = async () => ({ created: false });
        const op = 'op-1';
        const step = 's1';
        const ref = deriveOperationRef(op, step);
        const domainDoc = { operationEvidence: [{ ref, jti: 'jti-1', stepId: step, at: new Date() }] };
        const result = await reconcileLedgerEntry(
            { operationId: op, stepId: step, jti: 'jti-1', businessKey: 'bk', action: 'maintenance.create', userId: 'u' },
            domainDoc
        );
        assert.equal(result, 'completed');
        assert.equal(marked.$set.state, 'completed');
    });

    it('unproven (evidence absent) → ambiguous + manual review, NO auto re-execution', async () => {
        let marked: any = null;
        let review: any = null;
        (OperationLedger as any).updateOne = async (_q: any, u: any) => { marked = u; return { modifiedCount: 1 }; };
        (IhtManualReview as any).create = async (doc: any) => { review = doc; return doc; };
        const op = 'op-2';
        const step = 's1';
        const domainDoc = { operationEvidence: [] }; // write evidence not found
        const result = await reconcileLedgerEntry(
            { operationId: op, stepId: step, jti: 'jti-2', businessKey: 'bk', action: 'maintenance.create', userId: 'u' },
            domainDoc
        );
        assert.equal(result, 'ambiguous');
        assert.equal(marked.$set.state, 'ambiguous');
        assert.equal(marked.$set.evidenceEvictedRisk, true);
        assert.ok(review, 'manual review record created');
        assert.equal(review.operationId, op);
        assert.equal(review.evidenceEvictedRisk, true);
    });
});
