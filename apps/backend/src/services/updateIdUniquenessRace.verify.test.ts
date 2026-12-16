import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { IdentityHandoff } from '../models/identityHandoff.model.js';
import { issueIHTForUpdate } from '../services/iht.service.js';
import { COMMAND_REGISTRY } from '../config/commandRegistry.js';

/**
 * B2 FINAL VERIFICATION — TASK A: historical updateId uniqueness (TOCTOU race).
 *
 * Proves, against a REAL MongoDB (MONGO_INTEGRATION_URI, autoIndex on), the
 * exact interleaving from the review:
 *
 *   1. Worker A: findOne(updateId) -> not found
 *   2. Worker B: findOne(updateId) -> not found
 *   3. Worker B: insert IHT status 'issued'
 *   4. Worker B: consume IHT -> status 'consumed'
 *   5. Worker A: insert IHT with the SAME updateId
 *
 * and shows whether step 5 can succeed because the partial-unique index
 * (filter status:'issued') no longer constrains updateId once B's record is
 * in a terminal state. Also evaluates the "permanent unique index on
 * updateId" remediation and its compatibility with existing duplicate data
 * and the W1/W2/W3 reconciler + E11000 paths.
 *
 * Gated on MONGO_INTEGRATION_URI; skips when unset. Uses a dedicated db so it
 * never disturbs the AC-2 suite. Does NOT modify model/service source.
 */
const URI = process.env.MONGO_INTEGRATION_URI;

const assetEntry = COMMAND_REGISTRY.find(e => e.registryKey === 'asset.lookup')!;

function makeDoc(updateId: number, status: string, jti: string) {
    return {
        jti,
        updateId,
        telegramId: '12345678',
        chatId: '87654321',
        messageId: 42,
        messageHash: 'hash-' + jti,
        updateKind: 'message',
        purpose: 'action',
        allowedAction: 'asset.lookup',
        status,
        deliveryId: crypto.randomUUID(),
        deliveryAttempts: 0,
        deliveryState: 'pending',
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 30_000)
    };
}

async function insertE11000Caught(updateId: number, status: string, jti: string) {
    try {
        await IdentityHandoff.create(makeDoc(updateId, status, jti));
        return false;
    } catch (e: any) {
        return e.code === 11000;
    }
}

function issueInput(updateId: number) {
    return {
        updateId,
        telegramId: '12345678',
        chatId: '87654321',
        messageId: 42,
        normalized: {
            kind: 'message',
            text: '/asset lookup projector',
            caption: null,
            entities: null,
            parse_mode: null,
            command: '/asset',
            args: 'asset lookup projector',
            messageId: 42,
            chatId: '87654321'
        },
        entry: assetEntry,
        args: { query: 'projector' }
    };
}

