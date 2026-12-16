import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import crypto from 'crypto';
import { User } from '../models/user.model.js';
import { TelegramSession } from '../models/telegramSession.model.js';
import { generatePairingToken, linkTelegram, unlinkTelegram } from './telegramPairing.controller.js';

// ---------------------------------------------------------------------------
// generatePairingToken — the pairing entry point (authenticated, self-only).
// The plaintext rawToken MUST be delivered to the requesting user so the
// /pair flow can complete end-to-end; only its SHA-256 hash is persisted.
// ---------------------------------------------------------------------------

function makeReq(respond: Record<string, unknown> = {}, user: Record<string, unknown> | null = null) {
    const req: any = { body: respond, user: user ?? { _id: 'u1' } };
    return req;
}

function makeRes() {
    const res: any = {
        statusCode: 200,
        body: undefined as unknown,
        status(code: number) {
            this.statusCode = code;
            return this;
        },
        json(payload: unknown) {
            this.body = payload;
            return this;
        }
    };
    return res;
}

function makeUserDoc(overrides: Record<string, unknown> = {}) {
    return {
        _id: 'u1',
        isActive: true,
        status: 'Active',
        telegramId: undefined,
        telegramPairingTokenHash: undefined,
        telegramPairingExpiresAt: undefined,
        save: async function () {
            return this;
        },
        ...overrides
    } as any;
}

// Global: stub the session-registry write used by revokeSessions() inside
// unlinkTelegram so unit tests never reach for a real connection.
let revokeCalls: Array<{ filter: Record<string, unknown>; reason: string }> = [];
beforeEach(() => {
    revokeCalls = [];
    (TelegramSession as any).updateMany = async (filter: Record<string, unknown>, update: any) => {
        revokeCalls.push({ filter, reason: update?.$set?.revokeReason });
        return { modifiedCount: 0 };
    };
});

describe('generatePairingToken', () => {
    beforeEach(() => {
        (User as any).findById = async () => makeUserDoc();
    });

    it('delivers the plaintext rawToken once; only its SHA-256 hash is persisted', async () => {
        const userDoc = makeUserDoc();
        (User as any).findById = async () => userDoc;

        const res = makeRes();
        await generatePairingToken(makeReq({ userId: 'u1' }), res, () => {});

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.match(res.body.rawToken, /^[0-9a-f]{64}$/, 'rawToken is a 64-hex secret');
        assert.ok(res.body.expiresAt, 'expiresAt is reported');

        // The persisted hash is exactly sha256(rawToken) — the single
        // binding the /pair link step verifies against.
        const expectedHash = crypto.createHash('sha256').update(res.body.rawToken).digest('hex');
        assert.equal(userDoc.telegramPairingTokenHash, expectedHash);
        assert.ok(userDoc.telegramPairingExpiresAt instanceof Date);
    });

    it('rejects generating for another user (self-only, 403)', async () => {
        const res = makeRes();
        await generatePairingToken(makeReq({ userId: 'someone-else' }), res, () => {});
        assert.equal(res.statusCode, 403);
    });

    it('rejects when the account already has a Telegram linked (409)', async () => {
        (User as any).findById = async () => makeUserDoc({ telegramId: '42' });
        const res = makeRes();
        await generatePairingToken(makeReq({ userId: 'u1' }), res, () => {});
        assert.equal(res.statusCode, 409);
    });

    it('rejects non-active accounts with the corrected message (401)', async () => {
        (User as any).findById = async () => makeUserDoc({ status: 'Inactive' });
        const res = makeRes();
        let thrown: unknown;
        await generatePairingToken(makeReq({ userId: 'u1' }), res, (e: unknown) => { thrown = e; });
        assert.equal(res.statusCode, 401);
        assert.match(String((thrown as Error).message), /not in Active status/);
    });

    it('requires a userId (400)', async () => {
        const res = makeRes();
        let thrown: unknown;
        await generatePairingToken(makeReq({}), res, (e: unknown) => { thrown = e; });
        assert.equal(res.statusCode, 400);
        assert.match(String((thrown as Error).message), /userId is required/);
    });
});

