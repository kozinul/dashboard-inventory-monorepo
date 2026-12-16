import { IdentityHandoff } from '../models/identityHandoff.model.js';

/**
 * R9 AC-3 updateId duplicate reconciliation (design §4.5.1–§4.5.3, §4.5.5).
 *
 * READ-ONLY: no deletion, no rewrite, no deduplication of existing data
 * (design §4.5.1). Historical duplicates are kept as audit history. This
 * module also provides the migration procedure for the permanent unique
 * updateId index (§4.5.3) — that procedure is a separately approved
 * operational step and MUST NOT be invoked as part of normal application
 * startup; it is exposed here so it can be run under explicit approval.
 */

export interface DuplicateInventoryEntry {
    updateId: number;
    count: number;
    /** jti of each record, oldest issuedAt first (ties: lowest _id). */
    records: { jti: string; status: string; issuedAt: Date; _id: string }[];
}

export interface DuplicateInventoryResult {
    scanned: number;
    duplicates: DuplicateInventoryEntry[];
}

export interface AuthoritativeResolution {
    updateId: number;
    candidates: number;
    jti: string;
    _id: string;
    status: string;
}

export interface MigrationPreconditionResult {
    approved: boolean;
    inventory: DuplicateInventoryEntry[];
}

export interface MigrationResult {
    status: 'built' | 'blocked' | 'verified_existing';
    inventory: DuplicateInventoryEntry[];
}

/**
 * §4.5.3 step 1 (precondition) + §4.5.5 step 1 (duplicate inventory) —
 * read-only: counts by updateId with $match count>1. No mutation of any
 * record.
 */
