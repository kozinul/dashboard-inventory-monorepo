import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import crypto from 'crypto';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { TelegramUpdateLog } from '../models/telegramUpdateLog.model.js';
import { normalizeTelegramUpdate, issueIHTForUpdate } from './iht.service.js';
import { reconcileOrphanLogs, reconcileStrandedHandoffs, sweepExpiredHandoffs, FetchImpl as _F } from './issueReconciler.service.js';
import { COMMAND_REGISTRY } from '../config/commandRegistry.js';

/**
 * AC-2 integration tests (design §16, §4.7, §9.3, §10 I8/I11, D6, C7–C11).
 *
 * Runs against an ISOLATED real MongoDB instance pointed at by
 * MONGO_INTEGRATION_URI (standalone, test-only db). When the variable is
 * unset every test skips — the default unit-test suite stays DB-less.
 *
 * Indexes are the REAL ones declared on the models (autoIndex on for the
 * test connection): jti-unique, updateId partial-unique (filter status
 * 'issued'), status+expiresAt, and the log's updateId-unique.
 */
const URI = process.env.MONGO_INTEGRATION_URI;

const assetEntry = COMMAND_REGISTRY.find(e => e.registryKey === 'asset.lookup')!;
const normalizedMsg = normalizeTelegramUpdate({
    kind: 'message',
    text: '/asset lookup projector',
    messageId: 42,
    chatId: '87654321'
});

type FetchReq = { url: string; body: string; headers: Record<string, string> };
type FetchRecorder = {
    requests: FetchReq[];
    impl: _F;
};

function makeFetch(status = 200): FetchRecorder {
    const rec: FetchRecorder = { requests: [], impl: async (url, init) => {
        rec.requests.push({ url, body: init.body, headers: init.headers });
        return { ok: status === 200, status, text: async () => (status === 200 ? '{"accepted":true}' : 'boom') };
    } };
    return rec;
}

function issueInput(updateId: number) {
    return {
        updateId,
        telegramId: '12345678',
        chatId: '87654321',
        messageId: 42,
        normalized: normalizedMsg,
        entry: assetEntry,
        args: { query: 'projector' }
    };
}

/** Direct DB insert (bypasses the application guard) — used to document
 *  index-level behavior for the CRITICAL finding. */
async function directInsert(updateId: number, status: string, jti: string) {
    await IdentityHandoff.create({
        jti,
        updateId,
        telegramId: '12345678',
        messageHash: 'hash-' + jti,
        updateKind: 'message',
        purpose: 'action',
        status,
        deliveryId: crypto.randomUUID(),
        deliveryAttempts: 0,
        deliveryState: 'pending',
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 30_000)
    });
}

