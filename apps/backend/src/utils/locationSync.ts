import mongoose from 'mongoose';
import { Location } from '../models/location.model.js';

export interface SyncedLocationFields {
    locationId: mongoose.Types.ObjectId;
    location: string;
    locationDetail: string;
    building: string;
}

/** Resolve the selected location and all denormalized location fields. */
export async function resolveLocationFields(locationId: string, requireRoom = false): Promise<SyncedLocationFields | null> {
    const selected = await Location.findById(locationId);
    if (!selected || (requireRoom && selected.type.toLowerCase() !== 'room')) return null;

    let building = selected;
    while (building.parentId) {
        const parent = await Location.findById(building.parentId);
        if (!parent) break;
        building = parent;
    }

    return {
        locationId: selected._id,
        location: selected.name,
        locationDetail: selected.description || '',
        building: building.name
    };
}

