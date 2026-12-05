import Rental from '../models/rental.model.js';
import { Asset } from '../models/asset.model.js';
import { AssetHistory } from '../models/assetHistory.model.js';
import { recordAuditLog } from '../utils/logger.js';
import { resolveLocationFields } from '../utils/locationSync.js';
import { Request, Response, NextFunction } from 'express';

export const createRental = async (req: Request, res: Response, next: NextFunction) => {
    try {
        // RBAC: Check if user can rent this asset (department check)
        // superuser & system_admin bypass department check
        if (req.user && req.user.role !== 'superuser' && req.user.role !== 'system_admin') {
            const asset = await Asset.findById(req.body.assetId);
            const deptIds: string[] = [];
            if (req.user.departmentId) deptIds.push(req.user.departmentId.toString());
            if ((req.user as any).managedDepartments && (req.user as any).managedDepartments.length > 0) {
                deptIds.push(...(req.user as any).managedDepartments.map((id: any) => id.toString()));
            }
            if (!asset || !deptIds.includes(asset.departmentId?.toString() || '')) {
                return res.status(403).json({ message: 'You can only rent assets from your department' });
            }
        }

        const locationFields = req.body.locationId
            ? await resolveLocationFields(req.body.locationId)
            : null;
        if (req.body.locationId && !locationFields) {
            return res.status(400).json({ message: 'Selected location not found' });
        }

        const rental = new Rental({
            ...req.body,
            ...(locationFields || {}),
            // Set branchId based on user role
            branchId: req.user.role === 'superuser'
                ? (req.body.branchId || (req.user as any).branchId)
                : (req.user as any).branchId
        });
        await rental.save();

        // Update Asset Status and synchronize all location fields.
        const rentedAsset = await Asset.findById(req.body.assetId);
        if (rentedAsset) {
            rentedAsset.status = 'rented';
            if (locationFields) Object.assign(rentedAsset, locationFields);
            await rentedAsset.save();
        }

        await AssetHistory.create({
            assetId: req.body.assetId,
            action: 'STATUS_CHANGE',
            userId: req.user?._id,
            fromStatus: 'active',
            toStatus: 'rented',
            notes: `Asset rented for event: ${req.body.eventId || 'Direct rental'}`,
            referenceType: 'Rental',
            referenceId: rental._id
        });

        // Record Audit Log
        await recordAuditLog({
            userId: req.user._id.toString(),
            action: 'create_rental',
            resourceType: 'Rental',
            resourceId: rental._id.toString(),
            resourceName: (rentedAsset as any)?.name || 'Asset',
            details: `Asset ${rentedAsset?.name || req.body.assetId} rented to ${(rental as any).customerName || 'customer'}`,
            branchId: rental.branchId.toString(),
            departmentId: (rentedAsset as any)?.departmentId?.toString()
        });

        // Populate references for the response
        await rental.populate(['assetId', 'userId', 'eventId']);
        res.status(201).json(rental);
    } catch (error) {
        next(error);
    }
};

export const getRentals = async (req: Request, res: Response, next: NextFunction) => {
    try {
        let rentals = await Rental.find()
            .populate('assetId')
            .populate('userId')
            .populate('eventId')
            .sort({ rentalDate: -1 });

        // Filter by branch
        if (req.user && req.user.role !== 'superuser') {
            rentals = rentals.filter((r: any) => r.branchId?.toString() === (req.user as any).branchId?.toString());
        } else if (req.query.branchId && req.query.branchId !== 'ALL') {
            rentals = rentals.filter((r: any) => r.branchId?.toString() === req.query.branchId);
        }

        // RBAC: Filter by department (system_admin sees all departments)
        if (req.user && req.user.role !== 'superuser' && req.user.role !== 'system_admin') {
            const deptIds: string[] = [];
            if (req.user.departmentId) deptIds.push(req.user.departmentId.toString());
            if ((req.user as any).managedDepartments && (req.user as any).managedDepartments.length > 0) {
                deptIds.push(...(req.user as any).managedDepartments.map((id: any) => id.toString()));
            }
            if (deptIds.length > 0) {
                rentals = rentals.filter((rental: any) => {
                    const asset = rental.assetId as any;
                    return deptIds.includes(asset?.departmentId?.toString() || '');
                });
            } else {
                return res.json([]);
            }
        }

        res.status(200).json(rentals);
    } catch (error) {
        next(error);
    }
};

export const getRentalById = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = req.params;
        const rental = await Rental.findById(id)
            .populate('assetId')
            .populate('userId')
            .populate('eventId');

        if (!rental) {
            return res.status(404).json({ message: 'Rental not found' });
        }

        // RBAC: Check if user can access this rental
        if (req.user && req.user.role !== 'superuser' && req.user.role !== 'system_admin') {
            const asset = rental.assetId as any;
            const deptIds: string[] = [];
            if (req.user.departmentId) deptIds.push(req.user.departmentId.toString());
            if ((req.user as any).managedDepartments && (req.user as any).managedDepartments.length > 0) {
                deptIds.push(...(req.user as any).managedDepartments.map((id: any) => id.toString()));
            }
            if (!deptIds.includes(asset?.departmentId?.toString() || '')) {
                return res.status(403).json({ message: 'Access denied' });
            }
        }

        res.status(200).json(rental);
    } catch (error) {
        next(error);
    }
};

export const updateRental = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = req.params;
        const existingRental = await Rental.findById(id);
        if (!existingRental) {
            return res.status(404).json({ message: 'Rental not found' });
        }

        const updateData = { ...req.body };
        if (updateData.locationId !== undefined) {
            if (!updateData.locationId) {
                return res.status(400).json({ message: 'A location is required when provided' });
            }
            const locationFields = await resolveLocationFields(updateData.locationId);
            if (!locationFields) {
                return res.status(400).json({ message: 'Selected location not found' });
            }
            Object.assign(updateData, locationFields);
            await Asset.findByIdAndUpdate(existingRental.assetId, locationFields);
        }
        const rental = await Rental.findByIdAndUpdate(id, updateData, { new: true })
            .populate('assetId')
            .populate('userId')
            .populate('eventId');

        if (!rental) {
            return res.status(404).json({ message: 'Rental not found' });
        }
        res.status(200).json(rental);
    } catch (error) {
        next(error);
    }
};

export const deleteRental = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = req.params;
        const rental = await Rental.findById(id);
        if (!rental) {
            return res.status(404).json({ message: 'Rental not found' });
        }

        // Reset Asset Status
        const rentedAsset = await Asset.findById(rental.assetId);
        if (rentedAsset) {
            rentedAsset.status = 'active';
            await rentedAsset.save();
        }

        await AssetHistory.create({
            assetId: rental.assetId,
            action: 'STATUS_CHANGE',
            userId: req.user?._id,
            fromStatus: 'rented',
            toStatus: 'active',
            notes: `Rental deleted`,
            referenceType: 'Rental',
            referenceId: rental._id
        });

        // Record Audit Log
        await recordAuditLog({
            userId: req.user._id.toString(),
            action: 'delete_rental',
            resourceType: 'Rental',
            resourceId: rental._id.toString(),
            details: `Rental record deleted. Asset ${rentedAsset?.name || rental.assetId} status reset to active.`,
            branchId: rental.branchId.toString(),
            departmentId: (rentedAsset as any)?.departmentId?.toString()
        });

        await Rental.findByIdAndDelete(id);
        res.status(200).json({ message: 'Rental deleted successfully' });
    } catch (error) {
        next(error);
    }
};
