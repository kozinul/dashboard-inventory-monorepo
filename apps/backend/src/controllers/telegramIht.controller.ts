import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { Asset } from '../models/asset.model.js';
import { MaintenanceRecord } from '../models/maintenance.model.js';
import { TelegramSession } from '../models/telegramSession.model.js';
import { User } from '../models/user.model.js';
import { Branch } from '../models/branch.model.js';
import { StockOpname } from '../models/stockOpname.model.js';
import { AuditLog } from '../models/auditLog.model.js';
import { deriveOperationId } from '../models/operationLedger.model.js';
import { getMergedPermissionsFromDb, hasPermission, Permission } from '../config/rolePermissions.config.js';
import { COMMAND_REGISTRY, canonicalArgsFor, CommandRegistryEntry } from '../config/commandRegistry.js';
import { buildMutationReport, buildCategorySummary } from './report.controller.js';
import { createStockOpnameInternal } from './stockOpname.controller.js';
import { preWriteLedger, completeLedger, failLedger, AmbiguousOperationError } from '../services/operationLedger.service.js';
import { deriveOperationRef } from '../services/operationEvidence.service.js';
import { signSessionAssertion, revokeSessionByJti, ResolvedSessionUser } from '../services/telegramSession.service.js';
import type { IhtResolvedContext } from '../middleware/verifyIhs.middleware.js';

/**
 * B2 IHT gateway controllers (design §3.2 post-handoff, §8.1/§8.2, §5).
 *
 * Mounted AFTER verifyHermesHMAC + verifyIhs: req.ihs carries the consumed
 * handoff, the backend-resolved User, and the verified IHT claims. The
 * backend — not Hermes — is the sole authority for user identity, role,
 * permission, and branch scope (design §7.2; authorization step 4).
 */

/**
 * RBAC evaluation mirroring the checkPermission middleware semantics
 * (superuser bypass; role defaults + DB overrides + user custom permissions),
 * evaluated against the backend-resolved user — never against a Hermes claim.
 */
export async function userHasRbacPermission(
    user: InstanceType<typeof User>,
    resource: string,
    action: 'view' | 'create' | 'edit' | 'delete'
): Promise<boolean> {
    if (user.role === 'superuser') return true;
    const custom = user.useCustomPermissions
        ? (user.customPermissions as unknown as Permission[])
        : undefined;
    const perms = await getMergedPermissionsFromDb(user.role, custom);
    return hasPermission(perms, resource, action);
}

/**
 * POST /api/v1/telegram/action — execute a backend-selected business action
 * authorized by a consumed zone-1 IHT (design §8.1).
 *
 * Only recognized commands (registry zone 1) reach this controller; the
 * verifyIhs middleware already enforced purpose/allowedAction/intentHash
 * binding and atomic consumption. Free-text IHTs are structurally unable to
 * reach a business write (design §2.5, T13).
 */
function isValidMongoObjectId(value: string): boolean {
    return /^[0-9a-fA-F]{24}$/.test(value) && mongoose.Types.ObjectId.isValid(value);
}

