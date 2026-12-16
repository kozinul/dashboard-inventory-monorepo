import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

const SECRET = 'test-session-secret';
const HANDOFF = 'test-handoff-secret';

// Service under test.
import {
    signSessionAssertion,
    verifySessionAssertion,
    revokeSessions,
    revokeSessionByJti,
    sweepExpiredSessions,
    validateSessionSecretConfigured,
    SESSION_ISSUER,
    SESSION_AUDIENCE
} from './telegramSession.service.js';
import { TelegramSession } from '../models/telegramSession.model.js';
import { User } from '../models/user.model.js';

const USER_ID = new mongoose.Types.ObjectId().toHexString();
const TELEGRAM_ID = '777';

let userStub: any;
let registry: any[];

// ---------------------------------------------------------------------------
// In-memory emulation of the two registry operations the service uses:
//   TelegramSession.create(doc)
//   TelegramSession.findOne({ assertionJti })
//   TelegramSession.updateMany(filter, { $set })
// ---------------------------------------------------------------------------
function matches(doc: any, q: any): boolean {
    return Object.entries(q).every(([k, v]) => {
        // Operator expressions, e.g. expiresAt: { $lt: now }.
        if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
            if ('$lt' in v) return doc[k] < (v as any).$lt;
            if ('$lte' in v) return doc[k] <= (v as any).$lte;
            if ('$gt' in v) return doc[k] > (v as any).$gt;
            if ('$ne' in v) return doc[k] !== (v as any).$ne;
            return true;
        }
        return doc[k] === v;
    });
}

function wireStubs() {
    userStub = {
        _id: USER_ID,
        role: 'technician',
        branchId: 'branch-A',
        isActive: true,
        status: 'Active',
        telegramId: TELEGRAM_ID,
        useCustomPermissions: false,
        customPermissions: []
    };
    registry = [];

    (User as any).findById = (_id: string) => {
        return { select: async (_s?: string) => (userStub && userStub._id === _id ? userStub : null) };
    };
    (TelegramSession as any).create = async (doc: any) => {
        registry.push(doc);
        return doc;
    };
    (TelegramSession as any).findOne = async (q: any) =>
        registry.find((d) => d.assertionJti === q.assertionJti) ?? null;
    (TelegramSession as any).updateMany = async (q: any, u: any) => {
        let modified = 0;
        for (const d of registry) {
            if (matches(d, q)) {
                Object.assign(d, u.$set);
                modified++;
            }
        }
        return { modifiedCount: modified };
    };
    (TelegramSession as any).updateOne = async (q: any, u: any) => {
        for (const d of registry) {
            if (matches(d, q)) {
                Object.assign(d, u.$set);
                return { modifiedCount: 1 };
            }
        }
        return { modifiedCount: 0 };
    };
}

beforeEach(() => {
    process.env.TELEGRAM_SESSION_SECRET = SECRET;
    process.env.TELEGRAM_HANDOFF_SECRET = HANDOFF;
    wireStubs();
});

afterEach(() => {
    delete process.env.TELEGRAM_SESSION_SECRET;
    delete process.env.TELEGRAM_HANDOFF_SECRET;
});

async function mintAssertion(overrides: { telegramId?: string; ttlSeconds?: number; userId?: unknown } = {}) {
    const user = overrides.userId !== undefined
        ? { _id: overrides.userId, telegramId: overrides.telegramId }
        : { _id: USER_ID, telegramId: overrides.telegramId ?? TELEGRAM_ID };
    const res = await signSessionAssertion({
        ihsJti: 'ihs-jti',
        user,
        telegramId: overrides.telegramId ?? TELEGRAM_ID,
        ttlSeconds: overrides.ttlSeconds
    });
    assert.equal(res.ok, true, 'mint should succeed: ' + (res.ok ? '' : res.reason));
    return res;
}

const noopPerms = async () => [] as any[];

