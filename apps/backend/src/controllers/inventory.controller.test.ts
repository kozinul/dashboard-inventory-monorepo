import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { Asset } from '../models/asset.model.js';
import { Assignment } from '../models/assignment.model.js';
import { AuditLog } from '../models/auditLog.model.js';
import { Location } from '../models/location.model.js';
import { createAsset, updateAsset } from './inventory.controller.js';

type LocationFixture = {
    _id: mongoose.Types.ObjectId;
    name: string;
    type: string;
    parentId: mongoose.Types.ObjectId | null;
    description: string;
    status: 'Active' | 'Inactive' | 'Maintenance';
    branchId?: mongoose.Types.ObjectId;
    departmentId?: mongoose.Types.ObjectId;
    isWarehouse?: boolean;
};

type TestAsset = Record<string, any> & { _id: mongoose.Types.ObjectId };

const originalLocationFindById = Location.findById;
const originalLocationFind = Location.find;
const originalAssetFindById = Asset.findById;
const originalAssetFindByIdAndUpdate = Asset.findByIdAndUpdate;
const originalAssetSave = Asset.prototype.save;
const originalAssignmentFindOne = Assignment.findOne;
const originalAuditSave = AuditLog.prototype.save;

let locations = new Map<string, LocationFixture>();
let assets = new Map<string, TestAsset>();
let activeAssignment = false;
let auditSaveCalls = 0;

function location(name: string, options: Partial<LocationFixture> = {}): LocationFixture {
    return {
        _id: new mongoose.Types.ObjectId(),
        name,
        type: 'Room',
        parentId: null,
        description: `${name} description`,
        status: 'Active',
        ...options
    };
}

function installMocks(): void {
    (Location.findById as unknown as (id: string) => Promise<LocationFixture | null>) = async (id: string) =>
        locations.get(id.toString()) || null;
    (Location.find as unknown as (filter: Record<string, any>) => Promise<LocationFixture[]>) = async (filter: Record<string, any>) =>
        [...locations.values()].filter((candidate) => {
            if (filter._id && candidate._id.toString() !== filter._id.toString()) return false;
            if (filter.branchId && candidate.branchId?.toString() !== filter.branchId.toString()) return false;
            if (filter.departmentId && candidate.departmentId?.toString() !== filter.departmentId.toString()) return false;
            if (filter.isWarehouse !== undefined && candidate.isWarehouse !== filter.isWarehouse) return false;
            if (filter.status && candidate.status !== filter.status) return false;
            return true;
        });
    (Asset.findById as unknown as (id: string) => Promise<TestAsset | null>) = async (id: string) =>
        assets.get(id.toString()) || null;
    (Asset.findByIdAndUpdate as unknown as (id: string, update: Record<string, any>) => Promise<TestAsset | null>) = async (
        id: string,
        update: Record<string, any>
    ) => {
        const current = assets.get(id.toString());
        if (!current) return null;
        Object.assign(current, update);
        return current;
    };
    (Asset.prototype.save as unknown as () => Promise<TestAsset>) = async function save(this: TestAsset) {
        const document = this;
        if (!document._id) document._id = new mongoose.Types.ObjectId();
        assets.set(document._id.toString(), document);
        return document;
    };
    (Assignment.findOne as unknown as () => Promise<unknown>) = async () => activeAssignment ? { _id: new mongoose.Types.ObjectId() } : null;
    (AuditLog.prototype.save as unknown as () => Promise<unknown>) = async function save() {
        auditSaveCalls += 1;
        return this;
    };
}

const departmentId = new mongoose.Types.ObjectId();

function request(body: Record<string, any>, id?: string): any {
    return {
        body,
        params: id ? { id } : {},
        user: {
            _id: new mongoose.Types.ObjectId(),
            role: 'manager',
            branchId: branchId.toString(),
            departmentId: departmentId.toString(),
            department: 'IT'
        }
    };
}

function response(): any {
    return {
        statusCode: 200,
        body: undefined,
        status(code: number) {
            this.statusCode = code;
            return this;
        },
        json(body: unknown) {
            this.body = body;
            return this;
        }
    };
}

async function invoke(handler: any, req: any) {
    const res = response();
    let error: unknown;
    await handler(req, res, (nextError: unknown) => {
        error = nextError;
    });
    return { res, error };
}

const branchId = new mongoose.Types.ObjectId();