function extractAssetIdFromQrUrl(rawQuery: string): { matchedQrPattern: boolean; assetId: string | null } {
    const match = rawQuery.match(/(?:^|\/)inventory\/asset-details\/([^/?#]+)(?:[/?#]|$)/);
    if (!match) {
        return { matchedQrPattern: false, assetId: null };
    }
    return { matchedQrPattern: true, assetId: match[1].trim() };
}

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Canonical payload re-binding (design PHASE_1B_B2_ZONE1_ACTIONS_DESIGN.md §1).
 *
 * The IHT's intentHash binds the MESSAGE interpretation (grammar → canonical
 * args). The /telegram/action `payload` is Hermes-supplied, so the gateway
 * re-derives the canonical args through the SAME frozen matcher and forces
 * payload equality on every canonical key. Pre-consume (validation failure
 * must never spend a still-valid IHT — R9 §3.3): this runs after the verifyIhs
 * consumption gate has already passed on a VALID IHT, but on a mismatch the
 * response is 400 and the business action is never attempted.
 *
 * Single documented exemption: media-decoded `asset.lookup` — when the
 * canonical query is null (media grammar), payload.query carries the
 * Hermes-decoded value and is exempt from equality; the read-only lookup
 * below still re-validates it (regex-escaped, branch-scoped).
 */
export function rebindPayloadAgainstCanonical(
    action: string,
    entry: CommandRegistryEntry | undefined,
    handoff: { updateKind: string; jti: string },
    normalizedPayload: any,
    payload: Record<string, unknown>,
    res: Response
): boolean {
    if (!entry) {
        // Action has no registry entry anymore (registry drift) — fail closed
        // without running the business path.
        res.status(400);
        res.json({ success: false, error: 'ihs_payload_not_bound', reason: 'registry entry for this action no longer exists' });
        return false;
    }
    const normUpdate = {
        kind: handoff.updateKind as 'message' | 'edited_message' | 'callback_query',
        text: typeof normalizedPayload?.text === 'string' ? normalizedPayload.text : null,
        mediaFileId: typeof normalizedPayload?.mediaFileId === 'string' ? normalizedPayload.mediaFileId : null,
        callbackData: typeof normalizedPayload?.callbackData === 'string' ? normalizedPayload.callbackData : null
    };
    const canonical = canonicalArgsFor(entry, normUpdate);
    if (!canonical) {
        res.status(400);
        res.json({ success: false, error: 'ihs_payload_not_bound', reason: 'cannot re-derive canonical args from the stored normalized update' });
        return false;
    }
    // asset.lookup keeps its existing required-non-empty-query check in the
    // case body; enforce equality only when the grammar carried a query.
    if (action !== 'asset.lookup') {
        for (const [key, value] of Object.entries(canonical)) {
            if (value === null) continue; // optional arg, not required in payload
            if (payload[key] === undefined) continue;
            if (String(payload[key]) !== value) {
                res.status(400);
                res.json({ success: false, error: 'ihs_payload_not_bound', reason: `payload ${key} deviates from the authorized args` });
                return false;
            }
        }
    } else if (canonical.query !== null) {
        if (payload.query !== undefined && String(payload.query) !== canonical.query) {
            res.status(400);
            res.json({ success: false, error: 'ihs_payload_not_bound', reason: 'payload query deviates from the authorized message' });
            return false;
        }
    }
    return true;
}

/** Fire-and-forget audit trail for a successful IHT action (§2.6). */
function logIhtAudit(registryKey: string, userId: unknown, jti: string): void {
    AuditLog.create({
        action: `iht_${registryKey}`,
        resourceType: 'Telegram',
        userId: userId as any,
        details: { source: 'telegram_iht', ihtJti: jti }
    }).catch(() => { /* audit-write failure never fails the action */ });
}

/** Registry-driven RBAC gate for the new read-only actions (§2). */
async function enforceEntryRbac(
    action: string,
    user: InstanceType<typeof User>,
    res: Response
): Promise<boolean> {
    const entry = COMMAND_REGISTRY.find(e => e.action === action);
    if (!entry || entry.zone !== 1) {
        // No entry (allowedAction null / unknown) or a non-zone-1 entry
        // (zone-2 pairing, zone-3 session): the action itself is not
        // authorized here — never an RBAC question.
        res.status(403);
        res.json({ success: false, error: 'ihs_action_not_allowed', reason: `action ${String(action)} is not a registry zone-1 action` });
        return false;
    }
    const rbac = entry.rbac;
    if (!rbac) {
        res.status(403);
        res.json({ success: false, error: 'permission_denied', reason: 'registry entry has no RBAC metadata (fail-closed)' });
        return false;
    }
    const ok = await userHasRbacPermission(user, rbac.resource, rbac.action);
    if (!ok) {
        res.status(403);
        res.json({ success: false, error: 'permission_denied', reason: `action requires ${rbac.resource}:${rbac.action}` });
        return false;
    }
    return true;
}

export const handleTelegramAction = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const ctx: IhtResolvedContext | undefined = (req as any).ihs;
        if (!ctx) {
            res.status(401);
            res.json({ success: false, error: 'ihs_validation_failed', reason: 'missing_ihs_context' });
            return;
        }
        const { handoff, user, claims } = ctx;
        const action = claims.allowedAction as string;
        const payload = ((req.body as any).payload ?? {}) as Record<string, unknown>;

        // Branch scope: a payload branchId must match the user's branch.
        // Never a free Hermes choice (design step 4).
        if (payload.branchId !== undefined && String(payload.branchId) !== String(user.branchId ?? '')) {
            res.status(403);
            res.json({ success: false, error: 'branch_scope_violation', reason: 'payload branchId does not match user branch' });
            return;
        }

        // ── Registry-driven RBAC + canonical payload re-binding ──
        // New read-only actions are gated through the entry's RBAC metadata
        // (single source of truth = the frozen registry); asset.lookup and
        // maintenance.create keep their inline checks (behavior-identical to
        // their registry entries). Re-binding runs for every action so the
        // Hermes-supplied payload can never widen the message authorization.
        // NOTE: the authoritative re-bind is verifyIhs step 6c.5 (PRE-consume,
        // design PHASE_1B_B2_ZONE1_ACTIONS_DESIGN.md §1); this post-consume
        // repeat is defense-in-depth for any mount that skips the middleware.
        const normalizedPayload = (req.body as any).normalizedPayload;
        const registryEntry = COMMAND_REGISTRY.find(e => e.action === action);
        // user.profile is a self-read: any linked-active user may view their
        // own profile — no business RBAC entry (design §2.1).
        if (action !== 'asset.lookup' && action !== 'maintenance.create' && action !== 'user.profile') {
            if (!(await enforceEntryRbac(action, user, res))) return;
        }
        if (!rebindPayloadAgainstCanonical(action, registryEntry, handoff, normalizedPayload, payload, res)) {
            return;
        }

        switch (action) {
            case 'asset.lookup': {
                const permitted = await userHasRbacPermission(user, 'inventory', 'view');
                if (!permitted) {
                    res.status(403);
                    res.json({ success: false, error: 'permission_denied', reason: "no 'inventory:view' access" });
                    return;
                }
                const query = String(payload.query ?? '').trim();
                if (!query) {
                    res.status(400);
                    res.json({ success: false, error: 'bad_request', reason: 'query required' });
                    return;
                }

                const branchScope = {
                    $or: [{ branchId: user.branchId ?? null }, { branchId: null }]
                };
                const qr = extractAssetIdFromQrUrl(query);

                let assets: any[] = [];
                if (qr.matchedQrPattern) {
                    if (qr.assetId && isValidMongoObjectId(qr.assetId)) {
                        assets = await Asset.find({
                            _id: new mongoose.Types.ObjectId(qr.assetId),
                            $and: [branchScope]
                        }).limit(20);
                    }
                } else {
                    const escaped = escapeRegex(query);
                    const orConditions: Record<string, unknown>[] = [
                        { name: { $regex: escaped, $options: 'i' } },
                        { alias: { $regex: escaped, $options: 'i' } },
                        { serial: { $regex: escaped, $options: 'i' } }
                    ];
                    if (isValidMongoObjectId(query)) {
                        orConditions.push({ _id: new mongoose.Types.ObjectId(query) });
                    }
                    // Read-only lookup scoped to the user's branch (global assets included).
                    assets = await Asset.find({
                        $or: orConditions,
                        $and: [branchScope]
                    }).limit(20);
                }

                res.json({
                    success: true,
                    userId: user._id.toString(),
                    operationId: null,
                    action,
                    result: assets.map(a => ({
                        _id: a._id,
                        name: a.name,
                        alias: a.alias,
                        serial: a.serial,
                        status: a.status,
                        location: a.location ?? null,
                        locationDetail: a.locationDetail ?? null,
                        building: a.building ?? null,
                        category: a.category ?? null,
                        model: a.model ?? null
                    }))
                });
                return;
            }
            case 'maintenance.create': {
                const permitted = await userHasRbacPermission(user, 'maintenance', 'create');
                if (!permitted) {
                    res.status(403);
                    res.json({ success: false, error: 'permission_denied', reason: "no 'maintenance:create' access" });
                    return;
                }
                const assetSerial = String(payload.assetSerial ?? '');
                const type = String(payload.type ?? '');
                const title = String(payload.title ?? '');
                if (!assetSerial || !type || !title) {
                    res.status(400);
                    res.json({ success: false, error: 'bad_request', reason: 'assetSerial, type, title required' });
                    return;
                }
                const asset = await Asset.findOne({
                    serial: assetSerial,
                    $or: [{ branchId: user.branchId ?? null }, { branchId: null }]
                });
                if (!asset) {
                    res.status(404);
                    res.json({ success: false, error: 'asset_not_found', reason: `no asset with serial ${assetSerial} in branch scope` });
                    return;
                }

                const jti = handoff.jti;
                const stepId = 'maintenance.create';
                const operationId = deriveOperationId(jti);

                // §5.2 pre-write ledger (replay guard).
                let pre;
                try {
                    pre = await preWriteLedger({
                        jti,
                        stepId,
                        endpoint: 'action',
                        action,
                        userId: user._id.toString(),
                        businessKeyInput: `${deriveOperationRef(operationId, stepId)}:${user._id}`
                    });
                } catch (err) {
                    if (err instanceof AmbiguousOperationError) {
                        res.status(409);
                        res.json({ success: false, error: 'operation_ambiguous', reason: 'manual review required; no auto re-execution' });
                        return;
                    }
                    throw err;
                }
                if (pre.skipped) {
                    res.json({
                        success: true,
                        userId: user._id.toString(),
                        operationId: pre.operationId,
                        action,
                        result: { skipped: true, storedResult: pre.storedResult }
                    });
                    return;
                }

                // Business write with operationEvidence embedded ATOMICALLY
                // (CREATE pattern, design §5.3 — single-document insert).
                const saved = await MaintenanceRecord.create({
                    asset: asset._id,
                    type,
                    title,
                    requestedBy: user._id,
                    branchId: user.branchId ?? undefined,
                    status: 'Draft',
                    operationEvidence: [{
                        ref: pre.operationRef,
                        jti,
                        stepId,
                        at: new Date()
                    }]
                }).catch(async (dbErr: any) => {
                    // Non-ambiguous write failure: mark the ledger failed;
                    // the user may re-send (fresh IHT, same operationId).
                    await failLedger(pre.operationId, stepId, dbErr?.message ?? 'business write failed');
                    throw new BusinessWriteFailedError(dbErr?.message ?? 'business write failed');
                });

                await completeLedger(pre.operationId, stepId, saved._id.toString());

                res.status(201).json({
                    success: true,
                    userId: user._id.toString(),
                    operationId: pre.operationId,
                    action,
                    result: { ticketNumber: saved.ticketNumber, _id: saved._id }
                });
                return;
            }
            case 'stock_opname.create': {
                const permitted = await userHasRbacPermission(user, 'stock_opname', 'create');
                if (!permitted) {
                    res.status(403);
                    res.json({ success: false, error: 'permission_denied', reason: "no 'stock_opname:create' access" });
                    return;
                }
                const scope = String(payload.scope || 'supply').toUpperCase();
                const typeMap: Record<string, string> = { SUPPLY: 'SUPPLY', ASSET: 'ASSET', ALL: 'BOTH' };
                const soType = typeMap[scope] || 'SUPPLY';
                const title = `SO [${scope}] ${new Date().toISOString().slice(0, 10)} (${user.name} TG)`;

                const jti = handoff.jti;
                const stepId = 'stock_opname.create';
                const operationId = deriveOperationId(jti);

                let pre;
                try {
                    pre = await preWriteLedger({
                        jti,
                        stepId,
                        endpoint: 'action',
                        action,
                        userId: user._id.toString(),
                        businessKeyInput: `${deriveOperationRef(operationId, stepId)}:${user._id}`
                    });
                } catch (err) {
                    if (err instanceof AmbiguousOperationError) {
                        res.status(409);
                        res.json({ success: false, error: 'operation_ambiguous', reason: 'manual review required' });
                        return;
                    }
                    throw err;
                }
                if (pre.skipped) {
                    res.json({
                        success: true,
                        userId: user._id.toString(),
                        operationId: pre.operationId,
                        action,
                        result: { skipped: true, storedResult: pre.storedResult }
                    });
                    return;
                }

                try {
                    const evidence = {
                        ref: pre.operationRef,
                        jti,
                        stepId,
                        at: new Date()
                    };
                    const so = await createStockOpnameInternal(user, {
                        title,
                        type: soType,
                        notes: `Created via Telegram /so create ${scope}`
                    }, [evidence]);

                    await completeLedger(pre.operationId, stepId, so._id.toString());
                    res.status(201).json({
                        success: true,
                        userId: user._id.toString(),
                        operationId: pre.operationId,
                        action,
                        result: { stockOpnameId: so._id, title: so.title, type: so.type, status: so.status }
                    });
                    return;
                } catch (dbErr: any) {
                    await failLedger(pre.operationId, stepId, dbErr?.message ?? 'business write failed');
                    throw new BusinessWriteFailedError(dbErr?.message ?? 'business write failed');
                }
            }
            case 'user.profile': {
                // Self-read; no business RBAC entry (linked-active-user is
                // already resolved by verifyIhs step 6d).
                const profile = await User.findById(user._id)
                    .select('name username role branchId departmentId telegramId status')
                    .populate('branchId', 'code name')
                    .populate('departmentId', 'name');
                if (!profile) {
                    res.json({ success: false, error: 'user_not_found', reason: 'resolved user no longer exists' });
                    return;
                }
                const custom = (profile as any).useCustomPermissions
                    ? (profile as any).customPermissions
                    : undefined;
                const perms = await getMergedPermissionsFromDb(profile.role, custom);
                res.json({
                    success: true,
                    userId: user._id.toString(),
                    operationId: null,
                    action,
                    result: {
                        _id: profile._id,
                        name: profile.name,
                        username: profile.username,
                        role: profile.role,
                        branch: (profile as any).branchId
                            ? { code: (profile as any).branchId.code, name: (profile as any).branchId.name }
                            : null,
                        department: (profile as any).departmentId?.name ?? null,
                        status: profile.status,
                        permissions: perms
                    }
                });
                logIhtAudit('user.profile', user._id, handoff.jti);
                return;
            }
            case 'branch.list': {
                const filter: Record<string, unknown> = {};
                if (user.role !== 'superuser' && user.role !== 'system_admin') {
                    filter._id = user.branchId;
                }
                const branches = await Branch.find(filter).select('code name').limit(50);
                res.json({
                    success: true,
                    userId: user._id.toString(),
                    operationId: null,
                    action,
                    result: {
                        count: branches.length,
                        branches: branches.map(b => ({ code: b.code, name: b.name }))
                    }
                });
                logIhtAudit('branch.list', user._id, handoff.jti);
                return;
            }
            case 'report.mutation': {
                // Canonical args are already payload-bound (re-binding above);
                // map the grammar's lowercase types to the route convention.
                const typeMap: Record<string, string> = { all: 'ALL', asset: 'Asset', supply: 'Supply' };
                const itemType = typeMap[String(payload.itemType ?? 'all')] ?? 'ALL';
                const rows = await buildMutationReport(user, {
                    itemType,
                    startDate: String(payload.from ?? ''),
                    endDate: String(payload.to ?? ''),
                    limit: 200
                });
                res.json({
                    success: true,
                    userId: user._id.toString(),
                    operationId: null,
                    action,
                    result: {
                        window: { from: String(payload.from ?? ''), to: String(payload.to ?? '') },
                        count: rows.length,
                        limit: 200,
                        rows
                    }
                });
                logIhtAudit('report.mutation', user._id, handoff.jti);
                return;
            }
            case 'report.category': {
                const { data, statuses } = await buildCategorySummary(user, { limit: 100 });
                res.json({
                    success: true,
                    userId: user._id.toString(),
                    operationId: null,
                    action,
                    result: {
                        limit: 100,
                        statuses,
                        categories: data
                    }
                });
                logIhtAudit('report.category', user._id, handoff.jti);
                return;
            }
            case 'stock_opname.list': {
                // Mirror the web list scoping (stockOpname.controller
                // getStockOpnames): non-superuser hard branch scope,
                // department scope for non-system_admin; CANCELLED hidden.
                const query: Record<string, unknown> = { status: { $ne: 'CANCELLED' } };
                if (user.role !== 'superuser') {
                    query.branchId = user.branchId;
                    if (user.role !== 'system_admin' && user.departmentId) {
                        query.departmentId = user.departmentId;
                    }
                }
                const sessions = await StockOpname.find(query)
                    .sort({ createdAt: -1 })
                    .limit(20)
                    .populate('locationId', 'name')
                    .populate('departmentId', 'name')
                    .populate('createdBy', 'name');
                res.json({
                    success: true,
                    userId: user._id.toString(),
                    operationId: null,
                    action,
                    result: {
                        limit: 20,
                        sessions: sessions.map(s => ({
                            _id: s._id,
                            title: s.title,
                            type: s.type,
                            status: s.status,
                            startDate: s.startDate,
                            endDate: s.endDate ?? null,
                            location: (s as any).locationId?.name ?? null,
                            department: (s as any).departmentId?.name ?? null,
                            createdBy: (s as any).createdBy?.name ?? null
                        }))
                    }
                });
                logIhtAudit('stock_opname.list', user._id, handoff.jti);
                return;
            }
            case 'event.list': {
                const permitted = await userHasRbacPermission(user, 'events', 'view');
                if (!permitted) {
                    res.status(403);
                    res.json({ success: false, error: 'permission_denied', reason: "no 'events:view' access" });
                    return;
                }
                const Event = (await import('../models/event.model.js')).default;
                const events = await Event.find({
                    $or: [{ branchId: user.branchId ?? null }, { branchId: null }]
                }).limit(20);
                res.json({ success: true, userId: user._id.toString(), action, result: events });
                return;
            }
            case 'rental.confirm':
            case 'rental.cancel': {
                const permitted = await userHasRbacPermission(user, 'rental', 'edit');
                if (!permitted) {
                    res.status(403);
                    res.json({ success: false, error: 'permission_denied', reason: "no 'rental:update' access" });
                    return;
                }
                const eventId = String(payload.eventId ?? '');
                if (!eventId) {
                    res.status(400);
                    res.json({ success: false, error: 'bad_request', reason: 'eventId required' });
                    return;
                }

                const Event = (await import('../models/event.model.js')).default;
                const eventDoc = await Event.findOne({
                    _id: eventId,
                    $or: [{ branchId: user.branchId ?? null }, { branchId: null }]
                });
                if (!eventDoc) {
                    res.status(404);
                    res.json({ success: false, error: 'event_not_found', reason: 'event not found in scope' });
                    return;
                }

                const jti = handoff.jti;
                const stepId = action;
                const operationId = deriveOperationId(jti);
                
                let pre;
                try {
                    pre = await preWriteLedger({
                        jti,
                        stepId,
                        endpoint: 'action',
                        action,
                        userId: user._id.toString(),
                        businessKeyInput: `${deriveOperationRef(operationId, stepId)}:${eventId}`
                    });
                } catch (err) {
                    if (err instanceof AmbiguousOperationError) {
                        res.status(409);
                        res.json({ success: false, error: 'operation_ambiguous', reason: 'manual review required' });
                        return;
                    }
                    throw err;
                }
                if (pre.skipped) {
                    res.json({ success: true, userId: user._id.toString(), operationId: pre.operationId, action, result: { skipped: true } });
                    return;
                }

                const newStatus = action === 'rental.confirm' ? 'confirmed' : 'cancelled';
                const saved = await Event.findByIdAndUpdate(eventId, {
                    $set: { status: newStatus },
                    $push: { operationEvidence: { operationId, jti, stepId, timestamp: new Date() } }
                }, { new: true });

                await completeLedger(jti, stepId, saved?._id.toString());
                
                res.json({ success: true, userId: user._id.toString(), operationId, action, result: { eventId, status: newStatus } });
                return;
            }
            default:
                // Not a registry-authorized action — cannot reach here via
                // verifyIhs (allowedAction binding); fail closed.
                res.status(403);
                res.json({ success: false, error: 'ihs_action_not_allowed', reason: `unknown action ${action}` });
        }
    } catch (error) {
        if (error instanceof BusinessWriteFailedError) {
            res.status(500);
            res.json({ success: false, error: 'business_write_failed', reason: error.message });
            return;
        }
        next(error);
    }
};