describe('TASK A — historical updateId uniqueness TOCTOU race (real MongoDB)', () => {
    before(async () => {
        if (!URI) return;
        process.env.TELEGRAM_HANDOFF_SECRET = 'b2-task-a-secret';
        process.env.HERMES_HMAC_SECRET = 'b2-task-a-hermes';
        await mongoose.connect(URI, { autoIndex: true });
        await IdentityHandoff.init();
        await IdentityHandoff.deleteMany({});
    });
    after(async () => {
        if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    });

    it('exact 5-step interleaving (AC-3): A-check(null), B-check(null), B-issue, B-consume, A-create -> Worker A is BLOCKED (permanent unique index)', async t => {
        if (!URI) { t.skip(); return; }
        const U = 9801;
        // Step 1 — Worker A's guard check (this is the findOne inside issueIHTForUpdate).
        const aCheck = await IdentityHandoff.findOne({ updateId: U });
        assert.equal(aCheck, null, 'step 1: A sees no record (guard would pass)');
        // Step 2 — Worker B's guard check.
        const bCheck = await IdentityHandoff.findOne({ updateId: U });
        assert.equal(bCheck, null, 'step 2: B sees no record (guard would pass)');
        // Step 3 — Worker B issues (real app path) -> 'issued'.
        const b = await issueIHTForUpdate(issueInput(U));
        assert.equal(b.ok, true, 'step 3: B issues its IHT');
        const bRec = await IdentityHandoff.findOne({ updateId: U });
        assert.equal(bRec!.status, 'issued');
        // Step 4 — B's IHT is consumed (terminal state). Mirrors verifyIhs's atomic consume.
        await IdentityHandoff.updateOne({ jti: bRec!.jti }, { $set: { status: 'consumed', consumedAt: new Date() } });
        assert.equal((await IdentityHandoff.findOne({ updateId: U }))!.status, 'consumed');
        // Step 5 — Worker A now performs its create (the part of issueIHTForUpdate AFTER
        // its already-passed guard). AC-3: the PERMANENT unique index now blocks A at
        // the index level regardless of B's terminal state (E11000). The TOCTOU window
        // (guard check and create not atomic) no longer yields a second record.
        const aInsertBlockedByIndex = await insertE11000Caught(U, 'issued', crypto.randomUUID());
        assert.equal(aInsertBlockedByIndex, true, 'step 5: A IS blocked at index level (E11000) even though B is terminal');
        const count = await IdentityHandoff.countDocuments({ updateId: U });
        assert.equal(count, 1, `exactly one record exists for updateId ${U} (one-record-ever invariant, C6a)`);
        // App-level guard also blocks a fresh re-run.
        const aGuardRerun = await issueIHTForUpdate(issueInput(U));
        assert.equal(aGuardRerun.ok, false);
        assert.equal(aGuardRerun.failureReason, 'ihs_update_already_issued', 're-run guard catches the existing record');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: U }), 1, 'guard re-run adds no record');
    });

    it('contrast: while B is still "issued" (not consumed), A is BLOCKED by the partial-unique index (E11000)', async t => {
        if (!URI) { t.skip(); return; }
        const U = 9802;
        await IdentityHandoff.create(makeDoc(U, 'issued', crypto.randomUUID())); // B issued, NOT yet consumed
        const aBlocked = await insertE11000Caught(U, 'issued', crypto.randomUUID());
        assert.equal(aBlocked, true, 'A blocked at index level (E11000) while B is still "issued"');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: U }), 1, 'exactly one record');
    });

    it('AC-3: the declared updateId_1 index is PERMANENT unique on a live server (status-agnostic)', async t => {
        if (!URI) { t.skip(); return; }
        // After init(), the permanent unique index is live (or verified present by
        // ensureUpdateIdPermanentUniqueIndex). A 2nd record must fail with E11000
        // regardless of the first record's status.
        const U = 9803;
        await IdentityHandoff.deleteMany({ updateId: U });
        const b = await IdentityHandoff.create(makeDoc(U, 'issued', crypto.randomUUID())); // B
        await IdentityHandoff.updateOne({ jti: b.jti }, { $set: { status: 'consumed' } }); // B terminal
        const aBlocked = await insertE11000Caught(U, 'issued', crypto.randomUUID()); // A
        assert.equal(aBlocked, true, 'permanent unique index: A blocked even though B is terminal (status-agnostic)');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: U }), 1, 'permanent unique index enforces one-record-ever');
    });

    it('AC-3 prerequisite (DU1/DU3/DU4): duplicate inventory + authoritative resolution are read-only; migration BLOCKED over duplicates, no auto-dedup', async t => {
        if (!URI) { t.skip(); return; }
        const { runPermanentUpdateIdIndexMigration, verifyPermanentUpdateIdIndex, inventoryDuplicateUpdateIds, resolveAuthoritativeRecord } = await import('../services/updateIdReconciliation.service.js');
        const U = 9804;
        // Simulate the production pre-migration state: autoIndex off, so the
        // index is NOT yet built, and historical duplicates EXIST (data the
        // pre-AC-3 TOCTOU race permitted: one terminal + one issued).
        await IdentityHandoff.deleteMany({ updateId: U });
        await IdentityHandoff.collection.dropIndex('updateId_1').catch(() => {});
        await IdentityHandoff.create(makeDoc(U, 'consumed', crypto.randomUUID()));
        await IdentityHandoff.create(makeDoc(U, 'issued', crypto.randomUUID()));

        // DU1: aggregation-based inventory — read-only, no mutation.
        const before = await IdentityHandoff.countDocuments({ updateId: U });
        const inv = await inventoryDuplicateUpdateIds();
        assert.ok(inv.duplicates.some((d) => d.updateId === U && d.count === 2), 'DU1: inventory lists the duplicate updateId');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: U }), before, 'DU1: inventory aggregation is read-only');

        // DU3: authoritative resolution (oldest issuedAt; tie -> smallest _id)
        // computes but never mutates.
        const auth = await resolveAuthoritativeRecord(U);
        assert.ok(auth && auth.candidates === 2, 'DU3: two candidates resolved');
        const recs = await IdentityHandoff.find({ updateId: U }).sort({ issuedAt: 1, _id: 1 });
        assert.equal(auth!.jti, recs[0].jti, 'DU3: oldest issuedAt (then smallest _id) is authoritative');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: U }), 2, 'DU3: no mutation by resolution');

        // DU4: with the index NOT yet built (production autoIndex off state) and
        // historical duplicates present, the migration REFUSES to build and never
        // deduplicates.
        const mig = await runPermanentUpdateIdIndexMigration();
        assert.equal(mig.status, 'blocked', 'DU4: migration blocked by existing duplicates');
        assert.ok(mig.inventory.length >= 1, 'DU4: inventory returned with the blocking entries');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: U }), 2, 'DU4: no auto-deduplication');
        assert.deepEqual(await verifyPermanentUpdateIdIndex(), { present: false, unique: false }, 'DU4: no index after blocked migration');
        // Human resolution: keep the authoritative record, drop the loser, re-run.
        await IdentityHandoff.deleteMany({ updateId: U, _id: { $ne: new mongoose.Types.ObjectId(auth!._id) } });
        const mig2 = await runPermanentUpdateIdIndexMigration();
        assert.equal(mig2.status, 'built', 'DU4 clean path: after human resolution the migration builds + verifies');
        assert.deepEqual(await verifyPermanentUpdateIdIndex(), { present: true, unique: true }, 'DU4: permanent unique index verified on the live collection');
        // Idempotent re-run.
        const mig3 = await runPermanentUpdateIdIndexMigration();
        assert.equal(mig3.status, 'verified_existing', 'DU4: re-run is idempotent (verified_existing)');
    });

    it('AC-3 (DU5): issuance against a resolved historical duplicate fails closed with a classified reason, never mutates the surviving record', async t => {
        if (!URI) { t.skip(); return; }
        const { classifyUpdateIdDuplicateError } = await import('../services/updateIdReconciliation.service.js');
        const U = 9805;
        await IdentityHandoff.deleteMany({ updateId: U });
        // The surviving (authoritative) record is OLDER than the 30 s issuance
        // window -> any E11000 on this updateId classifies as historical.
        const rec = await IdentityHandoff.create(makeDoc(U, 'consumed', crypto.randomUUID()));
        await IdentityHandoff.updateOne({ jti: rec.jti }, { $set: { issuedAt: new Date(Date.now() - 61_000) } });

        // The permanent unique index now rejects any further insert for U.
        let e11000: any = null;
        try {
            await IdentityHandoff.create(makeDoc(U, 'issued', crypto.randomUUID()));
        } catch (e: any) {
            e11000 = e;
        }
        assert.equal(e11000?.code, 11000, 'DU5: insert on the duplicate updateId raises E11000');
        const classified = await classifyUpdateIdDuplicateError(e11000, U);
        assert.equal(classified, 'duplicate_updateid_historical', 'DU5: classified as historical (record predates the issuance window)');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: U }), 1, 'DU5: the surviving record is never touched');

        // An in-window concurrent duplicate classifies as concurrent instead.
        const V = 9806;
        await IdentityHandoff.deleteMany({ updateId: V });
        const rec2 = await IdentityHandoff.create(makeDoc(V, 'issued', crypto.randomUUID()));
        let e11000b: any = null;
        try {
            await IdentityHandoff.create(makeDoc(V, 'issued', crypto.randomUUID()));
        } catch (e: any) {
            e11000b = e;
        }
        assert.equal(e11000b?.code, 11000, 'DU5b: concurrent 2nd insert raises E11000');
        assert.equal(await classifyUpdateIdDuplicateError(e11000b, V), 'duplicate_updateid_concurrent', 'DU5b: in-window duplicate classifies as concurrent');
        assert.equal(await IdentityHandoff.countDocuments({ updateId: V }), 1);
        void rec2;
    });
});
