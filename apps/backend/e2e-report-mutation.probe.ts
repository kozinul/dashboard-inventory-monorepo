/**
 * E2E probe: full report.mutation path (zone-1 batch 1) —
 * webhook "/audit supply <from> <to>" -> IHT issuance (real Mongo) ->
 * rebuild IHT -> POST /telegram/action (Hermes HMAC) -> verifyIhs consume
 * -> buildMutationReport (branch-scoped supply rows, 200-row cap).
 * Negative 1: replay of the consumed IHT must fail 401.
 * Negative 2: a second IHT with a DEVIATING payload (itemType 'asset'
 * substituted for the authorized 'supply') must fail 400 ihs_payload_not_bound
 * WITHOUT consuming the IHT (IHT state stays 'issued').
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
const { Supply } = await import('/workspace/apps/backend/src/models/supply.model.js');
const { SupplyHistory } = await import('/workspace/apps/backend/src/models/supplyHistory.model.js');
const { IdentityHandoff } = await import('/workspace/apps/backend/src/models/identityHandoff.model.js');
const { TelegramUpdateLog } = await import('/workspace/apps/backend/src/models/telegramUpdateLog.model.js');
const { rebuildIhtFromRecord } = await import('/workspace/apps/backend/src/services/iht.service.js');
const webhookRouter = (await import('/workspace/apps/backend/src/routes/telegramWebhook.routes.js')).default;
const ihsRouter = (await import('/workspace/apps/backend/src/routes/telegramIhs.routes.js')).default;

await mongoose.connect('mongodb://127.0.0.1:27017/e2e_report_mutation_probe');

// seed
await Promise.all([
    Branch.deleteMany({}), User.deleteMany({}), Supply.deleteMany({}),
    SupplyHistory.deleteMany({}), IdentityHandoff.deleteMany({}), TelegramUpdateLog.deleteMany({})
]);
const branch = await Branch.create({ name: 'Probe Branch', code: 'PB1' });
const otherBranch = await Branch.create({ name: 'Other Branch', code: 'OB1' });
const user = await User.create({
    name: 'Probe Tech', username: 'probe.audit', email: 'probe.audit@probe.test', password: 'x',
    role: 'technician', branchId: branch._id, telegramId: '456789', status: 'Active'
});
const supply = await Supply.create({
    name: 'Thermal Paper', partNumber: 'TP-58', category: 'Consumable',
    quantity: 120, minimumStock: 10, branchId: branch._id
});
// One in-window row on our branch, one out-of-window, one on another branch.
await SupplyHistory.create({
    supplyId: supply._id, userId: user._id, action: 'USE', quantityChange: -5,
    notes: 'Probe in-window usage', branchId: branch._id, referenceType: 'Manual',
    createdAt: new Date('2026-12-05T08:00:00Z')
});
await SupplyHistory.create({
    supplyId: supply._id, userId: user._id, action: 'RESTOCK', quantityChange: 20,
    notes: 'Probe out-of-window restock', branchId: branch._id, referenceType: 'Manual',
    createdAt: new Date('2026-01-05T08:00:00Z')
});
const foreignSupply = await Supply.create({
    name: 'Foreign Tape', partNumber: 'FT-1', category: 'Consumable',
    quantity: 5, minimumStock: 1, branchId: otherBranch._id
});
await SupplyHistory.create({
    supplyId: foreignSupply._id, userId: user._id, action: 'USE', quantityChange: -1,
    notes: 'Cross-branch row that must NOT appear for the technician', branchId: otherBranch._id,
    referenceType: 'Manual', createdAt: new Date('2026-12-06T08:00:00Z')
});
console.log('seeded user', user._id, 'supply', supply._id);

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

const TEXT = '/audit supply 2026-12-01 2026-12-16';
// 1) webhook
const whRes = await fetch(`${base}/api/v1/telegram/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': process.env.TELEGRAM_WEBHOOK_SECRET! },
    body: JSON.stringify({
        update_id: 555001,
        message: { message_id: 888, chat: { id: 666, first_name: 'Probe' }, from: { id: 456789, is_bot: false, first_name: 'Probe' }, text: TEXT }
    })
});
console.log('webhook:', whRes.status, JSON.stringify(await whRes.json()).slice(0, 160));
if (whRes.status !== 200) { console.error('WEBHOOK FAILED'); process.exit(1); }

const handoff = await IdentityHandoff.findOne({ updateId: 555001 });
if (!handoff || handoff.status !== 'issued' || handoff.allowedAction !== 'report.mutation') {
    console.error('IHT not issued for report.mutation:', handoff?.allowedAction, handoff?.status); process.exit(1);
}
console.log('IHT issued: jti', handoff.jti, 'intent', handoff.intentHash?.slice(0, 16));

const normalized = {
    kind: 'message' as const,
    text: TEXT,
    caption: null,
    entities: null,
    parse_mode: null,
    command: '/audit',
    args: 'audit supply 2026-12-01 2026-12-16',
    mediaFileId: null,
    messageId: 888,
    chatId: '666'
};
const ihs = rebuildIhtFromRecord(handoff as any);
if (!ihs) { console.error('rebuildIhtFromRecord returned null'); process.exit(1); }

// 2) happy path
const actRes = await hermesHmacFetch('POST', '/telegram/action', {
    ihs, action: 'report.mutation', normalizedPayload: normalized,
    payload: { itemType: 'supply', from: '2026-12-01', to: '2026-12-16' }
});
console.log('action:', actRes.status, JSON.stringify(actRes.body).slice(0, 400));
const rows = actRes.body.result?.rows ?? [];
const ok = actRes.status === 200
    && actRes.body.success === true
    && actRes.body.action === 'report.mutation'
    && actRes.body.result.count === 1
    && rows.length === 1
    && rows[0].itemType === 'Supply'
    && rows[0].action === 'USE'
    && rows[0].itemName === 'Thermal Paper'
    && rows[0].quantityChange === -5
    && rows[0].notes === 'Probe in-window usage'
    && !rows.some((r: any) => r.itemName === 'Foreign Tape', 'cross-branch row leaked')
    && !rows.some((r: any) => r.notes === 'Probe out-of-window restock', 'out-of-window row leaked');
console.log(ok ? 'E2E report.mutation PASS' : 'E2E report.mutation FAIL');

// 3) deviating payload (itemType substituted): 400 pre-consume... but this
//    IHT was ALREADY consumed in step 2, so the replay guard (401) wins —
//    that is the correct R9 ordering (single consumption authority).
const replayRes = await hermesHmacFetch('POST', '/telegram/action', {
    ihs, normalizedPayload: normalized, payload: { itemType: 'asset', from: '2026-12-01', to: '2026-12-16' }
});
console.log('replay (deviating payload):', replayRes.status, JSON.stringify(replayRes.body).slice(0, 160));
const replayOk = replayRes.status === 401;

// 4) fresh IHT with a deviating payload: must 400 WITHOUT consuming.
const wh2 = await fetch(`${base}/api/v1/telegram/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': process.env.TELEGRAM_WEBHOOK_SECRET! },
    body: JSON.stringify({
        update_id: 555002,
        message: { message_id: 889, chat: { id: 666, first_name: 'Probe' }, from: { id: 456789, is_bot: false, first_name: 'Probe' }, text: TEXT }
    })
});
const handoff2 = await IdentityHandoff.findOne({ updateId: 555002 });
const ihs2 = handoff2 ? rebuildIhtFromRecord(handoff2 as any) : null;
let notBoundOk = false;
if (ihs2) {
    // The second update's normalized content (messageId 889) — the IHT's
    // messageHash is bound to it.
    const normalized2 = { ...normalized, messageId: 889 };
    const deviateRes = await hermesHmacFetch('POST', '/telegram/action', {
        ihs: ihs2, action: 'report.mutation', normalizedPayload: normalized2,
        payload: { itemType: 'asset', from: '2026-12-01', to: '2026-12-16' }
    });
    const stateAfter = (await IdentityHandoff.findOne({ updateId: 555002 }))?.status;
    console.log('deviating payload:', deviateRes.status, JSON.stringify(deviateRes.body).slice(0, 160), '| IHT state after:', stateAfter);
    notBoundOk = deviateRes.status === 400
        && deviateRes.body.error === 'ihs_payload_not_bound'
        && stateAfter === 'issued';
}
console.log(notBoundOk ? 'PAYLOAD RE-BINDING PASS (deviation rejected, IHT unspent)' : 'PAYLOAD RE-BINDING FAIL');

server.close();
await mongoose.disconnect();
process.exit(ok && replayOk && notBoundOk ? 0 : 1);
