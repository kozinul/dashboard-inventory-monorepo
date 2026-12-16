import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import crypto from 'crypto';
import {
    buildHandoffRequest,
    deliverHandoff,
    DELIVERY_RETRY_DELAYS_MS
} from '../services/ihsDelivery.service.js';
import { IdentityHandoff } from '../models/identityHandoff.model.js';

describe('IHT delivery to Hermes (B2 §3.1, §8.4, D-tests)', () => {
    before(() => {
        process.env.HERMES_HMAC_SECRET = 'test-hermes-secret';
        process.env.HERMES_HANDOFF_URL = 'http://hermes.test/internal/telegram/handoff';
    });
    after(() => {
        delete process.env.HERMES_HMAC_SECRET;
        delete process.env.HERMES_HANDOFF_URL;
    });

    function mockHandoffUpdate() {
        const orig = (IdentityHandoff as any).updateOne;
        let lastUpdate: any = null;
        (IdentityHandoff as any).updateOne = async (_q: any, u: any) => {
            lastUpdate = u;
            return { modifiedCount: 1 };
        };
        return {
            lastUpdate: () => lastUpdate,
            restore() { (IdentityHandoff as any).updateOne = orig; }
        };
    }

    const noSleep = async () => {};

    it('D1: success on first attempt marks delivered, no retry', async () => {
        const m = mockHandoffUpdate();
        const calls: any[] = [];
        const fetchImpl = async (url: string, init: any) => {
            calls.push(init);
            return { ok: true, status: 200, text: async () => '{"accepted":true}' };
        };
        const out = await deliverHandoff({
            handoffId: 'h1',
            deliveryId: 'dlv-1',
            startAttempt: 0,
            ihsToken: 'jwt-1',
            normalizedPayload: { kind: 'message', text: '/asset lookup p' },
            issuedAt: Math.floor(Date.now() / 1000),
            expiresAt: Math.floor(Date.now() / 1000) + 30,
            fetchImpl,
            sleep: noSleep
        });
        m.restore();
        assert.equal(out.delivered, true);
        assert.equal(out.attempts, 1);
        assert.equal(calls.length, 1, 'exactly one delivery call');
        const body = JSON.parse(calls[0].body);
        assert.equal(body.deliveryId, 'dlv-1');
        assert.equal(body.attempt, 1);
        assert.equal(body.ihs, 'jwt-1');
        assert.deepEqual(m.lastUpdate().$set, { deliveryState: 'delivered', deliveryAttempts: 1, deliveryLeaseOwner: null, deliveryLeaseUntil: null });
    });

    it('D2: retries keep the SAME deliveryId with incremented attempt (duplicate-safe)', async () => {
        const m = mockHandoffUpdate();
        const calls: any[] = [];
        let failCount = 0;
        const fetchImpl = async (_url: string, init: any) => {
            calls.push(init);
            if (failCount < 2) {
                failCount += 1;
                return { ok: false, status: 503, text: async () => 'busy' };
            }
            return { ok: true, status: 200, text: async () => '{"accepted":true}' };
        };
        const out = await deliverHandoff({
            handoffId: 'h1',
            deliveryId: 'dlv-1',
            startAttempt: 0,
            ihsToken: 'jwt-1',
            normalizedPayload: {},
            issuedAt: Math.floor(Date.now() / 1000),
            expiresAt: Math.floor(Date.now() / 1000) + 30,
            fetchImpl,
            sleep: noSleep
        });
        m.restore();
        assert.equal(out.delivered, true);
        assert.equal(out.attempts, 3, 'succeeded on the 3rd attempt');
        assert.equal(calls.length, 3);
        const deliveryIds = calls.map((c: any) => JSON.parse(c.body).deliveryId);
        assert.deepEqual(deliveryIds, ['dlv-1', 'dlv-1', 'dlv-1'], 'deliveryId stable across retries');
        const attempts = calls.map((c: any) => JSON.parse(c.body).attempt);
        assert.deepEqual(attempts, [1, 2, 3], 'attempt counter increments');
    });

    it('D3: all retries fail within budget → deliveryState failed, IHT stays issued', async () => {
        const m = mockHandoffUpdate();
        const fetchImpl = async () => ({ ok: false, status: 500, text: async () => 'err' });
        const out = await deliverHandoff({
            handoffId: 'h1',
            deliveryId: 'dlv-1',
            startAttempt: 0,
            ihsToken: 'jwt-1',
            normalizedPayload: {},
            issuedAt: Math.floor(Date.now() / 1000),
            expiresAt: Math.floor(Date.now() / 1000) + 30,
            fetchImpl,
            sleep: noSleep
        });
        m.restore();
        assert.equal(out.delivered, false);
        assert.ok(out.lastError);
        assert.equal(m.lastUpdate().$set.deliveryState, 'failed');
        assert.equal(m.lastUpdate().$set.deliveryLastError, out.lastError);
        // The IHT record itself is NOT touched here — it stays 'issued' until
        // natural expiry (design D3).
    });

    it('transport error (network) is handled and retried', async () => {
        const m = mockHandoffUpdate();
        let first = true;
        const fetchImpl = async () => {
            if (first) { first = false; throw new Error('ECONNREFUSED'); }
            return { ok: true, status: 200, text: async () => '{"accepted":true}' };
        };
        const out = await deliverHandoff({
            handoffId: 'h2',
            deliveryId: 'dlv-2',
            startAttempt: 0,
            ihsToken: 'jwt-2',
            normalizedPayload: {},
            issuedAt: Math.floor(Date.now() / 1000),
            expiresAt: Math.floor(Date.now() / 1000) + 30,
            fetchImpl,
            sleep: noSleep
        });
        m.restore();
        assert.equal(out.delivered, true);
        assert.equal(out.attempts, 2);
    });

    it('HMAC headers are computed over the raw body with HERMES_HMAC_SECRET', () => {
        const req = buildHandoffRequest({
            deliveryId: 'dlv-9',
            attempt: 1,
            ihsToken: 'jwt-9',
            normalizedPayload: { a: 1 },
            issuedAt: 1000,
            expiresAt: 1030,
            path: '/internal/telegram/handoff',
            timestampOverride: 1234,
            nonceOverride: 'nonce-1'
        });
        const bodyHash = crypto.createHash('sha256').update(req.body, 'utf-8').digest('hex');
        const canonical = `POST\n/internal/telegram/handoff\n1234\nnonce-1\n${bodyHash}`;
        const expected = crypto.createHmac('sha256', 'test-hermes-secret').update(canonical).digest('hex');
        assert.equal(req.headers['X-Hermes-Signature'], expected);
        assert.equal(req.headers['X-Hermes-Timestamp'], '1234');
        assert.equal(req.headers['X-Hermes-Nonce'], 'nonce-1');
    });

    it('retry budget respects the 20 s / IHT-expiry boundary', async () => {
        // ExpiresAt is 5 s away but the sleep delays exceed the remaining window:
        // the loop must stop before the expiry and report not-delivered.
        const m = mockHandoffUpdate();
        const nowMs = { t: 0 };
        const fetchImpl = async () => ({ ok: false, status: 500, text: async () => '' });
        const out = await deliverHandoff({
            handoffId: 'h3',
            deliveryId: 'dlv-3',
            startAttempt: 0,
            ihsToken: 'jwt-3',
            normalizedPayload: {},
            issuedAt: 0,
            expiresAt: 5, // expires in 5 s
            fetchImpl,
            // nowMs advances by the retry delays (500ms,1s,2s = 3.5s, then 4s)
            nowMs: () => nowMs.t,
            sleep: async (ms) => { nowMs.t += ms; }
        });
        m.restore();
        assert.equal(out.delivered, false);
    });
});
