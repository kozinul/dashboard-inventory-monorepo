/**
 * Frozen Command Registry (B2 — design §2.5, §9.9).
 *
 * Backend-owned, deterministic mapping: exact message / command / callback_data
 * grammar → registry entry. The backend is the sole authority that selects the
 * business action from a verified Telegram message; Hermes is only the carrier.
 *
 * Zones:
 *  - 1: recognized command (non-null `action` → IHT purpose "action")
 *  - 2: pairing command (IHT purpose "pairing")
 *  - 3: conversational free text (IHT purpose "session"; allowedAction = null,
 *    can only be spent at /telegram/session/assert — never produces a business action)
 *
 * A message matches at most one zone-1/zone-2 entry (exact grammar match,
 * case-sensitive after trim); anything unmatched is zone 3.
 *
 * The registry is frozen: any change to grammar or canonical payload templates
 * invalidates all previously issued IHTs by design (intentHash mismatch).
 */
import crypto from 'crypto';

export type Zone = 1 | 2 | 3;

export interface CommandRegistryEntry {
    /** Stable key identifying the grammar; part of intentHash derivation. */
    registryKey: string;
    zone: Zone;
    /** Business action for zone 1; null for zone 2/3. */
    action: string | null;
    /** IHT purpose: "action" | "pairing" | "session". */
    purpose: 'action' | 'pairing' | 'session';
    /** RBAC mapping for zone 1 actions (resource + permission action). */
    rbac?: {
        resource: string;
        action: 'view' | 'create' | 'edit' | 'delete';
    };
    /**
     * Rendered canonical payload from matched arguments, keys sorted,
     * no whitespace. For zone 2/3 this is null.
     */
    renderCanonical?: (args: Record<string, string>) => Record<string, string | null>;
}

/** Deterministic JSON: keys sorted, no whitespace. */
export function canonicalJson(obj: Record<string, unknown>): string {
    return JSON.stringify(obj, Object.keys(obj).sort());
}

/** Real calendar date check (rejects 2026-02-31 etc.). */
function validCalendarDate(iso: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
    const d = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return false;
    return d.toISOString().slice(0, 10) === iso;
}

/** Whole-day difference (a - b) for ISO YYYY-MM-DD strings. */
function dayDiff(a: string, b: string): number {
    return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
}

/** intentHash = sha256("v1|" + registryKey + "|" + canonicalPayloadJson). */
export function deriveIntentHash(registryKey: string, canonical: Record<string, unknown> | null): string | null {
    if (canonical === null) return null;
    const payload = canonicalJson(canonical);
    return crypto.createHash('sha256').update(`v1|${registryKey}|${payload}`).digest('hex');
}

/**
 * Parse a Telegram text message into registry-recognized arguments.
 * Returns null when the message does not match the entry's grammar.
 */
export function matchTextToEntry(entry: CommandRegistryEntry, text: string | null | undefined): Record<string, string> | null {
    const trimmed = (text ?? '').trim();
    if (!trimmed) return null;

    switch (entry.registryKey) {
        case 'asset.lookup': {
            // Grammar: /asset lookup <query...>
            const m = trimmed.match(/^\/asset lookup\s+(.+)$/);
            if (!m) return null;
            return { query: m[1].trim() };
        }
        case 'maintenance.create': {
            // Grammar: /maint create <assetSerial> <type> <title...>
            const m = trimmed.match(/^\/maint create\s+(\S+)\s+(\S+)\s+(.+)$/);
            if (!m) return null;
            const type = m[2];
            const ALLOWED_TYPES = ['Repair', 'Routine', 'Emergency', 'Firmware', 'Calibration', 'Inspection', 'Maintenance'];
            if (!ALLOWED_TYPES.includes(type)) return null;
            return { assetSerial: m[1], type, title: m[3].trim() };
        }
        case 'user.profile': {
            // Grammar: /profile (exact, no arguments — self-read)
            if (trimmed !== '/profile') return null;
            return {};
        }
        case 'branch.list': {
            // Grammar: /branch (exact, no arguments)
            if (trimmed !== '/branch') return null;
            return {};
        }
        case 'report.category': {
            // Grammar: /category (exact, no arguments)
            if (trimmed !== '/category') return null;
            return {};
        }
        case 'stock_opname.list': {
            // Grammar: /so list (exact)
            if (trimmed !== '/so list') return null;
            return {};
        }
        case 'stock_opname.create': {
            // Grammar: /so create <scope>
            // Valid scopes: asset, supply, all. Bare /so create must NOT match.
            const m = trimmed.match(/^\/so create\s+(asset|supply|all)$/i);
            if (!m) return null;
            return { scope: m[1].toLowerCase() };
        }
        case 'report.mutation': {
            // Grammar: /audit [asset|supply|all] [YYYY-MM-DD] [YYYY-MM-DD]
            const m = trimmed.match(/^\/audit(?:\s+(asset|supply|all))?(?:\s+(\d{4}-\d{2}-\d{2}))?(?:\s+(\d{4}-\d{2}-\d{2}))?$/);
            if (!m) return null;
            const itemType = m[1] ?? 'all';
            // Defaults are resolved HERE so the canonical payload (and the
            // intentHash derived from it) always carries fully-resolved args:
            // to = today (UTC day), from = min(given, to - 30d).
            const today = new Date();
            const todayIso = today.toISOString().slice(0, 10);
            const to = m[3] ?? todayIso;
            const from = m[2] ?? new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 30)).toISOString().slice(0, 10);
            if (!validCalendarDate(from) || !validCalendarDate(to)) return null;
            if (from > to) return null; // ISO date strings compare lexicographically
            if (to > todayIso) return null; // no future window end
            if (dayDiff(to, from) > 365) return null; // bounded window
            return { itemType, from, to };
        }
        case 'pairing': {
            // Grammar: /pair <64-hex-token> OR /start <64-hex-token>
            const m = trimmed.match(/^\/(?:pair|start)\s+([0-9a-fA-F]{64})$/);
            if (!m) return null;
            return { tokenHash: m[1].toLowerCase() };
        }
        default:
            return null;
    }
}

