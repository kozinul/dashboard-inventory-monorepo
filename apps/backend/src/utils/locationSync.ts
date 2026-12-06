import mongoose from 'mongoose';
import { Location } from '../models/location.model.js';

export type LocationIdInput = string | mongoose.Types.ObjectId;

export type LocationResolutionCode =
    | 'INVALID_LOCATION_ID'
    | 'LOCATION_NOT_FOUND'
    | 'LOCATION_STATUS_INVALID'
    | 'LOCATION_TYPE_INVALID'
    | 'LOCATION_PARENT_NOT_FOUND'
    | 'LOCATION_HIERARCHY_CYCLE'
    | 'LOCATION_HIERARCHY_TOO_DEEP';

export type LocationResolutionContext = 'existing-reference' | 'new-placement';

export interface ResolveLocationOptions {
    requireRoom?: boolean;
    context?: LocationResolutionContext;
    maxDepth?: number;
}

export interface SyncedLocationFields {
    locationId: mongoose.Types.ObjectId;
    location: string;
    locationDetail: string;
    building: string;
}

export interface ResolvedLocation extends SyncedLocationFields {
    status: string;
    type: string;
    hierarchy: mongoose.Types.ObjectId[];
}

export class LocationResolutionError extends Error {
    readonly code: LocationResolutionCode;
    readonly statusCode: number;
    readonly locationId?: string;

    constructor(code: LocationResolutionCode, message: string, statusCode = 400, locationId?: string) {
        super(message);
        this.name = 'LocationResolutionError';
        this.code = code;
        this.statusCode = statusCode;
        this.locationId = locationId;
    }
}

const DEFAULT_MAX_DEPTH = 32;

function normalizeLocationId(locationId: LocationIdInput): string {
    return locationId.toString();
}

function isStatusAllowed(status: string, context: LocationResolutionContext): boolean {
    if (context === 'existing-reference') return ['Active', 'Inactive', 'Maintenance'].includes(status);
    return status === 'Active';
}

/**
 * Resolve a Location and derive every denormalized location field.
 * This function is read-only; it never changes Location or its references.
 */
export async function resolveLocationSnapshot(
    locationId: LocationIdInput,
    options: ResolveLocationOptions = {}
): Promise<ResolvedLocation> {
    const id = normalizeLocationId(locationId);
    const context = options.context || 'existing-reference';
    const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;

    if (!mongoose.isValidObjectId(id)) {
        throw new LocationResolutionError(
            'INVALID_LOCATION_ID',
            'The locationId must be a valid MongoDB ObjectId',
            400,
            id
        );
    }

    if (!Number.isInteger(maxDepth) || maxDepth < 1) {
        throw new LocationResolutionError(
            'LOCATION_HIERARCHY_TOO_DEEP',
            'The configured location hierarchy depth is invalid',
            500,
            id
        );
    }

    const selected = await Location.findById(id);
    if (!selected) {
        throw new LocationResolutionError(
            'LOCATION_NOT_FOUND',
            `Location '${id}' was not found`,
            404,
            id
        );
    }

    const selectedStatus = selected.status || 'Active';
    if (!isStatusAllowed(selectedStatus, context)) {
        throw new LocationResolutionError(
            'LOCATION_STATUS_INVALID',
            `Location '${selected.name}' has status '${selectedStatus}' and cannot be used for a new placement`,
            400,
            id
        );
    }

    const selectedType = selected.type || '';
    if (options.requireRoom && selectedType.toLowerCase() !== 'room') {
        throw new LocationResolutionError(
            'LOCATION_TYPE_INVALID',
            `Location '${selected.name}' must be a Room`,
            400,
            id
        );
    }

    const visited = new Set<string>();
    const hierarchy: mongoose.Types.ObjectId[] = [selected._id];
    let current = selected;
    let depth = 0;

    while (current.parentId) {
        depth += 1;
        if (depth > maxDepth) {
            throw new LocationResolutionError(
                'LOCATION_HIERARCHY_TOO_DEEP',
                `Location hierarchy exceeds the maximum depth of ${maxDepth}`,
                400,
                id
            );
        }

        const currentId = current._id.toString();
        if (visited.has(currentId)) {
            throw new LocationResolutionError(
                'LOCATION_HIERARCHY_CYCLE',
                `Circular parent hierarchy detected at Location '${currentId}'`,
                400,
                id
            );
        }
        visited.add(currentId);

        const parentId = current.parentId.toString();
        if (parentId === id || visited.has(parentId)) {
            throw new LocationResolutionError(
                'LOCATION_HIERARCHY_CYCLE',
                `Circular parent hierarchy detected for Location '${id}'`,
                400,
                id
            );
        }

        const parent = await Location.findById(parentId);
        if (!parent) {
            throw new LocationResolutionError(
                'LOCATION_PARENT_NOT_FOUND',
                `Parent Location '${parentId}' referenced by '${current.name}' was not found`,
                409,
                id
            );
        }

        hierarchy.push(parent._id);
        current = parent;
    }

    return {
        locationId: selected._id,
        location: selected.name,
        locationDetail: selected.description || '',
        building: current.name,
        status: selectedStatus,
        type: selectedType,
        hierarchy
    };
}

/**
 * Backward-compatible adapter for existing callers.
 * New write paths should use resolveLocationSnapshot() so they can handle
 * structured validation errors and select an explicit resolution context.
 */
export async function resolveLocationFields(
    locationId: LocationIdInput,
    requireRoom = false
): Promise<SyncedLocationFields | null> {
    try {
        const resolved = await resolveLocationSnapshot(locationId, {
            requireRoom,
            context: 'existing-reference'
        });

        return {
            locationId: resolved.locationId,
            location: resolved.location,
            locationDetail: resolved.locationDetail,
            building: resolved.building
        };
    } catch (error) {
        if (error instanceof LocationResolutionError) return null;
        throw error;
    }
}