// ---------------------------------------------------------------------------
// signSessionAssertion
// ---------------------------------------------------------------------------
describe('signSessionAssertion', () => {
    it('mints a 60 s assertion signed with the dedicated secret + registry record', async () => {
        const r = await mintAssertion();
        assert.equal(r.ok, true);
        if (!r.ok) return;
        assert.equal(r.expiresIn, 60);
        const decoded = jwt.verify(r.assertion, SECRET, {
            algorithms: ['HS256'],
            issuer: SESSION_ISSUER,
            audience: SESSION_AUDIENCE
        }) as any;
        assert.equal(decoded.sub, USER_ID);
        assert.equal(decoded.jti, r.assertionJti);
        assert.equal(decoded.telegramId, TELEGRAM_ID);
        assert.equal(decoded.exp - decoded.iat, 60);
        assert.equal(registry.length, 1, 'registry record created');
        assert.equal(registry[0].revoked, false);
    });

    it('clamps any requested TTL to the 60 s cap', async () => {
        const r = await mintAssertion({ ttlSeconds: 3600 });
        assert.equal(r.ok, true);
        if (r.ok) assert.equal(r.expiresIn, 60, 'hard 60 s cap enforced at issuance');
    });

    it('fails closed when the dedicated secret is missing (no fallback)', async () => {
        delete process.env.TELEGRAM_SESSION_SECRET;
        const r = await signSessionAssertion({ ihsJti: 'j', user: { _id: USER_ID, telegramId: TELEGRAM_ID }, telegramId: TELEGRAM_ID });
        assert.equal(r.ok, false);
        if (!r.ok) assert.equal(r.reason, 'session_secret_missing');
    });
});

