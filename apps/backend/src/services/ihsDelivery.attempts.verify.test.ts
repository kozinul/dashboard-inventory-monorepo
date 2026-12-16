import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import {
    deliverHandoff,
    resumeStrandedDelivery,
    DELIVERY_RETRY_DELAYS_MS,
    FetchImpl
} from '../services/ihsDelivery.service.js';

/**
 * B2 FINAL VERIFICATION — TASK B: deliveryAttempts counter.
 *
 * DB-less (mocks IdentityHandoff.updateOne) proof of:
 *   - the attempt NUMBER sequence actually sent for a failing delivery (1,2,3,4)
 *   - that a first-attempt failure does NOT leave the counter at zero
 *   - that crash-resume continues at deliveryAttempts + 1 (never re-sending a
 *     confirmed attempt number)
 *   - that deliveryId and jti are stable across resume.
 *
 * Mirrors the mock pattern in ihsDelivery.service.test.ts.
 */
const noSleep = async () => {};

function mockPersists() {
    const persists: any[] = [];
    const orig = (IdentityHandoff as any).updateOne;
    (IdentityHandoff as any).updateOne = async (_q: any, u: any) => {
        persists.push(u);
        return { modifiedCount: 1 };
    };
    return {
        persists,
        lastPersistedAttempts() {
            for (let i = persists.length - 1; i >= 0; i--) {
                if (persists[i].$set && persists[i].$set.deliveryAttempts !== undefined) {
                    return persists[i].$set.deliveryAttempts;
                }
            }
            return undefined;
        },
        restore() { (IdentityHandoff as any).updateOne = orig; }
    };
}

function recordingFetch(failStatus = 500): { impl: FetchImpl; attempts: number[] } {
    const attempts: number[] = [];
    const impl: FetchImpl = async (_url, init) => {
        attempts.push(JSON.parse(init.body).attempt);
        return { ok: failStatus === 200, status: failStatus, text: async () => (failStatus === 200 ? '{"accepted":true}' : 'err') };
    };
    return { impl, attempts };
}

function resumeSeed(deliveryAttempts: number) {
    return {
        _id: new mongoose.Types.ObjectId() as any,
        jti: 'jti-stable-42',
        updateId: 9999,
        telegramId: '12345678',
        chatId: '87654321',
        messageId: 42,
        messageHash: 'hash-jti-stable-42',
        updateKind: 'message',
        purpose: 'action',
        allowedAction: 'asset.lookup',
        intentHash: 'ih-42',
        deliveryId: 'dlv-stable-42',
        deliveryAttempts,
        issuedAt: new Date(Date.now() - 1000),
        expiresAt: new Date(Date.now() + 30_000)
    };
}

