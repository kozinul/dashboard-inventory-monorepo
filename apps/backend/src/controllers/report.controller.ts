import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { SupplyHistory } from '../models/supplyHistory.model.js';
import { Supply } from '../models/supply.model.js';
import { Assignment } from '../models/assignment.model.js';
import { Transfer } from '../models/transfer.model.js';
import { Asset } from '../models/asset.model.js';
import { AssetHistory } from '../models/assetHistory.model.js';
import { AuditLog } from '../models/auditLog.model.js';
import * as XLSX from 'xlsx';

const fmtDate = (d: Date) => {
    const dt = new Date(d);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(dt.getDate())}/${pad(dt.getMonth() + 1)}/${dt.getFullYear()} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
};

const getBranchFilter = (req: Request) => {
    const { branchId } = req.query;
    if (req.user && req.user.role !== 'superuser') {
        return (req.user as any).branchId;
    }
    return branchId && branchId !== 'ALL' ? branchId : null;
};

/**
 * Shared item-mutation report builder (design PHASE_1B_B2_ZONE1_ACTIONS_
 * DESIGN.md §2.3): the SAME scoping/row logic serves the web route and the
 * IHT gateway, so branch/department scoping is never duplicated.
 *
 * `user` is the backend-resolved user document (route `req.user` or the
 * verifyIhs-resolved user). `branchOverride` only applies for superuser
 * (the web branch query param); all other roles are hard-scoped to their
 * own branch — never overridable.
 *
 * `itemType` uses the route's convention: 'Asset' | 'Supply' | 'ALL'
 * (case-sensitive, 'ALL'/'all' omitted = both). `limit` caps the combined
 * row count (undefined = uncapped, preserving the web route behavior).
 */
export interface MutationReportQuery {
    startDate?: unknown;
    endDate?: unknown;
    departmentId?: unknown;
    branchOverride?: unknown;
    itemType?: string | null;
    limit?: number;
}

