/**
 * E2E probe: full asset.lookup path —
 * webhook (Telegram secret) -> IHT issuance (real Mongo) -> rebuild IHT
 * -> POST /telegram/action (Hermes HMAC) -> verifyIhs consume -> asset.lookup
 * Negative: replay of consumed IHT must fail 401.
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
const { IdentityHandoff } = await import('/workspace/apps/backend/src/models/identityHandoff.model.js');
const { TelegramUpdateLog } = await import('/workspace/apps/backend/src/models/telegramUpdateLog.model.js');
const { rebuildIhtFromRecord } = await import('/workspace/apps/backend/src/services/iht.service.js');
const webhookRouter = (await import('/workspace/apps/backend/src/routes/telegramWebhook.routes.js')).default;
const ihsRouter = (await import('/workspace/apps/backend/src/routes/telegramIhs.routes.js')).default;

await mongoose.connect('mongodb://127.0.0.1:27017/e2e_asset_lookup_probe');

// seed
await Promise.all([Branch.deleteMany({}), User.deleteMany({}), Asset.deleteMany({}), IdentityHandoff.deleteMany({}), TelegramUpdateLog.deleteMany({})]);
const branch = await Branch.create({ name: 'Probe Branch', code: 'PB1' });
const user = await User.create({
    name: 'Probe Tech', username: 'probe.tech', email: 'probe.tech@probe.test', password: 'x',
    role: 'technician', branchId: branch._id, telegramId: '987654', status: 'Active'
});
const asset = await Asset.create({
    name: 'Projector Utama', alias: 'PROJ-A1', model: 'XJ1000',
    category: 'AV Equipment', serial: 'PRJ-001', branchId: branch._id, status: 'active', value: 10000000
});
console.log('seeded user', user._id, 'asset', asset._id);

// express app with rawBody capture, real routers at /api/v1
const app = express();
app.use(express.json({
    verify: (req: any, _res: any, buf: Buffer) => { req.rawBody = buf; }
}));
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
        headers: {
            'content-type': 'application/json',
            'x-hermes-signature': signature,
            'x-hermes-timestamp': ts,
            'x-hermes-nonce': nonce
        },
        body: raw
    });
    return { status: res.status, body: await res.json() };
}

// 1) Telegram webhook: user 987654 sends "/asset lookup projector"
const webhookUpdate = {
    update_id: 424242,
    message: {
        message_id: 777,
        chat: { id: 555, first_name: 'Probe' },
        from: { id: 987654, is_bot: false, first_name: 'Probe' },
        text: '/asset lookup projector'
    }
};
const whRes = await fetch(`${base}/api/v1/telegram/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': process.env.TELEGRAM_WEBHOOK_SECRET! },
    body: JSON.stringify(webhookUpdate)
});
const whBody = await whRes.json();
console.log('webhook:', whRes.status, JSON.stringify(whBody).slice(0, 200));
if (whRes.status !== 200) { console.error('WEBHOOK FAILED'); process.exit(1); }

const handoff = await IdentityHandoff.findOne({ updateId: 424242 });
if (!handoff || handoff.status !== 'issued') { console.error('IHT not issued:', handoff); process.exit(1); }
console.log('IHT issued: jti', handoff.jti, 'action', handoff.allowedAction, 'purpose', handoff.purpose);

// 2) Present IHT at /telegram/action (same signing service the delivery path uses)
//    verifyIhs expects `normalizedPayload` (the §2.3-normalized update), not `payload`.
const normalizedForAction = {
    kind: 'message' as const,
    text: '/asset lookup projector',
    caption: null,
    entities: null,
    parse_mode: null,
    command: '/asset',
    args: 'asset lookup projector',
    mediaFileId: null,
    messageId: 777,
    chatId: '555'
};
const ihs = rebuildIhtFromRecord(handoff as any);
if (!ihs) { console.error('rebuildIhtFromRecord returned null'); process.exit(1); }
const actRes = await hermesHmacFetch('POST', '/telegram/action', {
    ihs,
    action: 'asset.lookup',
    normalizedPayload: normalizedForAction,
    payload: { query: 'projector' }
});
console.log('action:', actRes.status, JSON.stringify(actRes.body).slice(0, 400));
const ok = actRes.status === 200
    && actRes.body.success === true
    && actRes.body.action === 'asset.lookup'
    && Array.isArray(actRes.body.result)
    && actRes.body.result.length === 1
    && actRes.body.result[0].serial === 'PRJ-001'
    && actRes.body.result[0].name === 'Projector Utama';
console.log(ok ? 'E2E asset.lookup PASS' : 'E2E asset.lookup FAIL');

// 3) replay: same consumed IHT must be rejected
const replayRes = await hermesHmacFetch('POST', '/telegram/action', {
    ihs,
    normalizedPayload: normalizedForAction,
    payload: { query: 'projector' }
});
console.log('replay:', replayRes.status, JSON.stringify(replayRes.body).slice(0, 200));
const consumed = await IdentityHandoff.findOne({ updateId: 424242 });
const consumedOk = consumed?.status === 'consumed' && replayRes.status === 401;
console.log(consumedOk ? 'REPLAY GUARD PASS' : 'REPLAY GUARD FAIL');

server.close();
await mongoose.disconnect();
process.exit(ok && consumedOk ? 0 : 1);