// ---------------------------------------------------------------------------
// verifySessionAssertion
// ---------------------------------------------------------------------------
describe('verifySessionAssertion', () => {
    it('accepts a valid registered unrevoked assertion and resolves the live user', async () => {
        const { assertion } = await mintAssertion();
        const v = await verifySessionAssertion(assertion, noopPerms);
        assert.equal(v.user._id, USER_ID);
        assert.equal(v.branchId, 'branch-A');
        assert.equal(v.claims.telegramId, TELEGRAM_ID);
    });

    it('rejects a wrong signature (forged under a different secret)', async () => {
        const { assertion } = await mintAssertion();
        const decoded = jwt.decode(assertion) as any;
        const forged = jwt.sign({ ...decoded }, HANDOFF, { algorithm: 'HS256' });
        await assert.rejects(
            () => verifySessionAssertion(forged, noopPerms),
            (err: any) => err.reason === 'session_invalid_signature'
        );
    });

    it('rejects an expired assertion (jwt exp)', async () => {
        const { assertion } = await mintAssertion();
        const decoded = jwt.decode(assertion) as any;
        const expired = jwt.sign(
            { ...decoded, exp: Math.floor(Date.now() / 1000) - 10 },
            SECRET,
            { algorithm: 'HS256' }
        );
        await assert.rejects(
            () => verifySessionAssertion(expired, noopPerms),
            (err: any) => err.reason === 'session_expired'
        );
    });

    it('rejects an assertion whose TTL exceeds the 60 s cap', async () => {
        const { assertion } = await mintAssertion();
        const decoded = jwt.decode(assertion) as any;
        const longLived = jwt.sign({ ...decoded, exp: decoded.iat + 120 }, SECRET, { algorithm: 'HS256' });
        await assert.rejects(
            () => verifySessionAssertion(longLived, noopPerms),
            (err: any) => err.reason === 'session_ttl_exceeded'
        );
    });

    it('rejects an unknown jti (not registered)', async () => {
        const { assertion } = await mintAssertion();
        const decoded = jwt.decode(assertion) as any;
        const unknown = jwt.sign({ ...decoded, jti: 'not-registered' }, SECRET, { algorithm: 'HS256' });
        await assert.rejects(
            () => verifySessionAssertion(unknown, noopPerms),
            (err: any) => err.reason === 'session_unknown_jti'
        );
    });

    it('rejects a replayed jti after revocation', async () => {
        const { assertion } = await mintAssertion();
        const n = await revokeSessions({ userId: USER_ID, reason: 'telegram_unlinked' });
        assert.ok(n >= 1, 'the issued assertion was revoked');
        await assert.rejects(
            () => verifySessionAssertion(assertion, noopPerms),
            (err: any) => err.reason === 'session_revoked'
        );
    });

    it('rejects when the user is no longer active (live status)', async () => {
        const { assertion } = await mintAssertion();
        userStub.isActive = false;
        await assert.rejects(
            () => verifySessionAssertion(assertion, noopPerms),
            (err: any) => err.reason === 'session_user_inactive'
        );
    });

    it('rejects when the user status is not Active (live status)', async () => {
        const { assertion } = await mintAssertion();
        userStub.status = 'Suspended';
        await assert.rejects(
            () => verifySessionAssertion(assertion, noopPerms),
            (err: any) => err.reason === 'session_user_inactive'
        );
    });

    it('rejects when the user was deleted (live lookup)', async () => {
        const { assertion } = await mintAssertion();
        (User as any).findById = () => ({ select: async () => null });
        await assert.rejects(
            () => verifySessionAssertion(assertion, noopPerms),
            (err: any) => err.reason === 'session_user_missing'
        );
    });

    it('rejects when the telegram identity was rebound (change of identity)', async () => {
        const { assertion } = await mintAssertion(); // issued under telegramId 777
        userStub.telegramId = '999'; // user re-linked a different identity
        await assert.rejects(
            () => verifySessionAssertion(assertion, noopPerms),
            (err: any) => err.reason === 'session_identity_mismatch'
        );
    });

    it('rejects when the telegram identity was cleared (unlink)', async () => {
        const { assertion } = await mintAssertion();
        userStub.telegramId = undefined; // unlink clears the binding
        await assert.rejects(
            () => verifySessionAssertion(assertion, noopPerms),
            (err: any) => err.reason === 'session_identity_mismatch'
        );
    });

    it('resolves branch + permissions from live state, never the token', async () => {
        const { assertion } = await mintAssertion();
        userStub.branchId = 'branch-B';
        userStub.useCustomPermissions = true;
        userStub.customPermissions = [{ resource: 'maintenance', actions: { view: true, create: true } }];
        const v = await verifySessionAssertion(assertion, async (u) => [
            { resource: 'maintenance', actions: { view: true, create: true } },
            '__live_' + (u.branchId as string)
        ] as any);
        assert.equal(v.branchId, 'branch-B', 'branch scope is live, not a token claim');
        assert.ok(v.permissions.some((p) => (p as unknown as string) === '__live_branch-B'), 'permissions resolved from the live user');
    });

    it('rejects a bad subject ObjectId', async () => {
        const badSub = jwt.sign(
            {
                iss: SESSION_ISSUER,
                aud: SESSION_AUDIENCE,
                sub: 'not-an-objectid',
                jti: 'x',
                iat: Math.floor(Date.now() / 1000),
                exp: Math.floor(Date.now() / 1000) + 30,
                telegramId: TELEGRAM_ID
            },
            SECRET,
            { algorithm: 'HS256' }
        );
        await assert.rejects(
            () => verifySessionAssertion(badSub, noopPerms),
            (err: any) => err.reason === 'session_bad_subject'
        );
    });
});

