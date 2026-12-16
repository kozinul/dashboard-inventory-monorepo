import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    deriveOperationRef,
    buildUpdatePattern,
    buildCreateEmbed,
    applyEvidencePush,
    evidenceStillCovered,
    evidenceProvesWrite,
    DEFAULT_EVIDENCE_SLICE,
    EVIDENCE_SLO_MS
} from '../services/operationEvidence.service.js';

/**
 * operationEvidence correlation tests (design R8 §5.3; AC-1).
 * These exercise the pure logic; the Mongo $push/$sort/$slice operator is
 * the production mechanism — its semantics are mirrored here by
 * applyEvidencePush so retention/eviction behaviour is assertable without a
 * live MongoDB.
 */
describe('operationEvidence (B2 R8 §5.3, AC-1)', () => {
    const mk = (ref: string, jti: string, stepId: string, atMs: number) => ({
        ref, jti, stepId, at: new Date(atMs)
    });

    it('deriveOperationRef is deterministic and binds operationId+stepId', () => {
        const a = deriveOperationRef('op-1', 'step-1');
        const b = deriveOperationRef('op-1', 'step-1');
        const c = deriveOperationRef('op-2', 'step-1');
        assert.equal(a, b, 'deterministic');
        assert.notEqual(a, c, 'differs across operationId');
        assert.equal(a.length, 32, '16-byte hex ref');
    });

    it('buildUpdatePattern writes evidence atomically with business fields (E1)', () => {
        const evidence = mk('ref-1', 'jti-1', 'step-1', 1000);
        const pattern = buildUpdatePattern({ status: 'Active' }, evidence, DEFAULT_EVIDENCE_SLICE);
        // A single-document update: $set (business) and $push (evidence) travel
        // together — no multi-document transaction.
        assert.ok(pattern.$set, 'business fields in the same update');
        assert.equal(pattern.$set.status, 'Active');
        assert.ok(pattern.$push, 'evidence in the same update');
        const push = pattern.$push as any;
        assert.ok(push.operationEvidence, 'push targets operationEvidence');
        assert.deepEqual(push.operationEvidence.$each, [evidence]);
        assert.deepEqual(push.operationEvidence.$sort, { at: -1 });
        assert.equal(push.operationEvidence.$slice, DEFAULT_EVIDENCE_SLICE);
        // Crash safety: there is no separate evidence-only write.
        assert.equal(Object.keys(pattern).length, 2, 'exactly $set + $push');
    });

    it('buildCreateEmbed embeds evidence on the inserted document (E6 CREATE)', () => {
        const evidence = mk('ref-2', 'jti-2', 'step-2', 2000);
        const doc = buildCreateEmbed({ title: 'T', status: 'Draft' }, evidence);
        assert.deepEqual(doc.operationEvidence, [evidence]);
        assert.equal(doc.title, 'T');
    });

    it('retention: 9 sequential ops keep the 8 newest, evict oldest (E2)', () => {
        let arr: ReturnType<typeof applyEvidencePush> = [];
        for (let i = 1; i <= 9; i++) {
            arr = applyEvidencePush(arr, mk(`ref-${i}`, `jti-${i}`, `s${i}`, i * 1000), DEFAULT_EVIDENCE_SLICE);
        }
        assert.equal(arr.length, 8, 'bounded at slice size');
        assert.equal(arr[0].ref, 'ref-9', 'newest first ($sort at: -1)');
        assert.equal(arr[7].ref, 'ref-2', 'oldest surviving');
        const evicted = arr.find(e => e.ref === 'ref-1');
        assert.equal(evicted, undefined, 'ref-1 deterministically evicted');
    });

    it('evidence of operation N is preserved after operation N+1 (E3, no clobbering)', () => {
        let arr = applyEvidencePush([], mk('ref-1', 'jti-1', 's1', 1000));
        arr = applyEvidencePush(arr, mk('ref-2', 'jti-2', 's2', 2000));
        // After N+1 (op 2), op 1's evidence is still present.
        assert.ok(evidenceProvesWrite({ operationEvidence: arr }, 'ref-1', 'jti-1'), 'op N evidence survives N+1');
        assert.ok(evidenceProvesWrite({ operationEvidence: arr }, 'ref-2', 'jti-2'));
    });

    it('evidenceProvesWrite requires BOTH ref and jti match', () => {
        const arr = applyEvidencePush([], mk('ref-1', 'jti-1', 's1', 1000));
        assert.equal(evidenceProvesWrite({ operationEvidence: arr }, 'ref-1', 'jti-1'), true);
        assert.equal(evidenceProvesWrite({ operationEvidence: arr }, 'ref-1', 'jti-OTHER'), false, 'jti mismatch → unproven');
        assert.equal(evidenceProvesWrite({ operationEvidence: arr }, 'ref-OTHER', 'jti-1'), false);
        assert.equal(evidenceProvesWrite({ operationEvidence: null }, 'ref-1', 'jti-1'), false, 'no evidence field → unproven');
    });

    it('SLO coverage: started entries younger than the window are provable (E4/E5)', () => {
        const now = Date.now();
        assert.equal(evidenceStillCovered(new Date(now - 10 * 60 * 1000), now), true, '10 min < 30 min SLO');
        assert.equal(evidenceStillCovered(new Date(now - 40 * 60 * 1000), now), false, '40 min > 30 min SLO → escalate');
        assert.equal(EVIDENCE_SLO_MS, 30 * 60 * 1000);
    });
});