describe('AC-2 IHT issuance — real MongoDB (isolated)', () => {
    before(async () => {
        if (!URI) { return; } // suite-level context has no skip(); tests skip individually
        process.env.TELEGRAM_HANDOFF_SECRET = 'b2-test-secret';
        process.env.HERMES_HMAC_SECRET = 'b2-test-hermes';
        await mongoose.connect(URI, { autoIndex: true });
        await Promise.all([
            IdentityHandoff.init(),
            TelegramUpdateLog.init()
        ]);
    });
    after(async () => {
        if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    });
    beforeEach(async () => {
        if (!URI) { return; }
        await IdentityHandoff.deleteMany({});
        await TelegramUpdateLog.deleteMany({});
    });

    it('index shape on a live server: PERMANENT unique updateId_1 (AC-3/AC-4, R9 §4.5.2, C17) + jti_1', async t => {
        if (!URI) { t.skip(); return; }
        // Use the model's own mongodb collection (correct pluralized ns) so the
        // assertion works on a pristine db where the ns was just created by init().
        const specs = await IdentityHandoff.collection.indexes();
        const byName = new Map(specs.map((s: any) => [s.name, s]));
        const permanent = byName.get('updateId_1');
        assert.ok(permanent, 'permanent unique updateId_1 index exists');
        assert.equal(permanent.key.updateId, 1);
        assert.equal(permanent.unique, true, 'updateId_1 IS unique: one IHT record per updateId for the DB lifetime (C6a/C17)');
        // No partial-unique index may remain (superseded by the permanent unique).
        assert.equal(byName.get('updateId_issued_partial'), undefined, 'superseded partial-unique index absent');
        const jti = byName.get('jti_1');
        assert.ok(jti && jti.unique === true, 'jti_1 unique index exists');
        // Regression guard for the IndexKeySpecsConflict (code 86) collision:
        // no two declared indexes may share an auto-generated name.
        const names = specs.map((s: any) => s.name);
        assert.equal(new Set(names).size, names.length, `index names unique: ${names.join(', ')}`);
    });

    it('C6a: permanent unique index rejects a second IHT record after ANY terminal state (consumed/expired/revoked)', async t => {
        if (!URI) { t.skip(); return; }
        // AC-3/AC-4: the updateId unique index is PERMANENT — a duplicate insert
        // must now fail with E11000 even after terminal states (previously the
        // partial-unique filter freed the updateId once status != issued).
        const r1 = await issueIHTForUpdate(issueInput(9001));
        assert.equal(r1.ok, true);
        await IdentityHandoff.updateOne({ updateId: 9001 }, { $set: { status: 'consumed' } });
        let dupErr: any = null;
        try { await directInsert(9001, 'issued', crypto.randomUUID()); } catch (e) { dupErr = e; }
        assert.equal(dupErr?.code, 11000, 'C6a: duplicate insert after consumed rejected at index level');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: 9001 }), 1, 'C6a: exactly one record remains');

        const r2 = await issueIHTForUpdate(issueInput(9002));
        assert.equal(r2.ok, true);
        await IdentityHandoff.updateOne({ updateId: 9002 }, { $set: { status: 'expired' } });
        dupErr = null;
        try { await directInsert(9002, 'issued', crypto.randomUUID()); } catch (e) { dupErr = e; }
        assert.equal(dupErr?.code, 11000, 'C6a: duplicate insert after expired rejected');

        const r3 = await issueIHTForUpdate(issueInput(9003));
        assert.equal(r3.ok, true);
        await IdentityHandoff.updateOne({ updateId: 9003 }, { $set: { status: 'revoked', revokeReason: 'test' } });
        dupErr = null;
        try { await directInsert(9003, 'issued', crypto.randomUUID()); } catch (e) { dupErr = e; }
        assert.equal(dupErr?.code, 11000, 'C6a: duplicate insert after revoked rejected');
    });

    it('correction: application guard blocks re-issuance when ANY record exists (historical one-IHT-per-updateId)', async t => {
        if (!URI) { t.skip(); return; }
        const r1 = await issueIHTForUpdate(issueInput(9101));
        assert.equal(r1.ok, true);
        await IdentityHandoff.updateOne({ updateId: 9101 }, { $set: { status: 'consumed' } });

        const r2 = await issueIHTForUpdate(issueInput(9101));
        assert.equal(r2.ok, false);
        assert.equal(r2.failureReason, 'ihs_update_already_issued');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: 9101 }), 1, 'no second IHT record');
    });

    it('concurrent issuance for the same updateId: exactly one record, loser fails closed on E11000 (AC-2.1/2.3)', async t => {
        if (!URI) { t.skip(); return; }
        const [a, b] = await Promise.all([
            issueIHTForUpdate(issueInput(9201)),
            issueIHTForUpdate(issueInput(9201))
        ]);
        const oks = [a, b].filter(r => r.ok).length;
        // Permanent unique index (AC-3): the loser loses at INSERT with E11000 and
        // is classified as a concurrent duplicate (design §4.5.4).
        const conflicts = [a, b].filter(r =>
            r.failureReason === 'duplicate_updateid_concurrent' || r.failureReason === 'ihs_issuance_conflict'
        ).length;
        assert.equal(oks, 1, 'exactly one winner');
        assert.equal(conflicts, 1, 'loser E11000 fail-closed');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: 9201 }), 1);
    });

    it('two workers deferred-issuance the same orphan updateId (I11): exactly one IHT, no second record', async t => {
        if (!URI) { t.skip(); return; }
        await TelegramUpdateLog.create({
            updateId: 9301,
            telegramId: '12345678',
            chatId: '87654321',
            messageId: 42,
            updateKind: 'message',
            registryKey: 'asset.lookup',
            normalizedContent: normalizedMsg,
            status: 'received',
            receivedAt: new Date(Date.now() - 60_000)
        });
        const f = makeFetch(200);
        await Promise.all([
            reconcileOrphanLogs({ fetchImpl: f.impl }),
            reconcileOrphanLogs({ fetchImpl: f.impl })
        ]);
        assert.equal(await IdentityHandoff.countDocuments({ updateId: 9301 }), 1, 'exactly one IHT (invariant 1/4)');
        const log = await TelegramUpdateLog.findOne({ updateId: 9301 });
        // Winner: 'issued' (its IHT delivered). A racing loser may have logged
        // 'failed' only if it still saw 'received' — both are consistent states.
        assert.ok(['issued', 'failed'].includes(log!.status), `log status ${log!.status}`);
        const rec = await IdentityHandoff.findOne({ updateId: 9301 });
        assert.equal(rec!.deliveryState, 'delivered');
    });

    it('W1 recovery: orphan log without IHT -> deferred issuance + delivery with persisted deliveryId', async t => {
        if (!URI) { t.skip(); return; }
        await TelegramUpdateLog.create({
            updateId: 9401,
            telegramId: '12345678',
            chatId: '87654321',
            messageId: 42,
            updateKind: 'message',
            registryKey: 'asset.lookup',
            normalizedContent: normalizedMsg,
            status: 'received',
            receivedAt: new Date(Date.now() - 60_000)
        });
        const f = makeFetch(200);
        const s = await reconcileOrphanLogs({ fetchImpl: f.impl });
        assert.equal(s.deferredIssuances, 1);
        assert.equal(await TelegramUpdateLog.countDocuments({ updateId: 9401, status: 'issued' }), 1);
        const rec = await IdentityHandoff.findOne({ updateId: 9401 });
        assert.equal(rec!.deliveryState, 'delivered');
        assert.ok(rec!.deliveryId, 'deliveryId minted once at issuance');
        assert.equal(JSON.parse(f.requests[0].body).deliveryId, rec!.deliveryId, 'delivery used the persisted deliveryId');
    });

    it('W2 recovery: issued IHT + pending delivery, log still received -> audit log fix only, no second IHT, delivery resumed with same deliveryId', async t => {
        if (!URI) { t.skip(); return; }
        await IdentityHandoff.create({
            jti: crypto.randomUUID(),
            updateId: 9501,
            telegramId: '12345678',
            messageHash: 'h',
            updateKind: 'message',
            purpose: 'action',
            status: 'issued',
            deliveryId: 'dlv-w2-fixed',
            deliveryAttempts: 1,
            deliveryState: 'pending',
            issuedAt: new Date(),
            expiresAt: new Date(Date.now() + 30_000)
        });
        await TelegramUpdateLog.create({
            updateId: 9501,
            telegramId: '12345678',
            normalizedContent: normalizedMsg,
            status: 'received',
            receivedAt: new Date(Date.now() - 60_000)
        });

        const f = makeFetch(200);
        const sA = await reconcileOrphanLogs({ fetchImpl: f.impl });
        assert.equal(sA.auditLogFixes, 1, 'W2: audit-only fix');
        assert.equal(sA.deferredIssuances, 0, 'no second IHT (invariant 4)');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: 9501 }), 1);
        assert.equal((await TelegramUpdateLog.findOne({ updateId: 9501 }))!.status, 'issued');

        const sB = await reconcileStrandedHandoffs({ fetchImpl: f.impl });
        assert.equal(sB.resumedDeliveries, 1);
        const rec = await IdentityHandoff.findOne({ updateId: 9501 });
        assert.equal(rec!.deliveryState, 'delivered');
        assert.equal(rec!.deliveryId, 'dlv-w2-fixed', 'deliveryId unchanged across crash-resume (invariant 5)');
        assert.equal(rec!.deliveryAttempts, 2, 'attempt incremented only');
        assert.equal(JSON.parse(f.requests[0].body).deliveryId, 'dlv-w2-fixed');
    });

    it('W3 recovery: both issued, delivery job lost -> Query B resumes; rebuilt IHT keeps jti/binding', async t => {
        if (!URI) { t.skip(); return; }
        const jti = crypto.randomUUID();
        await IdentityHandoff.create({
            jti,
            updateId: 9601,
            telegramId: '12345678',
            messageHash: 'h-w3',
            updateKind: 'message',
            purpose: 'action',
            status: 'issued',
            deliveryId: 'dlv-w3-fixed',
            deliveryAttempts: 2,
            deliveryState: 'pending',
            issuedAt: new Date(),
            expiresAt: new Date(Date.now() + 30_000)
        });
        await TelegramUpdateLog.create({
            updateId: 9601,
            telegramId: '12345678',
            status: 'issued',
            receivedAt: new Date(Date.now() - 60_000)
        });

        const f = makeFetch(200);
        const s = await reconcileStrandedHandoffs({ fetchImpl: f.impl });
        assert.equal(s.resumedDeliveries, 1);
        const sent = JSON.parse(f.requests[0].body);
        assert.equal(sent.deliveryId, 'dlv-w3-fixed', 'same deliveryId across crash (invariant 5)');
        assert.equal(sent.attempt, 3, 'attempt = deliveryAttempts + 1');
        const claims = jwt.decode(sent.ihs) as any;
        assert.equal(claims.jti, jti, 're-signed IHT keeps the same jti');
        assert.equal(claims.updateId, 9601);
        assert.equal((await IdentityHandoff.findOne({ updateId: 9601 }))!.deliveryState, 'delivered');
    });

    it('expired sweep: issued IHT past expiry -> expired + log failed; sweep respects terminal states', async t => {
        if (!URI) { t.skip(); return; }
        const r = await issueIHTForUpdate(issueInput(9701));
        assert.equal(r.ok, true);
        await IdentityHandoff.updateOne({ updateId: 9701 }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
        await TelegramUpdateLog.create({
            updateId: 9701,
            telegramId: '12345678',
            normalizedContent: normalizedMsg,
            status: 'issued',
            receivedAt: new Date(Date.now() - 60_000)
        });
        const s = await sweepExpiredHandoffs();
        assert.equal(s.expiredSweeps, 1);
        assert.equal((await IdentityHandoff.findOne({ updateId: 9701 }))!.status, 'expired');
        const log = await TelegramUpdateLog.findOne({ updateId: 9701 });
        assert.equal(log!.status, 'failed');
        assert.equal(log!.failedReason, 'expired_before_delivery');
    });

    it('I12 (B2 media): a photo update issues a zone-1 asset.lookup IHT; deferred delivery carries mediaFileId; intent = H(query null)', async t => {
        if (!URI) { t.skip(); return; }
        const { deriveIntentHash } = await import('../config/commandRegistry.js');
        // Webhook-normalized content for a photo message WITHOUT a caption:
        // text=null (nothing folded), mediaFileId set.
        const normalizedPhoto = normalizeTelegramUpdate({
            kind: 'message',
            text: null,
            caption: undefined,
            entities: undefined,
            parse_mode: undefined,
            mediaFileId: 'AgADmedia_photo_1',
            callbackData: undefined,
            messageId: 77,
            chatId: '87654321'
        });
        assert.equal(normalizedPhoto.mediaFileId, 'AgADmedia_photo_1', 'normalization preserves mediaFileId');

        const { argsForUpdate } = await import('../config/commandRegistry.js');
        const entry = COMMAND_REGISTRY.find(e => e.registryKey === 'asset.lookup')!;
        const args = argsForUpdate(entry, { kind: 'message', text: normalizedPhoto.text, mediaFileId: normalizedPhoto.mediaFileId });
        assert.deepEqual(args, {}, 'media-only message → empty args (canonical query null)');

        const r = await issueIHTForUpdate({
            updateId: 9801,
            telegramId: '12345678',
            chatId: '87654321',
            messageId: 77,
            normalized: normalizedPhoto,
            entry,
            args: args ?? {}
        });
        assert.equal(r.ok, true, 'media photo issues a zone-1 IHT');
        assert.ok(r.ihsToken, 'IHT JWT minted');
        const claims = jwt.decode(r.ihsToken!) as any;
        assert.equal(claims.allowedAction, 'asset.lookup');
        assert.equal(claims.intentHash, deriveIntentHash('asset.lookup', { query: null }), 'intent bound to canonical query null');

        // Deferred recovery (W1 path) for the same photo update must re-classify
        // to the SAME entry+args and deliver the mediaFileId to Hermes.
        await TelegramUpdateLog.create({
            updateId: 9802,
            telegramId: '12345678',
            chatId: '87654321',
            messageId: 78,
            updateKind: 'message',
            registryKey: 'asset.lookup',
            normalizedContent: normalizedPhoto,
            status: 'received',
            receivedAt: new Date(Date.now() - 60_000)
        });
        const f = makeFetch(200);
        const s = await reconcileOrphanLogs({ fetchImpl: f.impl });
        assert.equal(s.deferredIssuances, 1);
        const rec = await IdentityHandoff.findOne({ updateId: 9802 });
        assert.equal(rec!.deliveryState, 'delivered');
        const sent = JSON.parse(f.requests[0].body);
        assert.equal(sent.normalizedPayload.mediaFileId, 'AgADmedia_photo_1', 'delivered payload carries mediaFileId');
        assert.equal(sent.normalizedPayload.text, null, 'caption-less photo delivers null text');
    });
});