describe('TASK B — deliveryAttempts counter (sequence / failure / crash-resume)', () => {
    before(() => { process.env.TELEGRAM_HANDOFF_SECRET = 'b2-task-b-secret'; process.env.HERMES_HMAC_SECRET = 'b2-task-b-hermes'; });
    after(() => { delete process.env.TELEGRAM_HANDOFF_SECRET; delete process.env.HERMES_HMAC_SECRET; });

    it('total-failure: attempts actually sent are the full sequence 1,2,3,4 and all are recorded in deliveryAttempts', async () => {
        const m = mockPersists();
        const { impl, attempts } = recordingFetch(500);
        const out = await deliverHandoff({
            handoffId: 'hB1', deliveryId: 'dlv-b1', startAttempt: 0,
            ihsToken: 'jwt-b1', normalizedPayload: {},
            issuedAt: Math.floor(Date.now() / 1000),
            expiresAt: Math.floor(Date.now() / 1000) + 30,
            fetchImpl: impl, sleep: noSleep
        });
        m.restore();
        assert.equal(out.delivered, false);
        // Exactly (retryDelays.length + 1) HTTP attempts are made for a full run.
        assert.equal(attempts.length, DELIVERY_RETRY_DELAYS_MS.length + 1, '4 HTTP attempts made');
        assert.deepEqual(attempts, [1, 2, 3, 4], 'attempt NUMBER sequence is 1,2,3,4 (no gaps, no repeats)');
        assert.equal(m.lastPersistedAttempts(), 4, 'every attempt actually made is recorded (deliveryAttempts == calls made)');
    });

    it('first-attempt failure does NOT leave the counter at zero (partial + total failure)', async () => {
        // Case 1: call 1 fails, call 2 succeeds -> persisted deliveryAttempts == 2.
        let m = mockPersists();
        let { impl, attempts } = recordingFetch(500);
        // custom: fail first, succeed second
        const partialImpl: FetchImpl = async (_u, init) => {
            attempts.push(JSON.parse(init.body).attempt);
            return attempts.length === 1
                ? { ok: false, status: 503, text: async () => 'busy' }
                : { ok: true, status: 200, text: async () => '{"accepted":true}' };
        };
        const out1 = await deliverHandoff({
            handoffId: 'hB2', deliveryId: 'dlv-b2', startAttempt: 0,
            ihsToken: 'jwt-b2', normalizedPayload: {},
            issuedAt: Math.floor(Date.now() / 1000), expiresAt: Math.floor(Date.now() / 1000) + 30,
            fetchImpl: partialImpl, sleep: noSleep
        });
        m.restore();
        assert.equal(out1.delivered, true);
        assert.equal(out1.attempts, 2, 'succeeded on the 2nd attempt');
        assert.equal(m.lastPersistedAttempts(), 2, 'first-attempt failure did NOT leave counter at zero');

        // Case 2: total failure -> persisted deliveryAttempts == 4 (still non-zero).
        m = mockPersists();
        const full = recordingFetch(500);
        await deliverHandoff({
            handoffId: 'hB2b', deliveryId: 'dlv-b2b', startAttempt: 0,
            ihsToken: 'jwt-b2b', normalizedPayload: {},
            issuedAt: Math.floor(Date.now() / 1000), expiresAt: Math.floor(Date.now() / 1000) + 30,
            fetchImpl: full.impl, sleep: noSleep
        });
        m.restore();
        assert.equal(m.lastPersistedAttempts(), 4, 'total failure leaves a non-zero, accurate counter');
    });

    it('crash-resume continues at deliveryAttempts + 1 (never re-sending a confirmed attempt number)', async () => {
        // A record whose LAST PERSISTED deliveryAttempts is 2 (e.g. a previous run
        // confirmed attempts 1,2 then the process crashed). Resume must start at 3.
        let m = mockPersists();
        let { impl, attempts } = recordingFetch(200); // succeeds on the very first resume call
        let out = await resumeStrandedDelivery(resumeSeed(2), { fetchImpl: impl, sleep: noSleep });
        m.restore();
        assert.equal(out.delivered, true);
        assert.equal(attempts[0], 3, 'resume starts at deliveryAttempts(2) + 1 = 3, not <= 2');
        assert.equal(out.attempts, 3);

        // After a total-failure run the record is deliveryAttempts=4. A resume
        // must start at 5 — strictly above any confirmed number.
        m = mockPersists();
        const rec2 = recordingFetch(200);
        out = await resumeStrandedDelivery(resumeSeed(4), { fetchImpl: rec2.impl, sleep: noSleep });
        m.restore();
        assert.equal(rec2.attempts[0], 5, 'resume strictly above the highest confirmed attempt (4 -> start 5)');
    });

    it('crash-retry: unconfirmed attempts from a crashed run MAY be re-sent (dedup-safe); deliveryId + jti stay identical', async () => {
        // Model a crash mid-first-run: nothing was persisted, so deliveryAttempts
        // in the record is still 0. Resume starts at 1 and re-sends attempt 1
        // (unconfirmed) — SAFE and dedup-safe; it is NOT an erroneous repeat of a
        // CONFIRMED attempt (none was confirmed).
        const m = mockPersists();
        const seed0 = recordingFetch(200);
        const out = await resumeStrandedDelivery(resumeSeed(0), { fetchImpl: seed0.impl, sleep: noSleep });
        m.restore();
        assert.equal(out.delivered, true);
        assert.equal(out.attempts, 1, 'unconfirmed (0 persisted) resumes at 1 — safe re-send, not an erroneous repeat of a confirmed attempt');

        // deliveryId + jti stability: two independent resumes of the same handoff
        // carry the SAME deliveryId (body) and the SAME jti (re-signed IHT).
        const bodies: string[] = [];
        const bodyImpl: FetchImpl = async (_u, init) => {
            bodies.push(init.body);
            return { ok: true, status: 200, text: async () => '{"accepted":true}' };
        };
        const m2 = mockPersists();
        await resumeStrandedDelivery(resumeSeed(2), { fetchImpl: bodyImpl, sleep: noSleep });
        await resumeStrandedDelivery(resumeSeed(2), { fetchImpl: bodyImpl, sleep: noSleep });
        m2.restore();
        assert.equal(bodies.length, 2);
        const parsed = bodies.map(b => JSON.parse(b));
        assert.deepEqual(parsed.map(p => p.deliveryId), ['dlv-stable-42', 'dlv-stable-42'], 'deliveryId identical across resumes');
        const jtiOf = parsed.map(p => (jwt.decode(p.ihs) as any).jti);
        assert.deepEqual(jtiOf, ['jti-stable-42', 'jti-stable-42'], 'jti identical across resumes (re-signed IHT keeps identity)');
    });
});
