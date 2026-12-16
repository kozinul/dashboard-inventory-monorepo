import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import mongoose from 'mongoose';
import { Branch } from '../models/branch.model.js';
import { User } from '../models/user.model.js';
import { Supply } from '../models/supply.model.js';
import { SupplyHistory } from '../models/supplyHistory.model.js';
import { Asset } from '../models/asset.model.js';
import {
    buildMutationReport,
    getSupplyMutationReport,
    buildCategorySummary,
    getCategorySummary
} from './report.controller.js';

const URI = process.env.MONGO_INTEGRATION_URI;

function mockRes() {
    return {
        statusCode: 200,
        body: null as any,
        status(code: number) { this.statusCode = code; return this; },
        json(data: any) { this.body = data; return this; }
    };
}

describe('Report controller web regression — helper parity (AC-4)', () => {
    let user: any;
    let branch: any;

    before(async () => {
        if (!URI) return;
        await mongoose.connect(URI);
        await Promise.all([
            Branch.deleteMany({}), User.deleteMany({}),
            Supply.deleteMany({}), SupplyHistory.deleteMany({}), Asset.deleteMany({})
        ]);

        branch = await Branch.create({ name: 'Report Reg Branch', code: 'RRB' });
        user = await User.create({
            name: 'Report Tech', username: 'report.tech', email: 'rt@r.test', password: 'x',
            role: 'technician', branchId: branch._id, status: 'Active'
        });

        const supply = await Supply.create({
            name: 'Web Reg Supply', partNumber: 'WRS-1', category: 'General',
            quantity: 50, minimumStock: 5, branchId: branch._id
        });
        await SupplyHistory.create({
            supplyId: supply._id, userId: user._id, action: 'RESTOCK', quantityChange: 50,
            previousStock: 0, newStock: 50, branchId: branch._id, referenceType: 'Manual',
            notes: 'Initial restock', createdAt: new Date('2026-12-10T10:00:00Z')
        });

        await Asset.create({
            name: 'Web Reg Asset', model: 'A1', serial: 'SN-WRA-1', category: 'Hardware',
            branchId: branch._id, status: 'active', value: 500
        });
    });

    after(async () => {
        if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    });

    it('getSupplyMutationReport outputs identical data to buildMutationReport', async t => {
        if (!URI) { t.skip(); return; }

        const direct = await buildMutationReport(user, {
            startDate: '2026-12-01',
            endDate: '2026-12-15',
            itemType: 'ALL'
        });

        const req: any = {
            user,
            query: { startDate: '2026-12-01', endDate: '2026-12-15', itemType: 'ALL' }
        };
        const res = mockRes();
        let nextErr: any = null;
        await getSupplyMutationReport(req, res as any, (err: any) => { nextErr = err; });

        assert.equal(nextErr, null, 'no route error');
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, direct, 'web route body exactly matches buildMutationReport');
    });

    it('getCategorySummary outputs identical data to buildCategorySummary', async t => {
        if (!URI) { t.skip(); return; }

        const direct = await buildCategorySummary(user);

        const req: any = { user, query: {} };
        const res = mockRes();
        let nextErr: any = null;
        await getCategorySummary(req, res as any, (err: any) => { nextErr = err; });

        assert.equal(nextErr, null, 'no route error');
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, direct, 'web route body exactly matches buildCategorySummary');
    });
});