/** Parse callback_data into registry-recognized arguments. */
export function matchCallbackDataToEntry(entry: CommandRegistryEntry, data: string | null | undefined): Record<string, string> | null {
    const d = (data ?? '').trim();
    if (!d) return null;
    switch (entry.registryKey) {
        case 'asset.lookup': {
            const m = d.match(/^asset:lookup:(.+)$/);
            return m ? { query: m[1].trim() } : null;
        }
        case 'pairing': {
            const m = d.match(/^pair:([0-9a-fA-F]{64})$/);
            return m ? { tokenHash: m[1].toLowerCase() } : null;
        }
        default:
            return null;
    }
}

export const COMMAND_REGISTRY: CommandRegistryEntry[] = [
    {
        registryKey: 'asset.lookup',
        zone: 1,
        action: 'asset.lookup',
        purpose: 'action',
        rbac: { resource: 'inventory', action: 'view' },
        renderCanonical: (a) => ({ query: a.query ?? null }),
    },
    {
        registryKey: 'maintenance.create',
        zone: 1,
        action: 'maintenance.create',
        purpose: 'action',
        rbac: { resource: 'maintenance', action: 'create' },
        renderCanonical: (a) => ({ assetSerial: a.assetSerial ?? null, type: a.type ?? null, title: a.title ?? null }),
    },
    // ── Zone-1 extension batch (read-only; design PHASE_1B_B2_ZONE1_ACTIONS_DESIGN.md) ──
    {
        registryKey: 'user.profile',
        zone: 1,
        action: 'user.profile',
        purpose: 'action',
        // No business RBAC entry: self-read is granted to any linked active
        // user (verifyIhs step 6d already resolved the live user).
        renderCanonical: () => ({}),
    },
    {
        registryKey: 'stock_opname.list',
        zone: 1,
        action: 'stock_opname.list',
        purpose: 'action',
        renderCanonical: () => ({}),
        rbac: { resource: 'stock_opname', action: 'view' }
    },
    {
        registryKey: 'stock_opname.create',
        zone: 1,
        action: 'stock_opname.create',
        purpose: 'action',
        renderCanonical: (args: any) => ({ scope: args.scope }),
        rbac: { resource: 'stock_opname', action: 'create' }
    },
    {
        registryKey: 'event.list',
        zone: 1,
        action: 'event.list',
        purpose: 'action',
        renderCanonical: () => ({}),
        rbac: { resource: 'events', action: 'view' }
    },
    {
        registryKey: 'rental.confirm',
        zone: 1,
        action: 'rental.confirm',
        purpose: 'action',
        renderCanonical: (args: any) => ({ eventId: args.eventId }),
        rbac: { resource: 'rental', action: 'edit' }
    },
    {
        registryKey: 'rental.cancel',
        zone: 1,
        action: 'rental.cancel',
        purpose: 'action',
        renderCanonical: (args: any) => ({ eventId: args.eventId }),
        rbac: { resource: 'rental', action: 'edit' }
    },
    {
        registryKey: 'report.mutation',
        zone: 1,
        action: 'report.mutation',
        purpose: 'action',
        rbac: { resource: 'item_mutation_report', action: 'view' },
        renderCanonical: (a) => ({
            itemType: a.itemType ?? 'all',
            from: a.from ?? null,
            to: a.to ?? null
        }),
    },
    {
        registryKey: 'report.category',
        zone: 1,
        action: 'report.category',
        purpose: 'action',
        renderCanonical: () => ({}),
        rbac: { resource: 'reports', action: 'view' }
    },
    {
        registryKey: 'branch.list',
        zone: 1,
        action: 'branch.list',
        purpose: 'action',
        renderCanonical: () => ({}),
        rbac: { resource: 'branches', action: 'view' }
    },
    {
        registryKey: 'stock_opname.list',
        zone: 1,
        action: 'stock_opname.list',
        purpose: 'action',
        renderCanonical: () => ({}),
        rbac: { resource: 'stock_opname', action: 'view' }
    },
    // NOTE: 'stock_opname.create' (/so create <scope>) is deliberately NOT
    // registered yet — it is a write path requiring its own ledger + evidence
    // batch (design §3). Until then "/so create ..." is zone 3 (session).
    {
        registryKey: 'pairing',
        zone: 2,
        action: null,
        purpose: 'pairing',
    },
];