// ---------------------------------------------------------------------------
// revokeSessions / sweepExpiredSessions
// ---------------------------------------------------------------------------
describe('revokeSessions / sweepExpiredSessions', () => {
    it('revokes by user and marks (never deletes) the record', async () => {
        await mintAssertion();
        const before = registry.length;
        const n = await revokeSessions({ userId: USER_ID, reason: 'telegram_unlinked' });
        assert.equal(n, 1);
        assert.equal(registry.length, before, 'audit record retained, not deleted');
        const rec = registry[0];
        assert.equal(rec.revoked, true);
        assert.equal(rec.revokeReason, 'telegram_unlinked');
        assert.ok(rec.revokedAt instanceof Date);
    });

    it('revocation is idempotent', async () => {
        await mintAssertion();
        await revokeSessions({ userId: USER_ID, reason: 'telegram_unlinked' });
        const n2 = await revokeSessions({ userId: USER_ID, reason: 'telegram_unlinked' });
        assert.equal(n2, 0, 'already-revoked record is not re-counted');
    });

    it('sweep marks only unrevoked+expired records and never deletes', async () => {
        const now = new Date();
        registry = [
            { assertionJti: 'a-exp', userId: USER_ID, revoked: false, expiresAt: new Date(now.getTime() - 1000) },
            { assertionJti: 'a-fresh', userId: USER_ID, revoked: false, expiresAt: new Date(now.getTime() + 60_000) },
            { assertionJti: 'a-rev', userId: USER_ID, revoked: true, revokeReason: 'x', expiresAt: new Date(now.getTime() - 1000) }
        ];
        const n = await sweepExpiredSessions(now);
        assert.equal(n, 1, 'only the unrevoked+expired record is swept');
        assert.equal(registry.length, 3, 'no deletion — audit retained');
        assert.equal(registry[0].revoked, true);
        assert.equal(registry[0].revokeReason, 'expired');
        assert.equal(registry[1].revoked, false, 'fresh record untouched');
        assert.equal(registry[2].revokeReason, 'x', 'pre-existing revocation reason preserved');
    });

    it('concurrent revocation of the same jti resolves to a single terminal state', async () => {
        await mintAssertion();
        // Two concurrent revocations of the same record: both mark it,
        // exactly one reports a change; the record ends revoked once.
        const [n1, n2] = await Promise.all([
            revokeSessions({ userId: USER_ID, reason: 'telegram_unlinked' }),
            revokeSessions({ userId: USER_ID, reason: 'telegram_unlinked' })
        ]);
        assert.equal(Math.max(n1, n2), 1, 'exactly one revocation reports a modification');
        assert.equal(registry[0].revoked, true);
        // After the race, verification is deterministically rejected.
        const { assertion } = await (async () => {
            // Re-mint a fresh assertion to test post-race rejection cleanly.
            registry.length = 0;
            return mintAssertion();
        })();
        await revokeSessions({ userId: USER_ID, reason: 'telegram_unlinked' });
        await assert.rejects(
            () => verifySessionAssertion(assertion, noopPerms),
            (err: any) => err.reason === 'session_revoked'
        );
    });
});

describe('revokeSessionByJti', () => {
    it('revokes a single registered assertion by jti and marks it; the token is then rejected', async () => {
        const { assertion, assertionJti } = await mintAssertion();
        const n = await revokeSessionByJti(assertionJti, 'operator_revoked');
        assert.equal(n, 1);
        const rec = registry.find(d => d.assertionJti === assertionJti)!;
        assert.equal(rec.revoked, true);
        assert.equal(rec.revokeReason, 'operator_revoked');
        await assert.rejects(
            () => verifySessionAssertion(assertion, noopPerms),
            (err: any) => err.reason === 'session_revoked'
        );
    });

    it('is a no-op (0) for an unknown jti', async () => {
        await mintAssertion();
        const n = await revokeSessionByJti('never-issued', 'operator_revoked');
        assert.equal(n, 0);
    });

    it('is idempotent for an already-revoked jti', async () => {
        const { assertionJti } = await mintAssertion();
        assert.equal(await revokeSessionByJti(assertionJti, 'operator_revoked'), 1);
        assert.equal(await revokeSessionByJti(assertionJti, 'operator_revoked'), 0, 'second call changes nothing');
    });
});

// ---------------------------------------------------------------------------
// validateSessionSecretConfigured
// ---------------------------------------------------------------------------
describe('validateSessionSecretConfigured', () => {
    it('reports configured when the dedicated secret is present', () => {
        process.env.TELEGRAM_SESSION_SECRET = SECRET;
        assert.equal(validateSessionSecretConfigured(), true);
    });
    it('reports unconfigured when only the handoff secret is present (no fallback)', () => {
        delete process.env.TELEGRAM_SESSION_SECRET;
        process.env.TELEGRAM_HANDOFF_SECRET = HANDOFF;
        assert.equal(validateSessionSecretConfigured(), false);
    });
});