export async function inventoryDuplicateUpdateIds(): Promise<DuplicateInventoryResult> {
    const groups = await IdentityHandoff.aggregate<{ updateId: number; _id: { value: number } }>([
        { $match: { updateId: { $exists: true, $ne: null } } },
        { $group: { _id: '$updateId', updateId: { $first: '$updateId' }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $sort: { updateId: 1 } }
    ]);

    const duplicates: DuplicateInventoryEntry[] = [];
    for (const g of groups) {
        const records = await IdentityHandoff.find({ updateId: g.updateId }).sort({ issuedAt: 1, _id: 1 });
        duplicates.push({
            updateId: g.updateId,
            count: records.length,
            records: records.map((r: typeof records[number]) => ({ jti: r.jti, status: r.status, issuedAt: r.issuedAt, _id: r._id.toString() }))
        });
    }
    return { scanned: groups.length, duplicates };
}

/**
 * §4.5.5 step 2 (authoritative record) — READ-ONLY resolution rule:
 * oldest issuedAt; tie → lowest _id (lexicographic). Losers are never
 * mutated, never deleted; they remain audit history.
 */
export async function resolveAuthoritativeRecord(updateId: number): Promise<AuthoritativeResolution | null> {
    const records = await IdentityHandoff.find({ updateId }).sort({ issuedAt: 1, _id: 1 });
    if (records.length === 0) return null;
    const authoritative = records[0];
    return {
        updateId,
        candidates: records.length,
        jti: authoritative.jti,
        _id: authoritative._id.toString(),
        status: authoritative.status
    };
}

/**
 * §4.5.3 step 1 — migration precondition check. The build may only be
 * attempted when zero duplicates exist. Never deletes or rewrites anything.
 */
export async function checkMigrationPrecondition(): Promise<MigrationPreconditionResult> {
    const { duplicates } = await inventoryDuplicateUpdateIds();
    return { approved: duplicates.length === 0, inventory: duplicates };
}

/**
 * §4.5.3 steps 2–5 — the migration procedure.
 *
 * - precondition: zero duplicates (otherwise {status:'blocked'}, no build,
 *   no auto-dedup — human resolution of the inventory is required first);
 * - background build of the permanent unique index `{ updateId: 1 }`
 *   (the index the model already declares; in production autoIndex is
 *   disabled, so this is the only way it is created);
 * - verify via listIndexes that the index exists AND is unique (a unique
 *   index is NOT verified by the absence of duplicates — §4.5.3 step 4);
 * - idempotent: safe to re-run after a failed build.
 */
export async function runPermanentUpdateIdIndexMigration(): Promise<MigrationResult> {
    const { inventory } = await checkMigrationPrecondition();

    const coll = IdentityHandoff.collection;
    const existing = (await coll.indexes()) as { key: Record<string, unknown>; unique?: boolean }[];
    const uniqueIndex = existing.find(
        i => i.key.updateId === 1 && i.unique === true
    );
    if (uniqueIndex) {
        // §4.5.3 step 4: verified by index inspection, not by duplicate count.
        console.log('updateId permanent-unique migration: index already present, verified', { index: uniqueIndex });
        return { status: 'verified_existing', inventory };
    }

    if (inventory.length > 0) {
        console.error('updateId permanent-unique migration BLOCKED:', inventory.length,
            'historical duplicates exist. No auto-deduplication (design §4.5.3); ' +
            'resolve the inventory by human decision, then re-run.');
        return { status: 'blocked', inventory };
    }

    try {
        // §4.5.3 step 3: background build.
        await coll.createIndex({ updateId: 1 }, { unique: true, background: true });
        const after = (await coll.indexes()) as { key: Record<string, unknown>; unique?: boolean }[];
        const built = after.find(i => i.key.updateId === 1 && i.unique === true);
        if (!built) {
            console.error('updateId permanent-unique migration: build reported success but index not verified');
            return { status: 'blocked', inventory: [] };
        }
        console.log('updateId permanent-unique migration: index built and verified');
        return { status: 'built', inventory };
    } catch (err) {
        // §4.5.3 step 5: failed build → no auto-dedup, no auto-index-drop;
        // the procedure is idempotent and may be re-run after diagnostics.
        console.error('updateId permanent-unique migration: build failed —',
            err instanceof Error ? err.message : String(err),
            'diagnose (possible late E11000 from concurrent inserts; design §4.5.3 step 5), ' +
            'resolve, re-run. No automatic data deletion performed.');
        return { status: 'blocked', inventory: [] };
    }
}

/**
 * §4.5.2 — classify an E11000 duplicate-key error on the updateId index:
 * read the existing record for that updateId (read-only):
 * - a record EXISTS and is in a terminal status (consumed/revoked/expired)
 *   or was issued outside the current window  → 'duplicate_updateid_historical'
 * - a record EXISTS and is 'issued' within the window (concurrent race)
 *   → 'duplicate_updateid_concurrent'
 * - no record found (jti collision or other key) → null (caller keeps its
 *   own reason)
 */
export async function classifyUpdateIdDuplicateError(
    err: unknown,
    updateId?: number
): Promise<'duplicate_updateid_historical' | 'duplicate_updateid_concurrent' | null> {
    const anyErr = err as { code?: number; message?: string };
    if (anyErr?.code !== 11000) return null;
    const msg = anyErr.message ?? '';
    const isUpdateIdKey = msg.includes('updateId_1') || /updateId/.test(msg);
    if (!isUpdateIdKey) return null;

    const records = updateId !== undefined
        ? await IdentityHandoff.find({ updateId })
        : [];
    if (records.length === 0) return null;
    const now = new Date();
    const windowMs = 30_000; // IHT_WINDOW_S (§4.2)
    const concurrent = records.some((r: typeof records[number]) => r.status === 'issued' && now.getTime() - r.issuedAt.getTime() <= windowMs);
    return concurrent ? 'duplicate_updateid_concurrent' : 'duplicate_updateid_historical';
}

/**
 * §9.7 — production verification query (read-only): confirm the permanent
 * unique index is present in a running production system.
 */
export async function verifyPermanentUpdateIdIndex(): Promise<{ present: boolean; unique: boolean }> {
    const indexes = (await IdentityHandoff.collection.indexes()) as { key: Record<string, unknown>; unique?: boolean }[];
    const idx = indexes.find(i => i.key.updateId === 1);
    return { present: Boolean(idx), unique: Boolean(idx?.unique) };
}