class BusinessWriteFailedError extends Error {
    constructor(message: string) {
        super(message);
    }
}

/**
 * POST /api/v1/telegram/session/assert — mint a 60 s session assertion after
 * consuming a purpose "session" IHT (design §8.2, §9.5).
 *
 * Free-text (zone 3) messages produce exactly this: a session assertion.
 * The assertion CANNOT be used at /telegram/action — it is not an IHT, and
 * business actions require a fresh zone-1 IHT with action purpose.
 *
 * Signing uses the DEDICATED TELEGRAM_SESSION_SECRET (design §3 secret-key
 * segregation; no fallback to TELEGRAM_HANDOFF_SECRET or any other secret).
 * The assertion also carries the verified telegramId so the verification
 * consumer can detect a subsequent unlink / rebind.
 */
export const handleSessionAssert = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const ctx: IhtResolvedContext | undefined = (req as any).ihs;
        if (!ctx) {
            res.status(401);
            res.json({ success: false, error: 'ihs_validation_failed', reason: 'missing_ihs_context' });
            return;
        }
        const { handoff, user } = ctx;

        const result = await signSessionAssertion({
            ihsJti: handoff.jti,
            user,
            telegramId: handoff.telegramId
        });

        if (!result.ok) {
            // Missing dedicated secret / registry collision — fail closed.
            res.status(500);
            res.json({ success: false, error: 'assertion_issuance_failed', reason: result.reason });
            return;
        }

        res.json({
            success: true,
            assertion: result.assertion,
            assertionJti: result.assertionJti,
            expiresIn: result.expiresIn
        });
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/v1/telegram/session/revoke — operator-driven revocation of a
 * single session assertion by jti (design §6.2).
 *
 * Mounted AFTER verifyHermesHMAC only: no IHT is consumed here (this is a
 * control-plane operation, not a per-message handoff). Idempotent — an
 * unknown or already-revoked jti is a no-op, reported in the response.
 * Records are marked, never deleted (audit-retention principle).
 */
