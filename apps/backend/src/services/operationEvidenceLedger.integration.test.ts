import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import mongoose from 'mongoose';
import { OperationLedger, deriveOperationId, deriveOperationRef } from '../models/operationLedger.model.js';
import { IhtManualReview } from '../models/ihtManualReview.model.js';
import { preWriteLedger, completeLedger, failLedger, reconcileLedgerEntry, AmbiguousOperationError } from './operationLedger.service.js';
import { buildUpdatePattern, buildCreateEmbed, evidenceProvesWrite, DEFAULT_EVIDENCE_SLICE } from './operationEvidence.service.js';
import { escalateStaleLedgerEntries, LEDGER_SLO_MS } from './issueReconciler.service.js';

/**
 * AC-1 integration tests (design §16, §5.1/§5.3/§5.4, §10.6 E1–E6).
 *
 * Runs against an ISOLATED real MongoDB (MONGO_INTEGRATION_URI, standalone,
 * test-only db). All tests skip when the variable is unset.
 *
 * - Atomicity: business fields + operationEvidence land in ONE single-document
 *   update (standalone MongoDB: no multi-document transactions).
 * - $push/$sort/$slice ordering + size-bounded eviction on a real collection.
 * - Reconciliation: proven-completed vs ambiguous, manual-review routing,
 *   never auto re-execution.
 */
const URI = process.env.MONGO_INTEGRATION_URI;
let domain: mongoose.Collection<Record<string, unknown>>;