/**
 * Zone-1 extension batch 1 (PHASE_1B_B2_ZONE1_ACTIONS_DESIGN.md): IHT
 * issuance for the five new read-only actions, including the W1
 * deferred-issuance path for report.mutation (orphan log -> reconciler).
 */
describe('Zone-1 batch-1 actions — IHT issuance (real MongoDB)', () => {
    before(async () => {
        if (!URI) { return; }
        process.env.TELEGRAM_HANDOFF_SECRET = 'b2-test-secret';
        process.env.HERMES_HMAC_SECRET = 'b2-test-hermes';
        await mongoose.connect(URI, { autoIndex: true });
        await Promise.all([IdentityHandoff.init(), TelegramUpdateLog.init()]);
    });
    after(async () => {
        if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    });

    function norm(text: string, messageId = 42) {
        return normalizeTelegramUpdate({ kind: 'message', text, messageId, chatId: '87654321' });
    }

    async function assertIssues(text: string, updateId: number, expectAction: string, expectAllowedAction: string) {
        const entry = COMMAND_REGISTRY.find(e => e.registryKey === textToKey(text))!;
        assert.ok(entry, `registry entry for ${text}`);
        const { argsForUpdate, deriveIntentHash } = await import('../config/commandRegistry.js');
        const args = argsForUpdate(entry, { kind: 'message', text });
        assert.ok(args, `args resolved for ${text}`);
        const r = await issueIHTForUpdate({
            updateId,
            telegramId: '12345678',
            chatId: '87654321',
            messageId: 42,
            normalized: norm(text),
            entry,
            args: args ?? {}
        });
        assert.equal(r.ok, true, `issuance for ${text}: ${r.failureReason ?? ''}`);
        const claims = jwt.decode(r.ihsToken!) as any;
        assert.equal(claims.allowedAction, expectAction);
        assert.equal(claims.purpose, 'action');
        assert.equal(claims.intentHash, deriveIntentHash(expectAllowedAction === expectAction ? entry.registryKey : expectAllowedAction, entry.renderCanonical!(args ?? {})));
        const rec = await IdentityHandoff.findOne({ updateId });
        assert.equal(rec!.status, 'issued');
        assert.equal(rec!.allowedAction, expectAction);
    }

    // Grammar text → registryKey (frozen table, mirrors the registry).
    function textToKey(text: string): string {
        if (text.startsWith('/profile')) return 'user.profile';
        if (text.startsWith('/branch')) return 'branch.list';
        if (text.startsWith('/category')) return 'report.category';
        if (text.startsWith('/so list')) return 'stock_opname.list';
        if (text.startsWith('/audit')) return 'report.mutation';
        throw new Error('unmapped test text ' + text);
    }

    it('issues IHTs for /profile, /branch, /category, /so list (empty canonical args)', async t => {
        if (!URI) { t.skip(); return; }
        await Promise.all([
            assertIssues('/profile', 9901, 'user.profile', 'user.profile'),
            assertIssues('/branch', 9902, 'branch.list', 'branch.list'),
            assertIssues('/category', 9903, 'report.category', 'report.category'),
            assertIssues('/so list', 9904, 'stock_opname.list', 'stock_opname.list')
        ]);
    });

    it('issues an IHT for /audit with fully-resolved canonical window args', async t => {
        if (!URI) { t.skip(); return; }
        await assertIssues('/audit supply 2026-12-01 2026-12-16', 9905, 'report.mutation', 'report.mutation');
        // Defaults resolve at match time: bare "/audit" → all + today-30d..today.
        await assertIssues('/audit', 9906, 'report.mutation', 'report.mutation');
        const rec = await IdentityHandoff.findOne({ updateId: 9906 });
        assert.equal(rec!.allowedAction, 'report.mutation');
        assert.ok(rec!.intentHash, 'default-window IHT carries a resolved intentHash');
    });

    it('W1 recovery: orphan report.mutation log → deferred issuance with persisted deliveryId', async t => {
        if (!URI) { t.skip(); return; }
        const entry = COMMAND_REGISTRY.find(e => e.registryKey === 'report.mutation')!;
        const { argsForUpdate } = await import('../config/commandRegistry.js');
        const normalized = norm('/audit all 2026-11-01 2026-11-30', 4242);
        await TelegramUpdateLog.create({
            updateId: 9907,
            telegramId: '12345678',
            chatId: '87654321',
            messageId: 4242,
            updateKind: 'message',
            registryKey: 'report.mutation',
            normalizedContent: normalized,
            status: 'received',
            receivedAt: new Date(Date.now() - 60_000)
        });
        const f = makeFetch(200);
        const s = await reconcileOrphanLogs({ fetchImpl: f.impl });
        assert.equal(s.deferredIssuances, 1, 'reconciler issued the orphan');
        const rec = await IdentityHandoff.findOne({ updateId: 9907 });
        assert.equal(rec!.allowedAction, 'report.mutation', 'deferred IHT keeps the action');
        assert.equal(rec!.deliveryState, 'delivered');
        assert.ok(rec!.deliveryId, 'persistent deliveryId');
        const sent = JSON.parse(f.requests[0].body);
        assert.equal(sent.normalizedPayload.text, '/audit all 2026-11-01 2026-11-30');
        // Reconciling again must not re-issue (permanent unique updateId guard).
        await reconcileOrphanLogs({ fetchImpl: f.impl });
        assert.equal(await IdentityHandoff.countDocuments({ updateId: 9907 }), 1);
    });
});
