import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import jwt from 'jsonwebtoken';
import { handleTelegramAction, handleSessionAssert, userHasRbacPermission } from '../controllers/telegramIht.controller.js';
import { Asset } from '../models/asset.model.js';
import { MaintenanceRecord } from '../models/maintenance.model.js';
import { TelegramSession } from '../models/telegramSession.model.js';
import { OperationLedger, deriveOperationId } from '../models/operationLedger.model.js';

/**
 * Action gateway tests (design step 4: backend is the sole authority for
 * user/role/permission/branch; free-text never reaches a business write).
 */
describe('Telegram action gateway (B2 §8.1)', () => {
    before(() => {
        process.env.TELEGRAM_HANDOFF_SECRET = 'test-secret';
    });
    after(() => {
        delete process.env.TELEGRAM_HANDOFF_SECRET;
    });

    function mockRes() {
        const res: any = { statusCode: 0, body: null, status(c: number) { res.statusCode = c; return res; }, json(d: any) { res.body = d; return res; } };
        return res;
    }
    function ctx(claims: Record<string, any>, user: Record<string, any>) {
        const body = (claims as any).__body ?? {};
        // Re-binding requires the normalized update the IHT was issued from.
        // Existing tests predate that invariant: synthesize a consistent
        // normalizedPayload unless the test supplies one explicitly.
        if (body.normalizedPayload === undefined) {
            const p: any = body.payload ?? {};
            const action = (claims as any).allowedAction;
            let text: string | null = null;
            if (action === 'asset.lookup') text = `/asset lookup ${p.query ?? ''}`;
            else if (action === 'maintenance.create') text = p.assetSerial ? `/maint create ${p.assetSerial} ${p.type} ${p.title}` : null;
            body.normalizedPayload = { text, mediaFileId: p.mediaFileId ?? null, callbackData: null };
        }
        return {
            req: { ihs: { handoff: { jti: 'jti-1', telegramId: '777', _id: 'rec' }, user, claims }, body },
            res: mockRes()
        };
    }

    it('free-text (zone-3) context cannot produce a business action (step 4 / T13)', async () => {
        // A free-text IHT has allowedAction null. Even if it reached the
        // gateway (it cannot — verifyIhs blocks it), the gateway falls to the
        // default branch and fails closed.
        const { req, res } = ctx(
            { allowedAction: null, purpose: 'session', __body: { payload: { query: 'x' } } },
            { _id: 'u1', role: 'superuser', branchId: null }
        );
        const next = (e: any) => { throw e; };
        await handleTelegramAction(req as any, res as any, next);
        assert.equal(res.statusCode, 403);
        assert.equal(res.body.error, 'ihs_action_not_allowed');
    });

    it('branch scope: payload branchId must match the user branch (step 4)', async () => {
        const { req, res } = ctx(
            { allowedAction: 'asset.lookup', purpose: 'action', __body: { payload: { query: 'x', branchId: 'branch-B' } } },
            { _id: 'u1', role: 'superuser', branchId: 'branch-A', useCustomPermissions: false }
        );
        const next = (e: any) => { throw e; };
        await handleTelegramAction(req as any, res as any, next);
        assert.equal(res.statusCode, 403);
        assert.equal(res.body.error, 'branch_scope_violation');
    });

    it('asset.lookup is read-only, scoped to the user branch, RBAC-gated', async () => {
        let filterSeen: any = null;
        const found = [{ _id: 'a1', name: 'Projector A', alias: 'proj', serial: 'SN-P1', status: 'Active' }];
        // Chainable stub: Asset.find(filter).limit(n) → Promise<docs>.
        (Asset as any).find = (f: any) => { filterSeen = f; return { limit: (_n?: number) => Promise.resolve(found) }; };
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        (RolePermission as any).findOne = async () => null;
        try {
            const { req, res } = ctx(
                { allowedAction: 'asset.lookup', purpose: 'action', __body: { payload: { query: 'projector' } } },
                { _id: 'u1', role: 'superuser', branchId: 'branch-A', useCustomPermissions: false, customPermissions: [] }
            );
            const next = (e: any) => { throw e; };
            await handleTelegramAction(req as any, res as any, next);
            // Express default 200: the mock only records explicit res.status() calls.
            assert.equal(res.body.success, true);
            assert.equal(res.body.action, 'asset.lookup');
            assert.ok(filterSeen, 'asset query executed');
            // branch scoping is enforced in the query.
            assert.ok(JSON.stringify(filterSeen).includes('branch-A'));
        } finally {
            (RolePermission as any).findOne = origRP;
        }
    });

    it('asset.lookup finds by serial, name, alias and returns audit fields', async () => {
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        const origFind = (Asset as any).find;
        (RolePermission as any).findOne = async () => null;
        const assetDoc = {
            _id: '69a45010c62dc66c69587040',
            name: 'Projector Epson',
            alias: 'PROJ-01',
            serial: 'SN-EPS-99',
            status: 'active',
            location: 'Ballroom A',
            locationDetail: 'Rack 2',
            building: 'Main',
            category: 'AV',
            model: 'EB-L630U',
            branchId: 'branch-A'
        };
        let filterSeen: any = null;
        (Asset as any).find = (f: any) => {
            filterSeen = f;
            return { limit: (_n?: number) => Promise.resolve([assetDoc]) };
        };
        try {
            for (const q of ['SN-EPS-99', 'Projector Epson', 'PROJ-01']) {
                const { req, res } = ctx(
                    { allowedAction: 'asset.lookup', purpose: 'action', __body: { payload: { query: q } } },
                    { _id: 'u1', role: 'technician', branchId: 'branch-A', useCustomPermissions: false, customPermissions: [] }
                );
                await handleTelegramAction(req as any, res as any, (e: any) => { throw e; });
                assert.equal(res.body.success, true);
                assert.equal(res.body.result.length, 1);
                assert.deepEqual(res.body.result[0], {
                    _id: '69a45010c62dc66c69587040',
                    name: 'Projector Epson',
                    alias: 'PROJ-01',
                    serial: 'SN-EPS-99',
                    status: 'active',
                    location: 'Ballroom A',
                    locationDetail: 'Rack 2',
                    building: 'Main',
                    category: 'AV',
                    model: 'EB-L630U'
                });
                assert.ok(filterSeen.$or.some((c: any) => c.serial));
                assert.ok(filterSeen.$or.some((c: any) => c.name));
                assert.ok(filterSeen.$or.some((c: any) => c.alias));
            }
        } finally {
            (RolePermission as any).findOne = origRP;
            (Asset as any).find = origFind;
        }
    });

    it('asset.lookup finds by MongoDB ObjectId within branch scope', async () => {
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        const origFind = (Asset as any).find;
        (RolePermission as any).findOne = async () => null;
        const oid = '69a45010c62dc66c69587040';
        let filterSeen: any = null;
        (Asset as any).find = (f: any) => {
            filterSeen = f;
            return {
                limit: (_n?: number) => Promise.resolve([{
                    _id: oid, name: 'Switch Core', alias: 'SW-1', serial: 'SN-SW1', status: 'active',
                    location: 'Server Room', locationDetail: 'U4', building: 'HQ', category: 'Network', model: 'C9300'
                }])
            };
        };
        try {
            const { req, res } = ctx(
                { allowedAction: 'asset.lookup', purpose: 'action', __body: { payload: { query: oid } } },
                { _id: 'u1', role: 'admin', branchId: 'branch-A', useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(req as any, res as any, (e: any) => { throw e; });
            assert.equal(res.body.success, true);
            assert.equal(res.body.result.length, 1);
            assert.equal(res.body.result[0]._id, oid);
            assert.ok(filterSeen.$or.some((c: any) => c._id && String(c._id) === oid));
            assert.ok(JSON.stringify(filterSeen.$and).includes('branch-A'));
        } finally {
            (RolePermission as any).findOne = origRP;
            (Asset as any).find = origFind;
        }
    });

    it('asset.lookup extracts ObjectId from QR URL (/inventory/asset-details/<id>) without HTTP calls', async () => {
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        const origFind = (Asset as any).find;
        (RolePermission as any).findOne = async () => null;
        const oid = '69a45010c62dc66c69587040';
        let filterSeen: any = null;
        (Asset as any).find = (f: any) => {
            filterSeen = f;
            return {
                limit: (_n?: number) => Promise.resolve([{
                    _id: oid, name: 'UPS 10kVA', alias: 'UPS-A', serial: 'SN-UPS-1', status: 'active',
                    location: 'Basement', locationDetail: 'Panel 1', building: 'North', category: 'Power', model: 'APC-10K'
                }])
            };
        };
        try {
            for (const qrUrl of [
                `https://inventory.example.com/inventory/asset-details/${oid}`,
                `http://localhost/inventory/asset-details/${oid}?tab=audit#top`,
                `/inventory/asset-details/${oid}`
            ]) {
                filterSeen = null;
                const { req, res } = ctx(
                    { allowedAction: 'asset.lookup', purpose: 'action', __body: { payload: { query: qrUrl } } },
                    { _id: 'u1', role: 'technician', branchId: 'branch-A', useCustomPermissions: false, customPermissions: [] }
                );
                await handleTelegramAction(req as any, res as any, (e: any) => { throw e; });
                assert.equal(res.body.success, true);
                assert.equal(res.body.result.length, 1);
                assert.equal(res.body.result[0]._id, oid);
                assert.equal(res.body.result[0].building, 'North');
                assert.equal(String(filterSeen._id), oid);
                assert.ok(JSON.stringify(filterSeen.$and).includes('branch-A'));
            }
        } finally {
            (RolePermission as any).findOne = origRP;
            (Asset as any).find = origFind;
        }
    });

    it('asset.lookup validates invalid ObjectId before querying (no CastError) and handles not-found / cross-branch', async () => {
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        const origFind = (Asset as any).find;
        (RolePermission as any).findOne = async () => null;
        let findCalled = false;
        let filterSeen: any = null;
        (Asset as any).find = (f: any) => {
            findCalled = true;
            filterSeen = f;
            return { limit: (_n?: number) => Promise.resolve([]) };
        };
        try {
            // 1. QR URL with invalid ObjectId -> validated before query, no DB query executed
            const r1 = ctx(
                { allowedAction: 'asset.lookup', purpose: 'action', __body: { payload: { query: 'https://inventory.example.com/inventory/asset-details/not-a-valid-oid' } } },
                { _id: 'u1', role: 'technician', branchId: 'branch-A', useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(r1.req as any, r1.res as any, (e: any) => { throw e; });
            assert.equal(r1.res.body.success, true);
            assert.deepEqual(r1.res.body.result, []);
            assert.equal(findCalled, false, 'invalid ObjectId in QR URL must not trigger Asset.find');

            // 2. Non-ObjectId text / not-found / cross-branch asset -> no _id in $or, branch-A scope enforced, returns []
            const r2 = ctx(
                { allowedAction: 'asset.lookup', purpose: 'action', __body: { payload: { query: '123456789012' } } },
                { _id: 'u1', role: 'technician', branchId: 'branch-A', useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(r2.req as any, r2.res as any, (e: any) => { throw e; });
            assert.equal(r2.res.body.success, true);
            assert.deepEqual(r2.res.body.result, []);
            assert.equal(findCalled, true);
            assert.equal(filterSeen.$or.some((c: any) => '_id' in c), false, '12-char non-24-hex string must not be treated as ObjectId');
            assert.ok(JSON.stringify(filterSeen.$and).includes('branch-A'));
            assert.equal(JSON.stringify(filterSeen.$and).includes('branch-B'), false);
        } finally {
            (RolePermission as any).findOne = origRP;
            (Asset as any).find = origFind;
        }
    });

    it('maintenance.create runs the pre-write ledger + evidence + RBAC', async () => {
        let ledgerPre: any = null;
        let created: any = null;
        (Asset as any).findOne = async () => ({ _id: 'asset-1', serial: 'SN-1' });
        (MaintenanceRecord as any).create = async (doc: any) => { created = doc; return { _id: 'ticket-1', ticketNumber: 'MT-001', ...doc }; };
        (OperationLedger as any).findOne = async () => null;
        (OperationLedger as any).findOneAndUpdate = async () => ({ _id: 'led-1', operationId: 'op', stepId: 'maintenance.create' });
        const ledgerUpdates: any[] = [];
        (OperationLedger as any).updateOne = async (_q: any, u: any) => { ledgerUpdates.push(u); return { modifiedCount: 1 }; };

        const opId = deriveOperationId('jti-1');
        const { req, res } = ctx(
            {
                allowedAction: 'maintenance.create',
                purpose: 'action',
                __body: { payload: { assetSerial: 'SN-1', type: 'Repair', title: 'fan broken' } }
            },
            { _id: 'u1', role: 'superuser', branchId: 'branch-A', useCustomPermissions: false, customPermissions: [] }
        );
        const next = (e: any) => { throw e; };
        await handleTelegramAction(req as any, res as any, next);
        assert.equal(res.statusCode, 201, 'created');
        assert.equal(res.body.success, true);
        assert.equal(res.body.result.ticketNumber, 'MT-001');
        // operationEvidence embedded atomically on the created record.
        assert.ok(created.operationEvidence, 'evidence embedded on the business doc');
        assert.equal(created.operationEvidence[0].jti, 'jti-1');
        assert.equal(created.operationEvidence[0].stepId, 'maintenance.create');
        // ledger completed after the write.
        assert.ok(ledgerUpdates.some(u => u.$set.state === 'completed'), 'ledger completed');
    });

    it('maintenance.create blocks re-entry when the ledger is ambiguous (no auto re-run)', async () => {
        (Asset as any).findOne = async () => ({ _id: 'asset-1', serial: 'SN-1' });
        (OperationLedger as any).findOne = async () => ({ _id: 'led', state: 'ambiguous' });
        const { req, res } = ctx(
            {
                allowedAction: 'maintenance.create',
                purpose: 'action',
                __body: { payload: { assetSerial: 'SN-1', type: 'Repair', title: 'fan broken' } }
            },
            { _id: 'u1', role: 'superuser', branchId: 'branch-A', useCustomPermissions: false }
        );
        const next = (e: any) => { throw e; };
        await handleTelegramAction(req as any, res as any, next);
        assert.equal(res.statusCode, 409);
        assert.equal(res.body.error, 'operation_ambiguous');
    });

    it('RBAC: permission evaluation is backend-owned (role + custom permissions), never a Hermes claim', async () => {
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const orig = (RolePermission as any).findOne;
        (RolePermission as any).findOne = async () => null; // no DB overrides
        try {
            const customDenyCreate: any = {
                _id: 'u2', role: 'admin', useCustomPermissions: true,
                customPermissions: [{ resource: 'maintenance', actions: { view: true, create: false, edit: false, delete: false } }]
            };
            assert.equal(await userHasRbacPermission(customDenyCreate, 'maintenance', 'view'), true);
            assert.equal(await userHasRbacPermission(customDenyCreate, 'maintenance', 'create'), false, 'custom permissions override role defaults (backend decides)');
            const superuser: any = { _id: 'u3', role: 'superuser', useCustomPermissions: false };
            assert.equal(await userHasRbacPermission(superuser, 'maintenance', 'create'), true, 'superuser bypass');
        } finally {
            (RolePermission as any).findOne = orig;
        }
    });
});

describe('Zone-1 extension actions (PHASE_1B_B2_ZONE1_ACTIONS_DESIGN.md batch 1)', () => {
    function mockRes() {
        const res: any = { statusCode: 0, body: null, status(c: number) { res.statusCode = c; return res; }, json(d: any) { res.body = d; return res; } };
        return res;
    }
    function ctx(claims: Record<string, any>, user: Record<string, any>) {
        return {
            req: { ihs: { handoff: { jti: 'jti-z1', telegramId: '777', _id: 'rec' }, user, claims }, body: (claims as any).__body ?? {} },
            res: mockRes()
        };
    }
    function emptyChain() {
        return {
            sort: () => ({ populate: () => Promise.resolve([]), limit: (_n?: number) => Promise.resolve([]) }),
            populate: () => Promise.resolve([]),
            limit: (_n?: number) => Promise.resolve([])
        };
    }
    const empty = () => ({ sort: emptyChain, populate: () => Promise.resolve([]), limit: (_n?: number) => Promise.resolve([]) });

    it('user.profile returns the self profile without business RBAC, leaking no secrets', async () => {
        const { User: UserModel } = await import('../models/user.model.js');
        const origFindById = (UserModel as any).findById;
        const profileDoc: any = {
            _id: 'u1', name: 'Budi', username: 'budi', role: 'technician', status: 'Active',
            branchId: { _id: 'bA', code: 'BND', name: 'BND Hotel' },
            departmentId: { _id: 'd1', name: 'IT' },
            telegramId: '777'
        };
        const profilePromise: any = Promise.resolve(profileDoc);
        profilePromise.select = () => profilePromise;
        profilePromise.populate = (_a?: string, _b?: string) => profilePromise;
        (UserModel as any).findById = () => profilePromise;
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        (RolePermission as any).findOne = async () => null;
        try {
            const { req, res } = ctx(
                { allowedAction: 'user.profile', purpose: 'action', __body: { payload: {}, normalizedPayload: { text: '/profile', mediaFileId: null, callbackData: null } } },
                { _id: 'u1', role: 'technician', branchId: 'bA', useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(req as any, res as any, (e: any) => { throw e; });
            assert.equal(res.body.success, true);
            assert.equal(res.body.result.role, 'technician');
            assert.deepEqual(res.body.result.branch, { code: 'BND', name: 'BND Hotel' });
            assert.ok(Array.isArray(res.body.result.permissions), 'permissions come from the merged role cache (view list, never secrets)');
            const r = res.body.result as any;
            assert.equal(r.password, undefined);
            assert.equal(r.customPermissions, undefined);
            assert.equal(r.telegramPairingTokenHash, undefined);
        } finally {
            (UserModel as any).findById = origFindById;
            (RolePermission as any).findOne = origRP;
        }
    });

    it('branch.list is RBAC-gated and role-scoped (technician sees only their branch)', async () => {
        const { Branch } = await import('../models/branch.model.js');
        const origFind = (Branch as any).find;
        let filterSeen: any = null;
        (Branch as any).find = (f: any) => { filterSeen = f; return { select: (_s?: string) => ({ limit: (_n?: number) => Promise.resolve([{ code: 'BND', name: 'BND Hotel' }]) }) }; };
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        (RolePermission as any).findOne = async () => null;
        try {
            const { req, res } = ctx(
                { allowedAction: 'branch.list', purpose: 'action', __body: { payload: {}, normalizedPayload: { text: '/branch', mediaFileId: null, callbackData: null } } },
                { _id: 'u1', role: 'technician', branchId: 'bA', useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(req as any, res as any, (e: any) => { throw e; });
            assert.equal(res.body.success, true);
            assert.equal(res.body.result.branches.length, 1);
            assert.equal(res.body.result.branches[0].code, 'BND');
            assert.deepEqual(filterSeen, { _id: 'bA' }, 'technician is hard-scoped to their own branch');

            // Superuser: unrestricted listing
            (Branch as any).find = (f: any) => { filterSeen = f; return { select: (_s?: string) => ({ limit: (_n?: number) => Promise.resolve([{ code: 'BND', name: 'BND Hotel' }, { code: 'BCC', name: 'Bali Nusa Dua CC' }]) }) }; };
            const { req: r2, res: res2 } = ctx(
                { allowedAction: 'branch.list', purpose: 'action', __body: { payload: {}, normalizedPayload: { text: '/branch', mediaFileId: null, callbackData: null } } },
                { _id: 'u9', role: 'superuser', branchId: null, useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(r2 as any, res2 as any, (e: any) => { throw e; });
            assert.equal(res2.body.result.count, 2, 'superuser sees all branches');
            assert.deepEqual(filterSeen, {}, 'superuser filter is empty (unrestricted)');
        } finally {
            (Branch as any).find = origFind;
            (RolePermission as any).findOne = origRP;
        }
    });

    it('report.mutation is branch-scoped for non-superusers and caps at 200 rows', async () => {
        const { Supply } = await import('../models/supply.model.js');
        const { SupplyHistory } = await import('../models/supplyHistory.model.js');
        const { Asset } = await import('../models/asset.model.js');
        const { Assignment } = await import('../models/assignment.model.js');
        const { Transfer } = await import('../models/transfer.model.js');
        const { AssetHistory } = await import('../models/assetHistory.model.js');
        const { AuditLog } = await import('../models/auditLog.model.js');
        const origs: Record<string, any> = {};
        origs.SupplyFind = (Supply as any).find;
        origs.SupplyHistoryFind = (SupplyHistory as any).find;
        origs.AssetFind = (Asset as any).find;
        origs.AssignmentFind = (Assignment as any).find;
        origs.TransferFind = (Transfer as any).find;
        origs.AssetHistoryFind = (AssetHistory as any).find;
        origs.AuditLogFind = (AuditLog as any).find;
        let supplyFilter: any = null;
        let assetFilter: any = null;
        (Supply as any).find = (f: any) => { supplyFilter = f; return { select: (_s?: string) => Promise.resolve([]) }; };
        (SupplyHistory as any).find = () => empty();
        (Asset as any).find = (f: any) => { assetFilter = f; return { select: (_s?: string) => Promise.resolve([]) }; };
        (Assignment as any).find = () => empty();
        (Transfer as any).find = () => empty();
        (AssetHistory as any).find = () => empty();
        (AuditLog as any).find = () => empty();
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        (RolePermission as any).findOne = async () => null;
        try {
            const { req, res } = ctx(
                {
                    allowedAction: 'report.mutation', purpose: 'action',
                    __body: {
                        payload: { itemType: 'all', from: '2026-11-16', to: '2026-12-16' },
                        normalizedPayload: { text: '/audit all 2026-11-16 2026-12-16', mediaFileId: null, callbackData: null }
                    }
                },
                { _id: 'u1', role: 'technician', branchId: 'bA', departmentId: null, useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(req as any, res as any, (e: any) => { throw e; });
            assert.equal(res.body.success, true);
            assert.equal(res.body.result.limit, 200);
            assert.equal(supplyFilter.branchId, 'bA', 'technician supply scope is hard-branch-scoped');
            assert.equal(assetFilter.branchId, 'bA', 'technician asset scope is hard-branch-scoped');
            assert.equal(res.body.result.window.from, '2026-11-16');
        } finally {
            (Supply as any).find = origs.SupplyFind;
            (SupplyHistory as any).find = origs.SupplyHistoryFind;
            (Asset as any).find = origs.AssetFind;
            (Assignment as any).find = origs.AssignmentFind;
            (Transfer as any).find = origs.TransferFind;
            (AssetHistory as any).find = origs.AssetHistoryFind;
            (AuditLog as any).find = origs.AuditLogFind;
            (RolePermission as any).findOne = origRP;
        }
    });

    it('report.mutation rejects a payload that deviates from the authorized args (pre-consume, 400 ihs_payload_not_bound)', async () => {
        const { Supply } = await import('../models/supply.model.js');
        const { Asset } = await import('../models/asset.model.js');
        let supplyFindCalled = false;
        (Supply as any).find = () => { supplyFindCalled = true; return { select: (_s?: string) => Promise.resolve([]) }; };
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        (RolePermission as any).findOne = async () => null;
        try {
            // The IHT authorized itemType "asset" (message "/audit asset ...");
            // Hermes substitutes itemType "supply" → deviates → 400, no query runs.
            const { req, res } = ctx(
                {
                    allowedAction: 'report.mutation', purpose: 'action',
                    __body: {
                        payload: { itemType: 'supply', from: '2026-11-16', to: '2026-12-16' },
                        normalizedPayload: { text: '/audit asset 2026-11-16 2026-12-16', mediaFileId: null, callbackData: null }
                    }
                },
                { _id: 'u1', role: 'admin', branchId: 'bA', useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(req as any, res as any, (e: any) => { throw e; });
            assert.equal(res.statusCode, 400);
            assert.equal(res.body.error, 'ihs_payload_not_bound');
            assert.equal(supplyFindCalled, false, 'business query must not run on a deviating payload');
        } finally {
            (RolePermission as any).findOne = origRP;
        }
    });

    it('report.category is RBAC-gated and capped; stock_opname.list mirrors web scoping', async () => {
        const { Asset } = await import('../models/asset.model.js');
        const { StockOpname } = await import('../models/stockOpname.model.js');
        const origAgg = (Asset as any).aggregate;
        const origSoFind = (StockOpname as any).find;
        (Asset as any).aggregate = async (pipeline: any[]) => {
            // branch scoping lands in the first $match
            assert.ok(JSON.stringify(pipeline[0]).includes('a000000000000000000000a1'), 'category summary is branch-scoped');
            return [{ _id: { category: 'IT', name: 'Laptop' }, statuses: [{ status: 'active', count: 3 }], total: 3 }];
        };
        (StockOpname as any).find = (f: any) => {
            assert.equal(String(f.branchId), 'a000000000000000000000a1', 'SO list is hard-branch-scoped for non-superusers');
            assert.equal((f as any).status?.$ne, 'CANCELLED', 'CANCELLED sessions stay hidden, matching the web list');
            const docs: any = Promise.resolve([{
                _id: 'so-1', title: 'SO Q4', type: 'SUPPLY', status: 'ONGOING',
                startDate: new Date('2026-12-01'), endDate: null,
                locationId: { _id: 'l1', name: 'Store A' },
                departmentId: { _id: 'd1', name: 'IT' },
                createdBy: { _id: 'u1', name: 'Budi' }
            }]);
            docs.populate = function () { return docs; };
            return {
                sort: (_s?: any) => ({
                    // .populate() is chained 3x (location/department/createdBy);
                    // the thenable the controller awaits must itself expose .populate().
                    limit: (_n?: number) => docs
                })
            };
        };
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        (RolePermission as any).findOne = async () => null;
        try {
            const { req, res } = ctx(
                {
                    allowedAction: 'report.category', purpose: 'action',
                    __body: { payload: {}, normalizedPayload: { text: '/category', mediaFileId: null, callbackData: null } }
                },
                { _id: 'u1', role: 'technician', branchId: 'a000000000000000000000a1', departmentId: null, useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(req as any, res as any, (e: any) => { throw e; });
            assert.equal(res.body.success, true);
            assert.equal(res.body.result.limit, 100);
            assert.equal(res.body.result.categories.length, 1);

            const { req: r2, res: res2 } = ctx(
                {
                    allowedAction: 'stock_opname.list', purpose: 'action',
                    __body: { payload: {}, normalizedPayload: { text: '/so list', mediaFileId: null, callbackData: null } }
                },
                { _id: 'u1', role: 'technician', branchId: 'a000000000000000000000a1', departmentId: null, useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(r2 as any, res2 as any, (e: any) => { throw e; });
            assert.equal(res2.body.success, true);
            assert.equal(res2.body.result.sessions.length, 1);
            assert.equal(res2.body.result.sessions[0].title, 'SO Q4');
            assert.equal(res2.body.result.sessions[0].createdBy, 'Budi');
        } finally {
            (Asset as any).aggregate = origAgg;
            (StockOpname as any).find = origSoFind;
            (RolePermission as any).findOne = origRP;
        }
    });

    it('a denied RBAC action returns 403 permission_denied with the registry resource:action', async () => {
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        (RolePermission as any).findOne = async () => null; // role defaults: technician HAS stock_opname:view
        try {
            // Deny path: a technician whose custom permissions strip
            // stock_opname:view must be denied at the gateway — and the
            // denial must be side-effect-free (no DB query runs).
            let soFindCalled = false;
            const { StockOpname } = await import('../models/stockOpname.model.js');
            const origSoFind = (StockOpname as any).find;
            (StockOpname as any).find = () => { soFindCalled = true; return { sort: empty().sort() }; };
            const { req, res } = ctx(
                {
                    allowedAction: 'stock_opname.list', purpose: 'action',
                    __body: { payload: {}, normalizedPayload: { text: '/so list', mediaFileId: null, callbackData: null } }
                },
                {
                    _id: 'u1', role: 'technician', branchId: 'bA', useCustomPermissions: true,
                    customPermissions: [{ resource: 'stock_opname', actions: { view: false, create: false, edit: false, 'delete': false } }]
                }
            );
            await handleTelegramAction(req as any, res as any, (e: any) => { throw e; });
            assert.equal(res.statusCode, 403, `expected 403, got ${res.statusCode} ${JSON.stringify(res.body)}`);
            assert.equal(res.body.error, 'permission_denied');
            assert.ok(res.body.reason.includes('stock_opname:view'));
            assert.equal(soFindCalled, false, 'denial is side-effect-free');
        } finally {
            (RolePermission as any).findOne = origRP;
        }
    });

    it('asset.lookup with a text IHT rejects a substituted query (equality rule) and keeps the media exemption', async () => {
        const { Asset } = await import('../models/asset.model.js');
        const origFind = (Asset as any).find;
        (Asset as any).find = () => ({ limit: (_n?: number) => Promise.resolve([]) });
        const { RolePermission } = await import('../models/rolePermission.model.js');
        const origRP = (RolePermission as any).findOne;
        (RolePermission as any).findOne = async () => null;
        try {
            // Text IHT authorized query "projector" — Hermes substitutes "printer" → 400.
            const { req, res } = ctx(
                {
                    allowedAction: 'asset.lookup', purpose: 'action',
                    __body: {
                        payload: { query: 'printer' },
                        normalizedPayload: { text: '/asset lookup projector', mediaFileId: null, callbackData: null }
                    }
                },
                { _id: 'u1', role: 'technician', branchId: 'bA', useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(req as any, res as any, (e: any) => { throw e; });
            assert.equal(res.statusCode, 400, `expected 400, got ${res.statusCode} ${JSON.stringify(res.body)}`);
            assert.equal(res.body.error, 'ihs_payload_not_bound');

            // Media IHT (canonical query null): a decoded value is exempt.
            const { req: r2, res: res2 } = ctx(
                {
                    allowedAction: 'asset.lookup', purpose: 'action',
                    __body: {
                        payload: { query: 'SN-DECODED-1' },
                        normalizedPayload: { text: null, mediaFileId: 'AgADdec', callbackData: null }
                    }
                },
                { _id: 'u1', role: 'technician', branchId: 'bA', useCustomPermissions: false, customPermissions: [] }
            );
            await handleTelegramAction(r2 as any, res2 as any, (e: any) => { throw e; });
            assert.equal(res2.body.success, true, 'media-decoded query passes the exemption');
        } finally {
            (Asset as any).find = origFind;
            (RolePermission as any).findOne = origRP;
        }
    });
});

describe('Session assertion gateway (B2 §8.2)', () => {
    before(() => {
        // Dedicated session-assertion secret (design §3). NO fallback to
        // TELEGRAM_HANDOFF_SECRET — set both to prove they are independent.
        process.env.TELEGRAM_SESSION_SECRET = 'session-secret';
        process.env.TELEGRAM_HANDOFF_SECRET = 'handoff-secret';
    });
    after(() => {
        delete process.env.TELEGRAM_SESSION_SECRET;
        delete process.env.TELEGRAM_HANDOFF_SECRET;
    });

    it('mints a 60 s assertion with a jti distinct from the IHT jti, signed by the dedicated secret', async () => {
        let sessionDoc: any = null;
        const origCreate = (TelegramSession as any).create;
        (TelegramSession as any).create = async (doc: any) => { sessionDoc = doc; return doc; };
        try {
            const req: any = {
                ihs: {
                    handoff: { jti: 'ihs-jti', telegramId: '777', _id: 'rec-1' },
                    user: { _id: 'user-1', telegramId: '777', isActive: true, status: 'Active' },
                    claims: { sub: '777', jti: 'ihs-jti', purpose: 'session' }
                },
                body: {}
            };
            const res: any = { statusCode: 0, body: null, status(c: number) { res.statusCode = c; return res; }, json(d: any) { res.body = d; return res; } };
            const next = (e: any) => { console.error('NEXT CALLED WITH:', e); throw e; };
            await handleSessionAssert(req, res, next);
            assert.equal(res.body.success, true, `expected success, got ${JSON.stringify(res.body)}`);
            assert.ok(res.body.assertion, 'assertion JWT returned');
            assert.ok(res.body.assertionJti, 'assertion jti minted');
            assert.equal(res.body.expiresIn, 60);
            // The assertion jti is tracked in TelegramSession and distinct from the IHT jti.
            assert.equal(sessionDoc.assertionJti, res.body.assertionJti);
            assert.notEqual(sessionDoc.assertionJti, 'ihs-jti', 'distinct from IHT jti (design §9.5)');
            assert.equal(sessionDoc.ihsJti, 'ihs-jti', 'links back to the authorizing IHT');
            assert.equal(sessionDoc.revoked, false, 'freshly-issued assertion is not revoked');

            // The JWT is verifiable with the DEDICATED session secret and
            // carries the verified telegramId claim.
            const decoded = jwt.verify(res.body.assertion, 'session-secret', {
                algorithms: ['HS256'],
                issuer: 'inventory-backend-ingress',
                audience: 'inventory-backend-session'
            }) as any;
            assert.equal(decoded.telegramId, '777', 'verified telegram identity bound to the assertion');
            assert.equal(decoded.exp - decoded.iat, 60, 'TTL is exactly the 60 s cap');
        } finally {
            (TelegramSession as any).create = origCreate;
        }
    });

    it('fails closed when TELEGRAM_SESSION_SECRET is missing (no fallback to the handoff secret)', async () => {
        const savedSession = process.env.TELEGRAM_SESSION_SECRET;
        const savedHandoff = process.env.TELEGRAM_HANDOFF_SECRET;
        delete process.env.TELEGRAM_SESSION_SECRET;
        // The handoff secret IS present — proving there is no fallback path.
        process.env.TELEGRAM_HANDOFF_SECRET = 'handoff-secret';
        try {
            const req: any = { ihs: { handoff: { jti: 'j', telegramId: '7' }, user: { _id: 'u' }, claims: {} }, body: {} };
            const res: any = { statusCode: 0, body: null, status(c: number) { res.statusCode = c; return res; }, json(d: any) { res.body = d; return res; } };
            await handleSessionAssert(req, res, () => {});
            assert.equal(res.statusCode, 500);
            assert.equal(res.body.error, 'assertion_issuance_failed');
            assert.equal(res.body.reason, 'session_secret_missing');
            assert.equal(res.body.assertion, undefined, 'no assertion minted without the dedicated secret');
        } finally {
            process.env.TELEGRAM_SESSION_SECRET = savedSession;
            process.env.TELEGRAM_HANDOFF_SECRET = savedHandoff;
        }
    });
});