export const buildMutationReport = async (user: any, q: MutationReportQuery): Promise<any[]> => {
    const { startDate, endDate, departmentId, itemType, limit, branchOverride } = q;
    const branchFilter = user && user.role !== 'superuser'
        ? user.branchId
        : (branchOverride && branchOverride !== 'ALL' ? branchOverride : null);

    const dateMatch: any = {};
    if (startDate && endDate) {
        const end = new Date(endDate as string);
        end.setDate(end.getDate() + 1);
        dateMatch.createdAt = {
            $gte: new Date(startDate as string),
            $lt: end
        };
    }

    // ── 1. Supply History ──
    const supplyQuery: any = {};
    if (user && user.role !== 'superuser') {
        supplyQuery.branchId = user.branchId;
        if (user.role !== 'system_admin' && user.departmentId) {
            supplyQuery.departmentId = user.departmentId;
        }
    } else if (branchFilter) {
        supplyQuery.branchId = branchFilter;
    }
    if (departmentId) supplyQuery.departmentId = departmentId;

    const suppliesScope = await Supply.find(supplyQuery).select('_id');
    const supplyIds = suppliesScope.map(s => s._id);

    const supplyHistory = supplyIds.length > 0
        ? await SupplyHistory.find({ ...dateMatch, supplyId: { $in: supplyIds } })
            .sort({ createdAt: -1 })
            .populate('supplyId', 'name partNumber category')
            .populate('userId', 'name')
            .populate('fromLocation', 'name')
            .populate('toLocation', 'name')
        : [];

    const supplyRows = supplyHistory.map(h => {
        const supply = h.supplyId as any;
        const userRef = h.userId as any;
        const fromLoc = h.fromLocation as any;
        const toLoc = h.toLocation as any;
        return {
            _id: h._id,
            createdAt: h.createdAt,
            itemName: supply?.name || 'Unknown',
            alias: null,
            itemType: 'Supply',
            partNumber: supply?.partNumber || '-',
            action: h.action,
            fromLocation: fromLoc?.name || null,
            toLocation: toLoc?.name || null,
            userName: userRef?.name || 'System',
            userId: h.userId?._id || null,
            notes: h.notes || '',
            referenceType: h.referenceType || null,
            previousStock: h.previousStock,
            quantityChange: h.quantityChange,
            newStock: h.newStock
        };
    });

    // ── 2. Asset Activities (Assignments, Transfers, AuditLog) ──
    const assetFilter: any = {};
    if (user && user.role !== 'superuser') {
        assetFilter.branchId = user.branchId;
        if (user.role !== 'system_admin' && user.departmentId) {
            assetFilter.departmentId = user.departmentId;
        }
    } else if (branchFilter) {
        assetFilter.branchId = branchFilter;
    }
    if (departmentId) assetFilter.departmentId = departmentId;

    const assetsScope = await Asset.find(assetFilter).select('_id name serial alias');
    const assetIds = assetsScope.map(a => a._id);
    const assetRows: any[] = [];
    const seenKeys = new Set<string>();

    if (assetIds.length > 0) {
        const assetIdStrs = assetIds.map(id => id.toString());

        // ── 2a. Assignments ──
        const assignments = await Assignment.find({
            ...dateMatch,
            assetId: { $in: assetIds }
        })
            .sort({ createdAt: -1 })
            .populate('assetId', 'name serial alias')
            .populate('userId', 'name')
            .populate('locationId', 'name');

        for (const a of assignments) {
            const ass = a.assetId as any;
            const key = `assign_${a._id}`;
            seenKeys.add(key);
            const loc = a.locationId as any;
            assetRows.push({
                _id: key,
                createdAt: a.createdAt,
                itemName: ass?.name || 'Unknown Asset',
                alias: ass?.alias || null,
                itemType: 'Asset',
                serial: ass?.serial || '-',
                action: a.status === 'returned' ? 'RETURN' : 'ASSIGN',
                fromLocation: null,
                toLocation: loc?.name || null,
                userName: (a.userId as any)?.name || a.assignedTo || 'System',
                notes: a.notes || (a.status === 'returned'
                    ? `Returned from ${a.assignedTo || (a.userId as any)?.name || 'user'}`
                    : `Assigned to ${a.assignedTo || (a.userId as any)?.name || 'user'}`),
                referenceType: 'Assignment',
                previousStock: null, quantityChange: null, newStock: null
            });
        }

        // ── 2b. Transfers ──
        const transfers = await Transfer.find({
            ...dateMatch,
            assetId: { $in: assetIds }
        })
            .sort({ createdAt: -1 })
            .populate('assetId', 'name serial alias')
            .populate('requestedBy', 'name')
            .populate('fromDepartmentId', 'name')
            .populate('toDepartmentId', 'name')
            .populate('fromBranchId', 'name')
            .populate('toBranchId', 'name');

        for (const t of transfers) {
            const ass = t.assetId as any;
            const key = `transfer_${t._id}`;
            seenKeys.add(key);
            const from = (t.fromDepartmentId as any)?.name || (t.fromBranchId as any)?.name || 'Unknown';
            const to = (t.toDepartmentId as any)?.name || (t.toBranchId as any)?.name || 'Unknown';
            assetRows.push({
                _id: key,
                createdAt: t.createdAt || t.transferDate,
                itemName: ass?.name || 'Unknown Asset',
                alias: ass?.alias || null,
                itemType: 'Asset',
                serial: ass?.serial || '-',
                action: 'TRANSFER',
                fromLocation: from,
                toLocation: to,
                userName: (t.requestedBy as any)?.name || 'System',
                notes: t.notes || `Transfer from ${from} to ${to}`,
                referenceType: 'Transfer',
                previousStock: null, quantityChange: null, newStock: null
            });
        }

        // ── 2c. AssetHistory (unified asset movement log) ──
        const assetHistoryRecords = await AssetHistory.find({
            ...dateMatch,
            assetId: { $in: assetIds }
        })
            .sort({ createdAt: -1 })
            .populate('assetId', 'name serial alias')
            .populate('userId', 'name')
            .populate('fromLocation', 'name')
            .populate('toLocation', 'name');

        for (const ah of assetHistoryRecords) {
            const ass = ah.assetId as any;
            const key = `ahistory_${ah._id}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);

            const fromLoc = ah.fromLocation as any;
            const toLoc = ah.toLocation as any;

            assetRows.push({
                _id: key,
                createdAt: ah.createdAt,
                itemName: ass?.name || 'Unknown Asset',
                alias: ass?.alias || null,
                itemType: 'Asset',
                serial: ass?.serial || '-',
                action: ah.action,
                fromLocation: fromLoc?.name || null,
                toLocation: toLoc?.name || null,
                userName: (ah.userId as any)?.name || 'System',
                notes: ah.notes || '',
                referenceType: ah.referenceType || null,
                previousStock: null, quantityChange: null, newStock: null
            });
        }

        // ── 2d. AuditLog for legacy Asset activities (pre-AssetHistory) ──
        const auditActions = ['create', 'update', 'delete', 'install', 'dismantle', 'assign', 'return', 'submit', 'accept', 'complete', 'cancel', 'reject', 'create_transfer', 'submit_transfer', 'approve_transfer', 'reject_transfer', 'create_rental', 'delete_rental'];
        const auditLogs = await AuditLog.find({
            ...dateMatch,
            resourceType: 'Asset',
            resourceId: { $in: assetIdStrs },
            action: { $in: auditActions }
        })
            .sort({ createdAt: -1 })
            .populate('userId', 'name');

        for (const log of auditLogs) {
            const key = `audit_${log._id}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);

            const asset = assetsScope.find(a => a._id.toString() === log.resourceId);
            const user = log.userId as any;

            let action = 'UPDATE';
            if (log.action === 'create') action = 'CREATE';
            else if (log.action === 'delete') action = 'DELETE';
            else if (log.action === 'install') action = 'INSTALL';
            else if (log.action === 'dismantle') action = 'DISMANTLE';
            else if (log.action === 'assign') action = 'ASSIGN';
            else if (log.action === 'return') action = 'RETURN';
            else if (log.action === 'submit') action = 'STATUS_CHANGE';
            else if (log.action === 'accept') action = 'STATUS_CHANGE';
            else if (log.action === 'complete') action = 'STATUS_CHANGE';
            else if (log.action === 'cancel') action = 'STATUS_CHANGE';
            else if (log.action === 'reject') action = 'STATUS_CHANGE';
            else if (log.action === 'create_transfer') action = 'TRANSFER';
            else if (log.action === 'submit_transfer') action = 'TRANSFER';
            else if (log.action === 'approve_transfer') action = 'TRANSFER';
            else if (log.action === 'reject_transfer') action = 'TRANSFER';
            else if (log.action === 'create_rental') action = 'STATUS_CHANGE';
            else if (log.action === 'delete_rental') action = 'STATUS_CHANGE';

            // Parse location change from details if present
            let fromLocation: string | null = null;
            let toLocation: string | null = null;
            const details = log.details || '';
            const locMatch = details.match(/Location: (.+?) → (.+?)$/);
            if (locMatch) {
                fromLocation = locMatch[1];
                toLocation = locMatch[2];
            }

            assetRows.push({
                _id: key,
                createdAt: log.createdAt,
                itemName: log.resourceName || asset?.name || 'Unknown Asset',
                alias: (asset as any)?.alias || null,
                itemType: 'Asset',
                serial: (asset as any)?.serial || '-',
                action,
                fromLocation,
                toLocation,
                userName: user?.name || 'System',
                notes: details,
                referenceType: null,
                previousStock: null, quantityChange: null, newStock: null
            });
        }
    }

    // ── 3. Combine & Sort ──
    let combined = [...supplyRows, ...assetRows].sort((a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    if (itemType && itemType !== 'ALL') {
        combined = combined.filter(c => c.itemType === itemType);
    }
    if (limit !== undefined) {
        combined = combined.slice(0, limit);
    }
    return combined;
};

export const getSupplyMutationReport = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { startDate, endDate, departmentId, itemType } = req.query;
        const rows = await buildMutationReport(req.user, {
            startDate,
            endDate,
            departmentId,
            itemType: itemType as string | undefined,
            branchOverride: getBranchFilter(req)
        });
        res.json(rows);
    } catch (error) {
        next(error);
    }
};