describe('AC-1 operationEvidence correlation — real MongoDB (isolated)', () => {
    before(async () => {
        if (!URI) { return; } // suite-level context has no skip(); tests skip individually
        await mongoose.connect(URI, { autoIndex: true });
        await Promise.all([OperationLedger.init(), IhtManualReview.init()]);
        domain = mongoose.connection.collection('b2_domain_docs');
    });
    after(async () => {
        if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    });
    beforeEach(async () => {
        if (!URI) { return; }
        await domain.deleteMany({});
        await OperationLedger.deleteMany({});
        await IhtManualReview.deleteMany({});
    });

    const entry = (opId: string, stepId: string, jti: string, i = 0) => ({
        ref: deriveOperationRef(opId, stepId),
        jti,
        stepId,
        at: new Date(1700000000_000 + i * 1000)
    });

    it('atomicity: business fields + evidence land in ONE single-document update (AC-1.1)', async t => {
        if (!URI) { t.skip(); return; }
        await domain.insertOne({ _id: 'doc-atomic', stock: 10 });
        const opId = 'op-atomic';
        const stepId = 'write_stock';
        const pattern = buildUpdatePattern(
            { stock: 42 },
            entry(opId, stepId, 'jti-a')
        );
        const res = await domain.updateOne({ _id: 'doc-atomic' }, pattern);
        assert.equal(res.modifiedCount, 1);
        const doc = await domain.findOne({ _id: 'doc-atomic' });
        assert.equal(doc!.stock, 42, 'business field applied');
        assert.equal(doc!.operationEvidence?.[0].ref, deriveOperationRef(opId, stepId), 'evidence in same update');
        assert.equal(doc!.operationEvidence?.[0].jti, 'jti-a');
    });

    it('atomicity on CREATE: evidence embedded on the inserted document (E2)', async t => {
        if (!URI) { t.skip(); return; }
        const opId = 'op-create';
        const stepId = 'create_ticket';
        const embedded = buildCreateEmbed(
            { _id: 'doc-created', ticketCode: 'T-1' },
            entry(opId, stepId, 'jti-c')
        );
        await domain.insertOne(embedded as any);
        const doc = await domain.findOne({ _id: 'doc-created' });
        assert.equal(doc!.ticketCode, 'T-1');
        assert.equal(doc!.operationEvidence?.length, 1);
        assert.ok(evidenceProvesWrite(doc!, deriveOperationRef(opId, stepId), 'jti-c'));
    });

    it('$push/$sort/$slice: array keeps newest-first, bounded at slice 8 (AC-1.2)', async t => {
        if (!URI) { t.skip(); return; }
        await domain.insertOne({ _id: 'doc-slice' });
        const opId = 'op-slice';
        const stepId = 's';
        // 10 sequential evidence entries (at ascending) -> slice 8 keeps the 8 newest.
        for (let i = 0; i < 10; i++) {
            await domain.updateOne(
                { _id: 'doc-slice' },
                buildUpdatePattern({ n: i }, entry(opId, stepId, `jti-${i}`, i))
            );
        }
        const doc = await domain.findOne({ _id: 'doc-slice' });
        const ev: any[] = doc!.operationEvidence!;
        assert.equal(ev.length, DEFAULT_EVIDENCE_SLICE, 'bounded array');
        // Newest `at` first: jti-9, jti-8, ... jti-2 (jti-0/1 evicted).
        assert.equal(ev[0].jti, 'jti-9');
        assert.equal(ev[1].jti, 'jti-8');
        assert.equal(ev[7].jti, 'jti-2');
        const ats = ev.map((e) => e.at.getTime());
        assert.deepEqual(ats, [...ats].sort((a, b) => b - a), 'sorted descending by at');
        // < 1 KB per document bound (AC-1.2).
        assert.ok(Buffer.byteLength(JSON.stringify(doc!), 'utf-8') < 1024, 'document stays < 1 KB');
    });

    it('eviction: oldest entries evicted first; evidence preservation within SLO window (AC-1.2/1.3)', async t => {
        if (!URI) { t.skip(); return; }
        await domain.insertOne({ _id: 'doc-evict' });
        const opId = 'op-evict';
        const stepId = 's';
        for (let i = 0; i < 8; i++) {
            await domain.updateOne(
                { _id: 'doc-evict' },
                buildUpdatePattern({}, entry(opId, stepId, `jti-${i}`, i))
            );
        }
        // Operation N+1 must not clobber N's evidence while within the slice.
        await domain.updateOne(
            { _id: 'doc-evict' },
            buildUpdatePattern({}, { ref: 'other-op-ref', jti: 'jti-other', stepId: 'other', at: new Date(1700000999_000) })
        );
        const doc = await domain.findOne({ _id: 'doc-evict' });
        const ev: any[] = doc!.operationEvidence!;
        assert.equal(ev.length, DEFAULT_EVIDENCE_SLICE);
        assert.ok(evidenceProvesWrite(doc!, 'other-op-ref', 'jti-other'), 'newest (N+1) preserved');
        assert.ok(ev.some((e) => e.jti === 'jti-7') && ev.some((e) => e.jti === 'jti-6'), 'recent N evidence preserved');
        assert.ok(!ev.some((e) => e.jti === 'jti-0'), 'oldest evicted first');
        // Evicted entry is unprovable -> reconciliation would mark it ambiguous.
        const opRef = deriveOperationRef(opId, stepId);
        assert.ok(!evidenceProvesWrite(doc!, opRef, 'jti-0'), 'evicted jti-0 evidence lost');
    });

    it('reconciliation: evidence proves the write -> ledger marked completed (E5, no re-execution)', async t => {
        if (!URI) { t.skip(); return; }
        const opId = deriveOperationId('jti-recon', null);
        const stepId = 'step1';
        const pre = await preWriteLedger({ jti: 'jti-recon', stepId, endpoint: 'action', action: 'asset.lookup', userId: 'u1' });
        assert.equal(pre.executed, true);
        assert.equal(pre.operationId, opId);

        // Business write happens with the evidence entry (atomic, real collection).
        await domain.insertOne({ _id: 'doc-recon' });
        const ref = deriveOperationRef(opId, stepId);
        await domain.updateOne(
            { _id: 'doc-recon' },
            buildUpdatePattern({ done: true }, { ref, jti: 'jti-recon', stepId, at: new Date() })
        );
        const domainDoc = await domain.findOne({ _id: 'doc-recon' });

        const outcome = await reconcileLedgerEntry(
            { operationId: opId, stepId, jti: 'jti-recon', action: 'asset.lookup', userId: 'u1' },
            domainDoc!
        );
        assert.equal(outcome, 'completed');
        const led = await OperationLedger.findOne({ operationId: opId, stepId });
        assert.equal(led!.state, 'completed');
        assert.equal(await IhtManualReview.countDocuments({ operationId: opId }), 0, 'no manual review for proven writes');
    });

    it('reconciliation: unproven write -> ambiguous + manual review; re-execution throws (AC-1.4, TH3)', async t => {
        if (!URI) { t.skip(); return; }
        const opId = deriveOperationId('jti-ambig', null);
        const stepId = 'step1';
        await preWriteLedger({ jti: 'jti-ambig', stepId, endpoint: 'action', action: 'asset.lookup', userId: 'u2' });
        // No evidence on the domain document (crash between write and completion, unprovable).
        const outcome = await reconcileLedgerEntry(
            { operationId: opId, stepId, jti: 'jti-ambig', action: 'asset.lookup', userId: 'u2' },
            { operationEvidence: [] }
        );
        assert.equal(outcome, 'ambiguous');
        const led = await OperationLedger.findOne({ operationId: opId, stepId });
        assert.equal(led!.state, 'ambiguous');
        assert.equal(led!.evidenceEvictedRisk, true);
        assert.equal(await IhtManualReview.countDocuments({ operationId: opId }), 1, 'manual review opened');

        // NEVER auto re-executed: replay of the pre-write guard must fail.
        await assert.rejects(
            () => preWriteLedger({ jti: 'jti-ambig', stepId, endpoint: 'action', action: 'asset.lookup', userId: 'u2' }),
            (e: any) => e instanceof AmbiguousOperationError && e.state === 'ambiguous'
        );
    });

    it('failed ledger state: captured error, replay also blocked (TH2)', async t => {
        if (!URI) { t.skip(); return; }
        const opId = deriveOperationId('jti-fail', null);
        const stepId = 'step1';
        await preWriteLedger({ jti: 'jti-fail', stepId, endpoint: 'action', action: 'asset.lookup', userId: 'u3' });
        await failLedger(opId, stepId, 'write refused');
        await assert.rejects(
            () => preWriteLedger({ jti: 'jti-fail', stepId, endpoint: 'action', action: 'asset.lookup', userId: 'u3' }),
            (e: any) => e instanceof AmbiguousOperationError && e.state === 'failed'
        );
    });

    it('idempotent skip: completed step returns stored result, no re-execution (E6)', async t => {
        if (!URI) { t.skip(); return; }
        const opId = deriveOperationId('jti-done', null);
        const stepId = 'step1';
        await preWriteLedger({ jti: 'jti-done', stepId, endpoint: 'action', action: 'asset.lookup', userId: 'u4' });
        await completeLedger(opId, stepId, 'result-ref-42');
        const r = await preWriteLedger({ jti: 'jti-done', stepId, endpoint: 'action', action: 'asset.lookup', userId: 'u4' });
        assert.equal(r.executed, false);
        assert.equal(r.skipped, true);
        assert.equal(r.storedResult, 'result-ref-42');
        assert.equal(await OperationLedger.countDocuments({ operationId: opId, stepId, state: 'completed' }), 1);
    });

    it('stale escalation: started entry older than the 30-min SLO -> ambiguous + manual review (AC-1.4)', async t => {
        if (!URI) { t.skip(); return; }
        const opId = deriveOperationId('jti-stale', null);
        await OperationLedger.create({
            operationId: opId,
            stepId: 'step1',
            jti: 'jti-stale',
            endpoint: 'action',
            action: 'asset.lookup',
            userId: 'u5',
            state: 'started',
            startedAt: new Date(Date.now() - LEDGER_SLO_MS - 60_000)
        });
        // A fresh 'started' entry must NOT be escalated.
        await OperationLedger.create({
            operationId: 'op-fresh',
            stepId: 'step1',
            endpoint: 'action',
            action: 'asset.lookup',
            userId: 'u5',
            state: 'started',
            startedAt: new Date()
        });

        const s = await escalateStaleLedgerEntries();
        assert.equal(s.ledgerEscalations, 1);
        assert.equal((await OperationLedger.findOne({ operationId: opId, stepId: 'step1' }))!.state, 'ambiguous');
        assert.equal((await OperationLedger.findOne({ operationId: 'op-fresh', stepId: 'step1' }))!.state, 'started', 'fresh entry untouched');
        const review = await IhtManualReview.findOne({ operationId: opId });
        assert.equal(review!.evidenceEvictedRisk, true);
    });
});
