import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    COMMAND_REGISTRY,
    FREE_TEXT_ENTRY,
    argsForUpdate,
    classifyUpdate,
    canonicalJson,
    deriveIntentHash,
    matchTextToEntry,
    matchCallbackDataToEntry,
    registryFingerprint
} from '../config/commandRegistry.js';

describe('Command Registry (B2 §2.5, §9.9)', () => {
    it('classifies a recognized /asset lookup command into zone 1', () => {
        const { entry, args } = classifyUpdate({ kind: 'message', text: '/asset lookup projector room 3' });
        assert.equal(entry.zone, 1);
        assert.equal(entry.action, 'asset.lookup');
        assert.equal(entry.purpose, 'action');
        assert.deepEqual(args, { query: 'projector room 3' });
    });

    it('classifies a recognized /maint create command into zone 1 with type validation', () => {
        const { entry, args } = classifyUpdate({ kind: 'message', text: '/maint create SN-0042 Repair fan broken' });
        assert.equal(entry.action, 'maintenance.create');
        assert.deepEqual(args, { assetSerial: 'SN-0042', type: 'Repair', title: 'fan broken' });

        const badType = classifyUpdate({ kind: 'message', text: '/maint create SN-0042 Bogus fan' });
        assert.equal(badType.entry.zone, 3); // invalid type → free text, not a recognized command
    });

    it('classifies a pairing command into zone 2', () => {
        const token = 'a'.repeat(64);
        const { entry, args } = classifyUpdate({ kind: 'message', text: `/pair ${token}` });
        assert.equal(entry.zone, 2);
        assert.equal(entry.purpose, 'pairing');
        assert.equal(args?.tokenHash, token);

        const short = classifyUpdate({ kind: 'message', text: '/pair abc' });
        assert.equal(short.entry.zone, 3);
    });

    it('classifies unmatched free text into zone 3 (session purpose, no action)', () => {
        const { entry, args } = classifyUpdate({ kind: 'message', text: 'can you check the printer for me?' });
        assert.equal(entry.zone, 3);
        assert.equal(entry.action, null);
        assert.equal(entry.purpose, 'session');
        assert.equal(args, null);
        assert.equal(entry.registryKey, FREE_TEXT_ENTRY.registryKey);
    });

    it('classifies callback_data grammars', () => {
        const asset = matchCallbackDataToEntry(COMMAND_REGISTRY[0], 'asset:lookup:room 3');
        assert.deepEqual(asset, { query: 'room 3' });
        const pair = matchCallbackDataToEntry(COMMAND_REGISTRY.find(e => e.registryKey === 'pairing')!, 'pair:' + 'b'.repeat(64));
        assert.equal(pair?.tokenHash, 'b'.repeat(64));
        assert.equal(matchCallbackDataToEntry(COMMAND_REGISTRY[0], 'asset:lookup:'), null);
    });

    it('is deterministic: same input → same classification and canonical payload', () => {
        const a = classifyUpdate({ kind: 'message', text: '/asset lookup x' });
        const b = classifyUpdate({ kind: 'message', text: '/asset lookup x' });
        const canonA = a.entry.renderCanonical!(a.args!);
        const canonB = b.entry.renderCanonical!(b.args!);
        assert.equal(canonicalJson(canonA), canonicalJson(canonB));
        assert.equal(deriveIntentHash(a.entry.registryKey, canonA), deriveIntentHash(b.entry.registryKey, canonB));
    });

    it('canonicalJson sorts keys (order-independent)', () => {
        assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
        assert.equal(canonicalJson({ a: 2, b: 1 }), '{"a":2,"b":1}');
    });

    it('intentHash is null for free-text (zone 3) and stable otherwise', () => {
        assert.equal(deriveIntentHash(FREE_TEXT_ENTRY.registryKey, null), null);
        const h1 = deriveIntentHash('asset.lookup', { query: 'q' });
        const h2 = deriveIntentHash('asset.lookup', { query: 'q' });
        const h3 = deriveIntentHash('asset.lookup', { query: 'q2' });
        assert.equal(h1, h2);
        assert.notEqual(h1, h3);
        assert.equal(h1!.length, 64);
    });

    it('registryFingerprint is stable across calls', () => {
        assert.equal(registryFingerprint(), registryFingerprint());
    });

    it('a text message that matches no grammar is zone 3 even when it starts with /', () => {
        const { entry } = classifyUpdate({ kind: 'message', text: '/unknowncmd foo' });
        assert.equal(entry.zone, 3);
        assert.equal(entry.action, null);
    });

    it('M1: a photo message without caption authorizes zone-1 asset.lookup (empty args → canonical query null)', () => {
        const { entry, args } = classifyUpdate({ kind: 'message', text: null, mediaFileId: 'AgAD1' });
        assert.equal(entry.registryKey, 'asset.lookup');
        assert.equal(entry.zone, 1);
        assert.deepEqual(args, {});
        const intent = deriveIntentHash(entry.registryKey, entry.renderCanonical!(args!));
        assert.equal(intent, deriveIntentHash('asset.lookup', { query: null }));
    });

    it('M2: a photo message with caption seeds the asset.lookup query from the caption', () => {
        const { entry, args } = classifyUpdate({ kind: 'message', text: 'projector room 3', mediaFileId: 'AgAD2' });
        assert.equal(entry.registryKey, 'asset.lookup');
        assert.deepEqual(args, { query: 'projector room 3' });
    });

    it('M3: text grammar wins over the media grammar (caption is a /asset lookup command)', () => {
        const { entry, args } = classifyUpdate({ kind: 'message', text: '/asset lookup X', mediaFileId: 'AgAD3' });
        assert.equal(entry.registryKey, 'asset.lookup');
        assert.deepEqual(args, { query: 'X' }, 'text grammar parses the caption, not the media path');
    });

    it('M4: media only authorizes asset.lookup — never maintenance.create or pairing', () => {
        for (const key of ['maintenance.create', 'pairing']) {
            const entry = COMMAND_REGISTRY.find(e => e.registryKey === key)!;
            assert.equal(argsForUpdate(entry, { kind: 'message', text: 'foo', mediaFileId: 'AgAD4' }), null);
        }
        const noMedia = classifyUpdate({ kind: 'message', text: 'can you check the printer' });
        assert.equal(noMedia.entry.zone, 3, 'plain text without media stays zone 3');
    });

    it('M5: document (file) updates classify identically to photo (mediaFileId is source-agnostic)', () => {
        const { entry, args } = classifyUpdate({ kind: 'message', text: null, mediaFileId: 'file123' });
        assert.equal(entry.registryKey, 'asset.lookup');
        assert.deepEqual(args, {});
    });

    // ── Zone-1 extension batch (PHASE_1B_B2_ZONE1_ACTIONS_DESIGN.md) ──
    it('classifies /profile, /branch, /category, /so list into zone 1 with empty canonical args', () => {
        for (const [text, key] of [
            ['/profile', 'user.profile'],
            ['/branch', 'branch.list'],
            ['/category', 'report.category'],
            ['/so list', 'stock_opname.list']
        ] as const) {
            const { entry, args } = classifyUpdate({ kind: 'message', text });
            assert.equal(entry.registryKey, key);
            assert.equal(entry.zone, 1);
            assert.equal(entry.purpose, 'action');
            assert.deepEqual(args, {});
            assert.deepEqual(entry.renderCanonical!(args!), {});
        }
        // trailing content is NOT the grammar — falls back to zone 3
        for (const text of ['/profile extra', '/branch all', '/so']) {
            assert.equal(classifyUpdate({ kind: 'message', text }).entry.zone, 3);
        }
    });

    it('classifies /audit defaults into zone 1 with fully-resolved canonical args', () => {
        const today = new Date().toISOString().slice(0, 10);
        const from30 = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - 30)).toISOString().slice(0, 10);
        const { entry, args } = classifyUpdate({ kind: 'message', text: '/audit' });
        assert.equal(entry.registryKey, 'report.mutation');
        assert.equal(entry.zone, 1);
        assert.deepEqual(args, { itemType: 'all', from: from30, to: today });
    });

    it('classifies /audit with explicit type + dates, and rejects from>to / >365d / invalid dates', () => {
        const ok = classifyUpdate({ kind: 'message', text: '/audit asset 2026-01-01 2026-01-31' });
        assert.equal(ok.entry.registryKey, 'report.mutation');
        assert.deepEqual(ok.args, { itemType: 'asset', from: '2026-01-01', to: '2026-01-31' });

        const supply = classifyUpdate({ kind: 'message', text: '/audit supply' });
        assert.deepEqual(supply.args, { itemType: 'supply', from: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - 30)).toISOString().slice(0, 10), to: new Date().toISOString().slice(0, 10) });

        // from > to
        assert.equal(classifyUpdate({ kind: 'message', text: '/audit 2026-05-01 2026-04-01' }).entry.zone, 3);
        // invalid calendar date
        assert.equal(classifyUpdate({ kind: 'message', text: '/audit 2026-02-30 2026-02-30' }).entry.zone, 3);
        // window > 365 days
        assert.equal(classifyUpdate({ kind: 'message', text: '/audit 2020-01-01 2026-12-31' }).entry.zone, 3);
    });

    it('classifies /so create into zone 1 (Batch 2)', () => {
        const { entry, args } = classifyUpdate({ kind: 'message', text: '/so create asset' });
        assert.equal(entry.zone, 1);
        assert.equal(entry.registryKey, 'stock_opname.create');
        assert.deepEqual(args, { scope: 'asset' });
    });
});
