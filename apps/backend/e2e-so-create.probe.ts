/**
 * E2E probe: stock_opname.create (Batch 2)
 * Pattern: webhook "/so create asset" -> IHT -> /telegram/action -> ledger + evidence.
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
const { StockOpname } = await import('/workspace/apps/backend/src/models/stockOpname.model.js');
const { IdentityHandoff } = await import('/workspace/apps/backend/src/models/identityHandoff.model.js');
const { TelegramUpdateLog } = await import('/workspace/apps/backend/src/models/telegramUpdateLog.model.js');
const { OperationLedger } = await import('/workspace/apps/backend/src/models/operationLedger.model.js');
const { rebuildIhtFromRecord } = await import('/workspace/apps/backend/src/services/iht.service.js');
const webhookRouter = (await import('/workspace/apps/backend/src/routes/telegramWebhook.routes.js')).default;
const ihsRouter = (await import('/workspace/apps/backend/src/routes/telegramIhs.routes.js')).default;

await mongoose.connect('mongodb://127.0.0.1:27017/e2e_so_create_probe');

// ── seed ──
await Promise.all([
    Branch.deleteMany({}), User.deleteMany({}), StockOpname.deleteMany({}),
    IdentityHandoff.deleteMany({}), TelegramUpdateLog.deleteMany({}), OperationLedger.deleteMany({})
]);
const branch = await Branch.create({ name: 'SO Branch', code: 'SOB' });
const user = await User.create({
    name: 'SO Tech', username: 'so.tech', email: 'so@so.test', password: 'x',
    role: 'technician', branchId: branch._id, telegramId: '998877', status: 'Active'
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

try {
    const updateId = 700001;
    const text = '/so create asset';
    
    // 1) webhook
    await fetch(`${base}/api/v1/telegram/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': process.env.TELEGRAM_WEBHOOK_SECRET! },
        body: JSON.stringify({
            update_id: updateId,
            message: { message_id: updateId, from: { id: 998877, is_bot: false, first_name: 'SO' }, chat: { id: 998877, type: 'private' }, text }
        })
    });
    
    const handoff = await IdentityHandoff.findOne({ updateId });
    const ihs = rebuildIhtFromRecord(handoff as any);
    const normalized = (await TelegramUpdateLog.findOne({ updateId }))!.normalizedContent;
    
    // 2) action
    const actRes = await hermesHmacFetch('POST', '/telegram/action', {
        ihs, action: 'stock_opname.create', normalizedPayload: normalized, payload: { scope: 'asset' }
    });
    
    console.log('[so.create] status:', actRes.status, JSON.stringify(actRes.body).slice(0, 200));
    // Debug: Cek RBAC manual jika 403
    if (actRes.status === 403) {
        console.log('RBAC Deny: check role permissions config');
    }
    if (actRes.status !== 201) throw new Error('so.create fail');
    
    const soId = actRes.body.result.stockOpnameId;
    const so = await StockOpname.findById(soId);
    if (!so || so.type !== 'ASSET' || so.status !== 'DRAFT') throw new Error('SO document mismatch');
    if (so.operationEvidence.length !== 1) throw new Error('missing operationEvidence');
    
    const ledger: any = await OperationLedger.findOne({ jti: handoff!.jti });
    console.log('Ledger state:', ledger?.state);
    if (!ledger || ledger.state !== 'completed') throw new Error('ledger mismatch');
    
    console.log('[so.create] PASS (doc + evidence + ledger)');

    // 3) replay same IHT -> 401 already_consumed (standard IHT lifecycle)
    const repRes = await hermesHmacFetch('POST', '/telegram/action', {
        ihs, action: 'stock_opname.create', normalizedPayload: normalized, payload: { scope: 'asset' }
    });
    console.log('[so.create] replay status:', repRes.status, JSON.stringify(repRes.body).slice(0, 200));
    if (repRes.status !== 401) throw new Error('replay fail');
    
    console.log('[so.create] REPLAY PASS (401 consumed)');
    console.log('ALL BATCH 2 PROBES PASS');
    server.close();
    await mongoose.disconnect();
    process.exit(0);

} catch (e: any) {
    console.error('PROBE FAILED:', e.message);
    server.close();
    await mongoose.disconnect();
    process.exit(1);
}