export const exportSupplyMutationExcel = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { startDate, endDate, departmentId } = req.query;
        const branchFilter = getBranchFilter(req);

        const dateMatch: any = {};
        if (startDate && endDate) {
            const end = new Date(endDate as string);
            end.setDate(end.getDate() + 1);
            dateMatch.createdAt = {
                $gte: new Date(startDate as string),
                $lt: end
            };
        }

        const supplyQuery: any = {};
        if (req.user && req.user.role !== 'superuser') {
            supplyQuery.branchId = (req.user as any).branchId;
            if (req.user.role !== 'system_admin' && req.user.departmentId) {
                supplyQuery.departmentId = req.user.departmentId;
            }
        } else if (branchFilter) {
            supplyQuery.branchId = branchFilter;
        }
        if (departmentId) supplyQuery.departmentId = departmentId;

        const suppliesScope = await Supply.find(supplyQuery).select('_id');
        const supplyIds = suppliesScope.map(s => s._id);
        
        const supplyHistory = supplyIds.length > 0
            ? await SupplyHistory.find({ ...dateMatch, supplyId: { $in: supplyIds } })
                .sort({ createdAt: -1 })
                .populate('supplyId', 'name partNumber category')
                .populate('userId', 'name')
                .populate('fromLocation', 'name')
                .populate('toLocation', 'name')
            : [];

        const rows = supplyHistory.map(h => {
            const supply = h.supplyId as any;
            const user = h.userId as any;
            const fromLoc = h.fromLocation as any;
            const toLoc = h.toLocation as any;
            return {
                Date: fmtDate(h.createdAt),
                'Item Name': supply?.name || 'Unknown',
                'Part Number': supply?.partNumber || '-',
                Type: 'Supply',
                Action: h.action,
                'From Location': fromLoc?.name || '-',
                'To Location': toLoc?.name || '-',
                User: user?.name || 'System',
                'Previous Stock': h.previousStock ?? '-',
                Change: h.quantityChange ?? '-',
                'New Stock': h.newStock ?? '-',
                'Notes': h.notes || '',
                'Source': h.referenceType || '-'
            };
        });

        const wb = XLSX.utils.book_new();
        const ws = XLSX.utils.json_to_sheet(rows);
        XLSX.utils.book_append_sheet(wb, ws, 'Mutation Report');

        const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=Item_Mutation_Report_${Date.now()}.xlsx`);
        res.send(buffer);
    } catch (error) {
        next(error);
    }
};

export const buildCategorySummary = async (user: any, q: { branchOverride?: unknown; limit?: number } = {}) => {
    const branchFilter = user && user.role !== 'superuser'
        ? user.branchId
        : (q.branchOverride && q.branchOverride !== 'ALL' ? q.branchOverride : null);

    const match: any = {};
    if (branchFilter) {
        match.branchId = new mongoose.Types.ObjectId(branchFilter as string);
    }

    const pipeline: any[] = [
        { $match: match },
        {
            $group: {
                _id: { category: '$category', name: '$name', status: '$status' },
                count: { $sum: 1 },
            },
        },
        {
            $group: {
                _id: { category: '$_id.category', name: '$_id.name' },
                statuses: { $push: { status: '$_id.status', count: '$count' } },
                total: { $sum: '$count' },
            },
        },
        { $sort: { '_id.category': 1, '_id.name': 1 } },
    ];

    let results = await Asset.aggregate(pipeline);

    // Collect all unique statuses across all items
    const allStatuses = [...new Set(results.flatMap(r => r.statuses.map((s: any) => s.status)))];

    // Group by category, each containing an array of items (unique asset names)
    const grouped: Record<string, any> = {};
    for (const r of results) {
        const cat = r._id.category || 'Uncategorized';
        if (!grouped[cat]) grouped[cat] = { category: cat, items: [] };
        const item: any = { name: r._id.name, total: r.total };
        for (const status of allStatuses) {
            const found = r.statuses.find((s: any) => s.status === status);
            item[status] = found ? found.count : 0;
        }
        grouped[cat].items.push(item);
    }

    let summary = Object.values(grouped);
    if (q.limit !== undefined) {
        summary = summary.slice(0, q.limit);
    }
    return { data: summary, statuses: allStatuses };
};

export const getCategorySummary = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { data, statuses } = await buildCategorySummary(req.user, {
            branchOverride: getBranchFilter(req)
        });
        res.json({ data, statuses });
    } catch (error) {
        next(error);
    }
};