describe('linkTelegram', () => {
    it('reads the telegramId exclusively from the consumed IHT, never the body', async () => {
        // Pre-seed a user carrying an unexpired pairing token hash so the
        // atomic find-and-bind succeeds.
        const tokenHash = crypto.createHash('sha256').update('x'.repeat(64)).digest('hex');
        let found: any = null;
        (User as any).findOneAndUpdate = async (_q: any, _u: any, _o: any) => {
            found = { _id: 'u1', telegramId: '42' };
            return found;
        };

        const req: any = {
            body: { tokenHash, telegramId: 'EVIL-ATTACKER' }, // body telegramId must be ignored
            ihs: { handoff: { telegramId: '42' } }
        };
        const res = makeRes();
        await linkTelegram(req, res, () => {});

        assert.equal(res.body.success, true);
        assert.equal(res.body.telegramId, '42', 'the IHT identity wins; body value ignored');
    });

    it('fails closed when the ihs context is missing (401)', async () => {
        const req: any = { body: { tokenHash: 'a'.repeat(64) } };
        const res = makeRes();
        await linkTelegram(req, res, () => {});
        assert.equal(res.statusCode, 401);
        assert.equal(res.body.reason, 'ihs context missing');
    });

    it('rejects an unknown / expired token (401)', async () => {
        (User as any).findOneAndUpdate = async () => null;
        const req: any = { body: { tokenHash: 'a'.repeat(64) }, ihs: { handoff: { telegramId: '42' } } };
        const res = makeRes();
        let thrown: unknown;
        await linkTelegram(req, res, (e: unknown) => { thrown = e; });
        assert.equal(res.statusCode, 401);
        assert.match(String((thrown as Error).message), /Invalid or expired pairing token/);
    });
});

describe('unlinkTelegram', () => {
    it('clears the binding, pairing token and expiry from the user document', async () => {
        const userDoc = makeUserDoc({ telegramId: '42', telegramPairingTokenHash: 'abc', telegramPairingExpiresAt: new Date() });
        (User as any).findById = async () => userDoc;

        const res = makeRes();
        await unlinkTelegram(makeReq({ userId: 'u1' }), res, () => {});

        assert.equal(res.body.success, true);
        assert.equal(userDoc.telegramId, undefined);
        assert.equal(userDoc.telegramPairingTokenHash, undefined);
        assert.equal(userDoc.telegramPairingExpiresAt, undefined);
        // Revocation wiring: unlink must mark the user's assertions revoked.
        assert.equal(revokeCalls.length, 1, 'exactly one revocation issued');
        assert.equal(revokeCalls[0].reason, 'telegram_unlinked');
        assert.equal(revokeCalls[0].filter.revoked, false);
    });

    it('rejects unlinking another user (403)', async () => {
        const res = makeRes();
        await unlinkTelegram(makeReq({ userId: 'someone-else' }), res, () => {});
        assert.equal(res.statusCode, 403);
    });
});

// ---------------------------------------------------------------------------
// User model schema fields
// ---------------------------------------------------------------------------
describe('Telegram Pairing & User Model Logic', () => {
    it('defines user schema fields for telegram integration correctly', () => {
        const paths = User.schema.paths;
        assert.ok(paths.telegramId);
        assert.ok(paths.telegramPairingTokenHash);
        assert.ok(paths.telegramPairingExpiresAt);
    });

    it('creates token hash correctly using crypto', () => {
        const rawToken = crypto.randomBytes(32);
        const hash1 = crypto.createHash('sha256').update(rawToken).digest('hex');
        const hash2 = crypto.createHash('sha256').update(rawToken).digest('hex');
        assert.equal(hash1, hash2);
        assert.equal(hash1.length, 64);
    });
});
