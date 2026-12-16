/**
 * E2E probe: zone-1 extension actions — profile, branch, category, so-list.
 * Pattern: webhook -> IHT -> /telegram/action.
 * Verifies RBAC scoping, data visibility, and terminal 401 replay guard.
 */
import crypto from 'crypto';

process.env.NODE_ENV = 'test';
process.env.TELEGRAM_WEBHOOK_SECRET = 'probe-webhook-secret';
process.env.TELEGRAM_HANDOFF_SECRET = 'probe-handoff-secret';
process.env.TELEGRAM_SESSION_SECRET = 'probe-session-secret';
process.env.HERMES_HMAC_SECRET = 'probe-hermes-secret';

const mongoose = (await import('mongoose')).default;
const express = (await import('express')).default;
const { Branch } = await import('/workspace/apps/backend/src/models/branch.model.js');
const { User } = await import('/workspace/apps/backend/src/models/user.model.js');
const { Asset } = await import('/workspace/apps/backend/src/models/asset.model.js');
const { StockOpname } = await import('/workspace/apps/backend/src/models/stockOpname.model.js');
const { IdentityHandoff } = await import('/workspace/apps/backend/src/models/identityHandoff.model.js');
const { TelegramUpdateLog } = await import('/workspace/apps/backend/src/models/telegramUpdateLog.model.js');
const { rebuildIhtFromRecord } = await import('/workspace/apps/backend/src/services/iht.service.js');
const webhookRouter = (await import('/workspace/apps/backend/src/routes/telegramWebhook.routes.js')).default;
const ihsRouter = (await import('/workspace/apps/backend/src/routes/telegramIhs.routes.js')).default;

await mongoose.connect('mongodb://127.0.0.1:27017/e2e_zone1_probe');

// ── seed ──
await Promise.all([
    Branch.deleteMany({}), User.deleteMany({}), Asset.deleteMany({}),
    StockOpname.deleteMany({}), IdentityHandoff.deleteMany({}), TelegramUpdateLog.deleteMany({})
]);
const branch = await Branch.create({ name: 'E2E Branch', code: 'E2E' });
const otherBranch = await Branch.create({ name: 'Foreign Branch', code: 'FRN' });
const user = await User.create({
    name: 'E2E Tech', username: 'e2e.tech', email: 'e2e@e2e.test', password: 'x',
    role: 'technician', branchId: branch._id, telegramId: '112233', status: 'Active'
});
// asset for category report
await Asset.create({
    name: 'E2E Asset', model: 'M1', serial: 'S1', category: 'Electronics',
    branchId: branch._id, status: 'active', value: 100
});
await Asset.create({
    name: 'Foreign Asset', model: 'M2', serial: 'S2', category: 'Furniture',
    branchId: otherBranch._id, status: 'active', value: 200
});
// so for so list
await StockOpname.create({
    title: 'E2E SO', branchId: branch._id, type: 'BOTH', status: 'ONGOING', createdBy: user._id
});
await StockOpname.create({
    title: 'Foreign SO', branchId: otherBranch._id, type: 'BOTH', status: 'ONGOING', createdBy: user._id
});

// ── express ──
const app = express();
app.use(express.json({ verify: (req: any, _res: any, buf: Buffer) => { req.rawBody = buf; } }));
app.use('/api/v1', webhookRouter);
app.use('/api/v1', ihsRouter);
const server = await new Promise<any>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function hermesHmacFetch(method: string, path: string, bodyObj: unknown): Promise<{ status: number; body: any }> {
    const raw = JSON.stringify(bodyObj);
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomUUID();
    const bodyHash = crypto.createHash('sha256').update(raw).digest('hex');
    const canonical = `${method}\n/api/v1${path}\n${ts}\n${nonce}\n${bodyHash}`;
    const signature = crypto.createHmac('sha256', process.env.HERMES_HMAC_SECRET!).update(canonical).digest('hex');
    const res = await fetch(`${base}/api/v1${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-hermes-signature': signature, 'x-hermes-timestamp': ts, 'x-hermes-nonce': nonce },
        body: raw
    });
    return { status: res.status, body: await res.json() };
}

async function runTest(text: string, updateId: number, action: string, validate: (body: any) => boolean) {
    const whRes = await fetch(`${base}/api/v1/telegram/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': process.env.TELEGRAM_WEBHOOK_SECRET! },
        body: JSON.stringify({
            update_id: updateId,
            message: { message_id: updateId, from: { id: 112233, is_bot: false, first_name: 'E2E' }, chat: { id: 112233, type: 'private' }, text }
        })
    });
    if (whRes.status !== 200) throw new Error(`webhook fail ${updateId}`);
    const handoff = await IdentityHandoff.findOne({ updateId });
    if (!handoff) throw new Error(`no IHT ${updateId}`);
    const ihs = rebuildIhtFromRecord(handoff as any);
    const normalized = (await TelegramUpdateLog.findOne({ updateId }))!.normalizedContent;
    const actRes = await hermesHmacFetch('POST', '/telegram/action', { ihs, action, normalizedPayload: normalized, payload: {} });
    console.log(`[${action}] status: ${actRes.status}`);
    if (actRes.status !== 200 || !validate(actRes.body)) throw new Error(`${action} validation fail`);
    // replay
    const repRes = await hermesHmacFetch('POST', '/telegram/action', { ihs, action, normalizedPayload: normalized, payload: {} });
    if (repRes.status !== 401) throw new Error(`${action} replay fail: expected 401, got ${repRes.status}`);
    console.log(`[${action}] PASS + replay 401`);
}

try {
    await runTest('/profile', 800001, 'user.profile', b => b.result.username === 'e2e.tech' && b.result.branch.code === 'E2E');
    await runTest('/branch', 800002, 'branch.list', b => b.result.count === 1 && b.result.branches[0].code === 'E2E');
    await runTest('/category', 800003, 'report.category', b => b.result.categories.some((c: any) => c.category === 'Electronics') && !b.result.categories.some((c: any) => c.category === 'Furniture'));
    await runTest('/so list', 800004, 'stock_opname.list', b => b.result.sessions.length === 1 && b.result.sessions[0].title === 'E2E SO');
    console.log('ALL E2E PROBES PASS');
} catch (e: any) {
    console.error('PROBE FAILED:', e.message);
    process.exit(1);
} finally {
    server.close();
    await mongoose.disconnect();
}