afterEach(() => {
    Location.findById = originalLocationFindById;
    Location.find = originalLocationFind;
    Asset.findById = originalAssetFindById;
    Asset.findByIdAndUpdate = originalAssetFindByIdAndUpdate;
    Asset.prototype.save = originalAssetSave;
    Assignment.findOne = originalAssignmentFindOne;
    AuditLog.prototype.save = originalAuditSave;
    locations = new Map();
    assets = new Map();
    activeAssignment = false;
    auditSaveCalls = 0;
});

describe('Asset controller Location Resolver v2 integration', () => {
    it('creates an asset with resolver-owned snapshots for an Active Location', async () => {
        const building = location('Building', { type: 'Building', branchId, departmentId });
        const room = location('Room', { parentId: building._id, branchId, departmentId, isWarehouse: true });
        locations = new Map([ [building._id.toString(), building], [room._id.toString(), room] ]);
        installMocks();

        const result = await invoke(createAsset, request({
            name: 'Server', model: 'X', category: 'IT', serial: 'S-1', value: 10,
            locationId: room._id, location: 'Forged', locationDetail: 'Forged detail', building: 'Forged building'
        }));

        assert.equal(result.error, undefined);
        assert.equal(result.res.statusCode, 201);
        assert.equal(result.res.body.locationId.toString(), room._id.toString());
        assert.equal(result.res.body.location, 'Room');
        assert.equal(result.res.body.locationDetail, 'Room description');
        assert.equal(result.res.body.building, 'Building');
        assert.equal(auditSaveCalls, 1);
    });

    for (const status of ['Maintenance', 'Inactive'] as const) {
        it(`rejects create with a ${status} Location`, async () => {
            const target = location(`${status} Room`, { status, branchId, departmentId, isWarehouse: true });
            locations = new Map([[target._id.toString(), target]]);
            installMocks();

            const result = await invoke(createAsset, request({
                name: 'Server', model: 'X', category: 'IT', serial: `S-${status}`, value: 10, locationId: target._id
            }));

            assert.equal(result.res.body.code, 'WAREHOUSE_SCOPE_INVALID');
            assert.equal(result.error, undefined);
            assert.equal(assets.size, 0);
        });
    }

    it('uses the configured Department Warehouse when locationId is omitted', async () => {
        const warehouse = location('Department Warehouse', { branchId, departmentId, isWarehouse: true });
        locations = new Map([[warehouse._id.toString(), warehouse]]);
        installMocks();

        const result = await invoke(createAsset, request({
            name: 'Server', model: 'X', category: 'IT', serial: 'S-2', value: 10
        }));

        assert.equal(result.error, undefined);
        assert.equal(result.res.statusCode, 201);
        assert.equal(result.res.body.locationId.toString(), warehouse._id.toString());
        assert.equal(result.res.body.location, 'Department Warehouse');
    });

    it('rejects create when the Department has no valid Warehouse', async () => {
        installMocks();

        const result = await invoke(createAsset, request({
            name: 'Server', model: 'X', category: 'IT', serial: 'S-2b', value: 10
        }));

        assert.equal(result.res.statusCode, 409);
        assert.equal(result.res.body.code, 'WAREHOUSE_NOT_FOUND');
        assert.equal(assets.size, 0);
    });

    it('rejects create when the Location belongs to another Branch', async () => {
        const target = location('Other Branch Room', { branchId: new mongoose.Types.ObjectId(), departmentId, isWarehouse: true });
        locations = new Map([[target._id.toString(), target]]);
        installMocks();

        const result = await invoke(createAsset, request({
            name: 'Server', model: 'X', category: 'IT', serial: 'S-3', value: 10, locationId: target._id
        }));

        assert.equal(result.res.statusCode, 403);
        assert.equal(assets.size, 0);
    });

    it('updates a non-location field without changing the existing Location reference', async () => {
        const target = location('Existing Room', { status: 'Maintenance', branchId });
        const asset = { _id: new mongoose.Types.ObjectId(), name: 'Old', departmentId: new mongoose.Types.ObjectId(), locationId: target._id, location: target.name, locationDetail: target.description, building: target.name, status: 'active' };
        locations = new Map([[target._id.toString(), target]]);
        assets = new Map([[asset._id.toString(), asset]]);
        installMocks();

        const result = await invoke(updateAsset, request({ name: 'New', location: 'Forged' }, asset._id.toString()));

        assert.equal(result.error, undefined);
        assert.equal(result.res.body.name, 'New');
        assert.equal(result.res.body.location, 'Existing Room');
        assert.equal(result.res.body.locationDetail, 'Existing Room description');
    });

    it('updates to a new Active Location and recalculates all snapshots', async () => {
        const oldLocation = location('Old Room', { branchId });
        const newLocation = location('New Room', { branchId });
        const asset = { _id: new mongoose.Types.ObjectId(), name: 'Asset', departmentId: new mongoose.Types.ObjectId(), locationId: oldLocation._id, status: 'active' };
        locations = new Map([[oldLocation._id.toString(), oldLocation], [newLocation._id.toString(), newLocation]]);
        assets = new Map([[asset._id.toString(), asset]]);
        installMocks();

        const result = await invoke(updateAsset, request({ locationId: newLocation._id, location: 'Forged' }, asset._id.toString()));

        assert.equal(result.error, undefined);
        assert.equal(result.res.body.locationId.toString(), newLocation._id.toString());
        assert.equal(result.res.body.location, 'New Room');
        assert.equal(result.res.body.locationDetail, 'New Room description');
    });

    for (const status of ['Maintenance', 'Inactive'] as const) {
        it(`rejects update to a ${status} Location without changing the Asset`, async () => {
            const oldLocation = location('Old Room', { branchId });
            const rejected = location(`${status} Room`, { status, branchId });
            const asset = { _id: new mongoose.Types.ObjectId(), name: 'Asset', departmentId: new mongoose.Types.ObjectId(), locationId: oldLocation._id, location: oldLocation.name, status: 'active' };
            locations = new Map([[oldLocation._id.toString(), oldLocation], [rejected._id.toString(), rejected]]);
            assets = new Map([[asset._id.toString(), asset]]);
            installMocks();

            const result = await invoke(updateAsset, request({ locationId: rejected._id }, asset._id.toString()));

            assert.equal((result.error as any).code, 'LOCATION_STATUS_INVALID');
            assert.equal(assets.get(asset._id.toString())?.locationId.toString(), oldLocation._id.toString());
        });
    }

    it('rejects locationId removal and ignores manual snapshots', async () => {
        const target = location('Room', { branchId });
        const asset = { _id: new mongoose.Types.ObjectId(), name: 'Asset', locationId: target._id, location: target.name, locationDetail: target.description, building: target.name, status: 'active' };
        locations = new Map([[target._id.toString(), target]]);
        assets = new Map([[asset._id.toString(), asset]]);
        installMocks();

        const removal = await invoke(updateAsset, request({ locationId: null }, asset._id.toString()));
        assert.equal(removal.res.statusCode, 400);
        assert.equal(assets.get(asset._id.toString())?.locationId.toString(), target._id.toString());

        const forged = await invoke(updateAsset, request({ location: 'Forged', locationDetail: 'Forged', building: 'Forged' }, asset._id.toString()));
        assert.equal(forged.error, undefined);
        assert.equal(forged.res.body.location, 'Room');
        assert.equal(forged.res.body.locationDetail, 'Room description');
    });

    it('blocks movement with an active Assignment but allows a returned Assignment', async () => {
        const oldLocation = location('Old', { branchId });
        const newLocation = location('New', { branchId });
        const asset = { _id: new mongoose.Types.ObjectId(), name: 'Asset', departmentId: new mongoose.Types.ObjectId(), locationId: oldLocation._id, status: 'active' };
        locations = new Map([[oldLocation._id.toString(), oldLocation], [newLocation._id.toString(), newLocation]]);
        assets = new Map([[asset._id.toString(), asset]]);
        installMocks();

        activeAssignment = true;
        const blocked = await invoke(updateAsset, request({ locationId: newLocation._id }, asset._id.toString()));
        assert.equal(blocked.res.statusCode, 409);
        assert.equal(asset.locationId.toString(), oldLocation._id.toString());

        activeAssignment = false;
        const allowed = await invoke(updateAsset, request({ locationId: newLocation._id }, asset._id.toString()));
        assert.equal(allowed.error, undefined);
        assert.equal(asset.locationId.toString(), newLocation._id.toString());
    });

    it('does not partially update an Asset when resolver fails', async () => {
        const oldLocation = location('Old', { branchId });
        const missingId = new mongoose.Types.ObjectId();
        const asset = { _id: new mongoose.Types.ObjectId(), name: 'Original', locationId: oldLocation._id, status: 'active' };
        locations = new Map([[oldLocation._id.toString(), oldLocation]]);
        assets = new Map([[asset._id.toString(), asset]]);
        installMocks();

        const result = await invoke(updateAsset, request({ name: 'Should not persist', locationId: missingId }, asset._id.toString()));

        assert.equal((result.error as any).code, 'LOCATION_NOT_FOUND');
        assert.equal(asset.name, 'Original');
        assert.equal(asset.locationId.toString(), oldLocation._id.toString());
    });
});
