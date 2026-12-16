import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import { verifyTelegramSession } from './telegramSession.middleware.js';
import { signSessionAssertion } from '../services/telegramSession.service.js';
import { TelegramSession } from '../models/telegramSession.model.js';
import { User } from '../models/user.model.js';
import { RolePermission } from '../models/rolePermission.model.js';

const SECRET = 'test-session-secret';
const USER_ID = new mongoose.Types.ObjectId().toHexString();
const TELEGRAM_ID = '777';

let userStub: any;
let registry: any[];

function matches(doc: any, q: any): boolean {
    return Object.entries(q).every(([k, v]) => {
        if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
            if ('$lt' in v) return doc[k] < (v as any).$lt;
            return true;
        }
        return doc[k] === v;
    });
}

function wire() {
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
    (User as any).findById = (id: string) => ({ select: async (_s?: string) => (userStub && userStub._id === id ? userStub : null) });
    (TelegramSession as any).create = async (doc: any) => { registry.push(doc); return doc; };
    (TelegramSession as any).findOne = async (q: any) => registry.find((d) => d.assertionJti === q.assertionJti) ?? null;
    (TelegramSession as any).updateMany = async (q: any, u: any) => {
        let m = 0;
        for (const d of registry) if (matches(d, q)) { Object.assign(d, u.$set); m++; }
        return { modifiedCount: m };
    };
    // No DB permission overrides in these tests.
    (RolePermission as any).findOne = async () => null;
}

function makeReqRes(headers: Record<string, string> = {}, body: any = {}) {
    const req: any = { headers, body };
    let responded = false;
    const res: any = {
        statusCode: 200,
        body: null as any,
        status(c: number) { this.statusCode = c; return this; },
        json(d: any) { this.body = d; responded = true; return this; }
    };
    return { req, res, done: () => responded };
}

beforeEach(() => {
    process.env.TELEGRAM_SESSION_SECRET = SECRET;
    wire();
});
afterEach(() => {
    delete process.env.TELEGRAM_SESSION_SECRET;
});

describe('verifyTelegramSession (consumer)', () => {
    it('proceeds with the live user + branch + permissions on a valid Bearer assertion', async () => {
        const { assertion } = await (async () => signSessionAssertion({ ihsJti: 'j', user: { _id: USER_ID, telegramId: TELEGRAM_ID }, telegramId: TELEGRAM_ID }) as any)();
        const { req, res } = makeReqRes({ authorization: 'Bearer ' + assertion });
        let called = false;
        const next = () => { called = true; };
        await verifyTelegramSession(req, res, next);
        assert.equal(called, true, 'next() called — the request proceeds to RBAC');
        assert.equal((req.user as any)._id, USER_ID, 'live user attached to req.user');
        assert.equal(req.sessionBranchId, 'branch-A', 'live branch scope attached');
        assert.ok(Array.isArray(req.sessionPermissions), 'live merged permissions attached');
    });

    it('rejects a missing assertion with 401', async () => {
        const { req, res } = makeReqRes({}, {});
        let called = false;
        await verifyTelegramSession(req, res, () => { called = true; });
        assert.equal(called, false);
        assert.equal(res.statusCode, 401);
        assert.equal(res.body.reason, 'missing_session_assertion');
    });

    it('rejects a revoked assertion with 401', async () => {
        const { assertion } = await (async () => signSessionAssertion({ ihsJti: 'j', user: { _id: USER_ID, telegramId: TELEGRAM_ID }, telegramId: TELEGRAM_ID }) as any)();
        const { revokeSessions } = await import('../services/telegramSession.service.js');
        await revokeSessions({ userId: USER_ID, reason: 'telegram_unlinked' });
        const { req, res } = makeReqRes({ authorization: 'Bearer ' + assertion });
        let called = false;
        await verifyTelegramSession(req, res, () => { called = true; });
        assert.equal(called, false);
        assert.equal(res.statusCode, 401);
        assert.equal(res.body.reason, 'session_revoked');
    });

    it('rejects when the user is inactive, even though the token is valid', async () => {
        const { assertion } = await (async () => signSessionAssertion({ ihsJti: 'j', user: { _id: USER_ID, telegramId: TELEGRAM_ID }, telegramId: TELEGRAM_ID }) as any)();
        userStub.isActive = false;
        const { req, res } = makeReqRes({ authorization: 'Bearer ' + assertion });
        let called = false;
        await verifyTelegramSession(req, res, () => { called = true; });
        assert.equal(called, false);
        assert.equal(res.statusCode, 401);
        assert.equal(res.body.reason, 'session_user_inactive');
    });

    it('rejects when the telegram identity no longer matches', async () => {
        const { assertion } = await (async () => signSessionAssertion({ ihsJti: 'j', user: { _id: USER_ID, telegramId: TELEGRAM_ID }, telegramId: TELEGRAM_ID }) as any)();
        userStub.telegramId = '999'; // rebound to a different identity
        const { req, res } = makeReqRes({ authorization: 'Bearer ' + assertion });
        let called = false;
        await verifyTelegramSession(req, res, () => { called = true; });
        assert.equal(called, false);
        assert.equal(res.statusCode, 401);
        assert.equal(res.body.reason, 'session_identity_mismatch');
    });
});