export const FREE_TEXT_ENTRY: CommandRegistryEntry = {
    registryKey: 'conversational_free_text',
    zone: 3,
    action: null,
    purpose: 'session',
};

export interface MatchResult {
    entry: CommandRegistryEntry;
    args: Record<string, string> | null;
}

/**
 * Single args-derivation path shared by ingress classification AND verifyIhs
 * re-derivation — the IHT-bound intent hash is always recomputed through the
 * same function, so the action side proves the presented normalized payload
 * is the exact authorizing interpretation.
 *
 * Media grammar (B2 READ-ONLY barcode/QR milestone): a photo/document
 * message authorizes zone-1 'asset.lookup' — with caption, the caption
 * (already folded into `text` by ingress normalization) seeds the query;
 * without, args are empty (canonical query: null) and the Hermes agent
 * resolves the query by decoding the media (the delivered normalizedPayload
 * carries `mediaFileId`). Text grammar always wins first.
 */
export function argsForUpdate(
    entry: CommandRegistryEntry,
    update: {
        kind: 'message' | 'edited_message' | 'callback_query';
        text?: string | null;
        mediaFileId?: string | null;
        callbackData?: string | null;
    }
): Record<string, string> | null {
    if (update.kind === 'callback_query') {
        return matchCallbackDataToEntry(entry, update.callbackData);
    }
    const textArgs = matchTextToEntry(entry, update.text);
    if (textArgs) return textArgs;
    if (update.mediaFileId && entry.registryKey === 'asset.lookup') {
        const caption = (update.text ?? '').trim();
        return caption ? { query: caption } : {};
    }
    return null;
}

/**
 * Single canonical-args derivation used by BOTH the ingress IHT issuance
 * and the /telegram/action payload re-binding (design
 * PHASE_1B_B2_ZONE1_ACTIONS_DESIGN.md §1): resolve the args through the
 * frozen grammar matchers, then render the canonical payload through the
 * entry's renderCanonical. Returns null when the update does not match the
 * entry's grammar.
 */
export function canonicalArgsFor(
    entry: CommandRegistryEntry,
    update: {
        kind: 'message' | 'edited_message' | 'callback_query';
        text?: string | null;
        mediaFileId?: string | null;
        callbackData?: string | null;
    }
): Record<string, string | null> | null {
    const args = argsForUpdate(entry, update);
    if (!args || !entry.renderCanonical) return null;
    return entry.renderCanonical(args);
}

/**
 * Classify a Telegram update payload into a registry entry + args.
 * `kind` is 'message' | 'edited_message' | 'callback_query'.
 */
export function classifyUpdate(update: {
    kind: 'message' | 'edited_message' | 'callback_query';
    text?: string | null;
    mediaFileId?: string | null;
    callbackData?: string | null;
}): MatchResult {
    for (const entry of COMMAND_REGISTRY) {
        if (entry.zone === 3) continue;
        const args = argsForUpdate(entry, update);
        if (args) return { entry, args };
    }
    return { entry: FREE_TEXT_ENTRY, args: null };
}

/**
 * Registry integrity: the registry is hash-pinned at startup. This is a
 * lightweight integrity check (not cryptographic enforcement) to make
 * accidental registry edits fail closed at boot.
 */
export function registryFingerprint(): string {
    const frozen = JSON.stringify(COMMAND_REGISTRY.map(e => ({
        k: e.registryKey, z: e.zone, a: e.action, p: e.purpose,
        r: e.rbac ? `${e.rbac.resource}:${e.rbac.action}` : null
    })));
    return crypto.createHash('sha256').update(frozen).digest('hex');
}
