import mongoose from 'mongoose';

export const ACTIVE_ASSIGNMENT_STATUSES = ['assigned', 'maintenance'] as const;

export type ActiveAssignmentStatus = typeof ACTIVE_ASSIGNMENT_STATUSES[number];

export const activeAssignmentFilter = (assetId?: mongoose.Types.ObjectId | string) => ({
    ...(assetId ? { assetId } : {}),
    status: { $in: [...ACTIVE_ASSIGNMENT_STATUSES] },
    isDeleted: { $ne: true }
});

export const isActiveAssignmentStatus = (status: string): status is ActiveAssignmentStatus =>
    ACTIVE_ASSIGNMENT_STATUSES.includes(status as ActiveAssignmentStatus);