export const handleSessionRevoke = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const jti = String((req.body as any)?.jti ?? '').trim();
        if (!jti) {
            res.status(400);
            res.json({ success: false, error: 'bad_request', reason: 'jti required' });
            return;
        }
        const reason = String((req.body as any)?.reason ?? 'operator_revoked');
        const modified = await revokeSessionByJti(jti, reason);
        res.json({
            success: true,
            revoked: modified > 0,
            jti
        });
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/v1/telegram/session/context — the minimal CONSUMER of a session
 * assertion (design §4 validation sequence, materialized on a protected
 * route).
 *
 * Mounted AFTER verifyHermesHMAC + verifyTelegramSession: the assertion
 * arrives in the request body (`sessionAssertion`) on the authenticated
 * internal channel. verifyTelegramSession has already verified signature /
 * registry / live user and attached the CURRENT user + permissions + branch
 * scope to req — this handler only reports that verified context. It is
 * read-only: no IHT is consumed, no assertion is registered, nothing is
 * mutated. This is what Hermes anchors a conversational (zone-3) turn to.
 */
export const handleSessionContext = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const user = req.user as ResolvedSessionUser | undefined;
        if (!user) {
            // Unreachable when mounted after verifyTelegramSession (it
            // answers 401 first); fail closed anyway.
            res.status(401);
            res.json({ success: false, error: 'session_validation_failed', reason: 'missing_user_context' });
            return;
        }
        res.json({
            success: true,
            userId: String(user._id),
            role: user.role,
            branchId: (req as any).sessionBranchId ?? null,
            telegramId: user.telegramId ?? null,
            status: user.status,
            permissions: (req as any).sessionPermissions ?? []
        });
    } catch (error) {
        next(error);
    }
};
