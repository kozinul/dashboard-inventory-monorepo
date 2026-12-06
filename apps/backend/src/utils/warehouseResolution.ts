import mongoose from 'mongoose';
import { Location } from '../models/location.model.js';

export type WarehouseResolutionCode =
    | 'WAREHOUSE_NOT_FOUND'
    | 'WAREHOUSE_AMBIGUOUS'
    | 'WAREHOUSE_SCOPE_INVALID';

export class WarehouseResolutionError extends Error {
    readonly code: WarehouseResolutionCode;
    readonly statusCode: number;

    constructor(code: WarehouseResolutionCode, message: string, statusCode = 409) {
        super(message);
        this.name = 'WarehouseResolutionError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

type ResolveWarehouseOptions = {
    branchId?: mongoose.Types.ObjectId | string | null;
    departmentId?: mongoose.Types.ObjectId | string | null;
    requestedLocationId?: mongoose.Types.ObjectId | string | null;
};

function normalized(value: mongoose.Types.ObjectId | string | null | undefined): string | null {
    return value ? value.toString() : null;
}

/**
 * Resolve exactly one active Warehouse within the user's permitted Department and Branch.
 * This function is read-only and does not select cross-scope fallbacks.
 */
export async function resolveDepartmentWarehouse(options: ResolveWarehouseOptions) {
    const branchId = normalized(options.branchId);
    const departmentId = normalized(options.departmentId);
    const requestedLocationId = normalized(options.requestedLocationId);

    if (!branchId || !departmentId) {
        throw new WarehouseResolutionError(
            'WAREHOUSE_SCOPE_INVALID',
            'A Branch and Department are required to resolve the Warehouse',
            403
        );
    }

    if (requestedLocationId && !mongoose.isValidObjectId(requestedLocationId)) {
        throw new WarehouseResolutionError(
            'WAREHOUSE_SCOPE_INVALID',
            'The selected Warehouse is invalid',
            400
        );
    }

    const filter: any = {
        isWarehouse: true,
        status: 'Active',
        branchId,
        departmentId
    };
    if (requestedLocationId) filter._id = requestedLocationId;

    const candidates = await Location.find(filter);
    if (candidates.length === 0) {
        throw new WarehouseResolutionError(
            requestedLocationId ? 'WAREHOUSE_SCOPE_INVALID' : 'WAREHOUSE_NOT_FOUND',
            requestedLocationId
                ? 'Selected Warehouse is outside the permitted Branch or Department'
                : 'No valid Warehouse is configured for the user Department and Branch',
            requestedLocationId ? 403 : 409
        );
    }

    if (candidates.length !== 1) {
        throw new WarehouseResolutionError(
            'WAREHOUSE_AMBIGUOUS',
            'Multiple valid Warehouses exist for the user Department and Branch; selection must be unique',
            409
        );
    }

    return candidates[0];
}
