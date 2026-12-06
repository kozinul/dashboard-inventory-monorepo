import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { Location } from '../models/location.model.js';
import {
    WarehouseResolutionError,
    resolveDepartmentWarehouse
} from './warehouseResolution.js';

type LocationRecord = {
    _id: mongoose.Types.ObjectId;
    name: string;
    status: 'Active' | 'Inactive' | 'Maintenance';
    isWarehouse: boolean;
    branchId: mongoose.Types.ObjectId;
    departmentId: mongoose.Types.ObjectId;
};

const originalFind = Location.find;
const branchId = new mongoose.Types.ObjectId();
const departmentId = new mongoose.Types.ObjectId();
const warehouse = (overrides: Partial<LocationRecord> = {}): LocationRecord => ({
    _id: new mongoose.Types.ObjectId(),
    name: 'IT Warehouse',
    status: 'Active',
    isWarehouse: true,
    branchId,
    departmentId,
    ...overrides
});

afterEach(() => {
    Location.find = originalFind;
});

describe('resolveDepartmentWarehouse', () => {
    it('resolves the unique active Warehouse for Department and Branch', async () => {
        const target = warehouse();
        Location.find = (async () => [target]) as unknown as typeof Location.find;

        const result = await resolveDepartmentWarehouse({ branchId, departmentId });

        assert.equal(result._id.toString(), target._id.toString());
    });

    it('rejects when no valid Warehouse exists', async () => {
        Location.find = (async () => []) as unknown as typeof Location.find;

        await assert.rejects(
            resolveDepartmentWarehouse({ branchId, departmentId }),
            (error: unknown) => (error as WarehouseResolutionError).code === 'WAREHOUSE_NOT_FOUND'
        );
    });

    it('rejects when Warehouse selection is ambiguous', async () => {
        Location.find = (async () => [warehouse(), warehouse({ name: 'Second Warehouse' })]) as unknown as typeof Location.find;

        await assert.rejects(
            resolveDepartmentWarehouse({ branchId, departmentId }),
            (error: unknown) => (error as WarehouseResolutionError).code === 'WAREHOUSE_AMBIGUOUS'
        );
    });

    it('rejects a requested Warehouse outside the permitted Department and Branch', async () => {
        const requested = warehouse({ branchId: new mongoose.Types.ObjectId() });
        Location.find = (async (filter: any) => {
            assert.equal(filter.branchId, branchId.toString());
            assert.equal(filter.departmentId, departmentId.toString());
            return [];
        }) as unknown as typeof Location.find;

        await assert.rejects(
            resolveDepartmentWarehouse({ branchId, departmentId, requestedLocationId: requested._id }),
            (error: unknown) => (error as WarehouseResolutionError).code === 'WAREHOUSE_SCOPE_INVALID'
        );
    });
});
