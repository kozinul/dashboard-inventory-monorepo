# Phase 1B B2 — Identity Handoff Token (IHT) Design

**Revision 2.1 — R9 (B2 final correction, design amendment only).** R8 design review approved the design (design only; implementation of B2 not yet authorized). R9 design-review corrections applied, design only: (A) replace the partial-unique `updateId` index with a **permanent unique index `{ updateId: 1 }`** plus deterministic, read-only reconciliation of historical duplicates (§4.5, §4.2, §9.3, §16 AC-3); (B) **monotonic `deliveryAttempts`** — the counter records HTTP delivery attempts that *started*, reserved atomically before every outbound request, crash-monotonic (§3.1, §4.2, §4.7, §16 AC-4). Supersedes Revision 1 of this document. See §15 Revision Notes (R9) and §16 Implementation Acceptance Criteria.

## 0. Scope and Status

**Mode:** Design only — read-only — no implementation.
**Deliverable:** `docs/PHASE_1B_B2_IHT_DESIGN.md`.
**Prerequisite:** B1 Independent Telegram Webhook Ingress accepted at working-tree level.

B2 introduces the **Identity Handoff Token (IHT)**, a backend-signed, short-lived credential that proves an Inventory action request was triggered by a specific verified Telegram update. The IHT is issued by the Inventory Backend Ingress and validated by a single dedicated IHT validation middleware. It is **not** an authorization token; it is a transport of verified identity evidence only.

Key architectural invariants of this revision:

1. **Single consumption authority.** Exactly one middleware (`verifyIhs`) performs IHT signature verification, binding validation, and atomic consumption. No endpoint may consume an IHT outside this middleware.
2. **All validation before consumption.** Signature, issuer, audience, time bounds, record binding, payload hash, and identity/updateKind binding are validated **before** the atomic `issued → consumed` transition. A validation failure never spends a still-valid IHT.
3. **One IHT, one handoff, one endpoint.** An IHT is consumed by exactly one of `/telegram/action`, `/telegram/session/assert`, or `/telegram/pairing/link` — whichever presents it first to `verifyIhs`. The consumed record carries an `endpoint` field so the other two endpoints can detect and reject a replay of the same `jti` against a different surface.
4. **Hermes is the sole transport.** The backend delivers the IHT and its bound message content to Hermes over an authenticated internal channel. The IHT is never sent to a Telegram user and is never exposed in the Telegram webhook HTTP response.
5. **OperationLedger distinguishes identifiers** (`jti` vs `operationId` vs `stepId`), uses a **pre-write ledger entry**, and treats ambiguous post-write crash states as **manual review** — never automatic re-execution of a business write.

---

## 1. B1 Audit Summary

### 1.1 Implemented Components (Verified)

| Component | File | Responsibility | Status |
|---|---|---|---|
| Webhook route | `apps/backend/src/routes/telegramWebhook.routes.ts` | `POST /api/v1/telegram/webhook` | Implemented |
| Webhook controller | `apps/backend/src/controllers/telegramWebhook.controller.ts` | Secret token check, `update_id` validation, identity extraction, `TelegramUpdateLog` insert | Implemented |
| Update log model | `apps/backend/src/models/telegramUpdateLog.model.ts` | `updateId` unique index, optional `telegramId`/`chatId`/`messageId`, no TTL index | Implemented |
| Raw body capture | `apps/backend/src/index.ts:24` | `express.json({ verify })` stores `rawBody` buffer for HMAC | Implemented |
| Environment variables | `TELEGRAM_WEBHOOK_SECRET` | Telegram secret token | Required at runtime |

### 1.2 Gap Analysis for B2

The current B1 controller:
1. **Does not issue an IHT.** It records the update and returns a 200 response to Telegram with no handoff credential.
2. **Does not compute `messageHash`.** No normalized hash of the Telegram text payload is stored or bound to the update.
3. **Lacks IHT registry.** There is no `IdentityHandoff` model or `jti` registry for one-time consumption tracking.
4. **No handoff transport to Hermes.** No internal channel exists to deliver an IHT and its bound message to Hermes.
5. **No action endpoint.** No `POST /api/v1/telegram/action` (or equivalent) exists that validates an IHT.
6. **No IHT signature secret.** `TELEGRAM_HANDOFF_SECRET` is not yet part of the deployment contract.

B2 closes these gaps without modifying B1's deduplication behavior. The only B1 contract change is the **extension of the `TelegramUpdateLog.status` enum** (see §4.1).

---

## 2. IHT Design

### 2.1 Token Format

The IHT is a **JWT (HS256)** signed with `TELEGRAM_HANDOFF_SECRET`. HS256 is chosen because the Inventory Backend both issues and verifies the token; no cross-service public-key distribution is required.

```
IHT = JWT {
  header: { alg: "HS256", typ: "JWT" }
  payload: claims
  signature: HMAC-SHA256(header.payload, TELEGRAM_HANDOFF_SECRET)
}
```

### 2.2 Required Claims

| Claim | Value | Source / Constraint |
|---|---|---|
| `iss` | `inventory-backend-ingress` | Fixed string |
| `aud` | `inventory-backend-action` | Fixed string |
| `sub` | Verified `telegramId` | `body.callback_query.from.id` or `body.message.from.id` / `body.edited_message.from.id` from the verified Telegram update |
| `jti` | Unique UUIDv4 or random 32-byte hex | Generated at issuance; one-time use |
| `iat` | Unix timestamp (seconds) | Issuance time |
| `exp` | Unix timestamp (seconds) | `iat + 30` maximum; IHT TTL is capped at 30 seconds |
| `updateId` | Telegram `update_id` | From verified update |
| `chatId` | Telegram `chat.id` | From verified update or `callback_query.message.chat.id` |
| `messageId` | Telegram `message_id` | From verified update or `callback_query.message.message_id`; **never** `callback_query.id` |
| `messageHash` | SHA-256 hex of normalized Telegram message content | `sha256(normalized_payload)` |
| `updateKind` | `"message"` | `"edited_message"` or `"callback_query"` | Identifies which Telegram update type issued the IHT (custom claim, see §9.8) |
| `allowedAction` | Registry entry `action` (e.g., `asset.lookup`); **null** for zone 3/4 free-text IHTs | Command Registry (§2.5) |
| `intentHash` | `sha256("v1\|" + registryKey + "\|" + canonicalPayloadJson)`; **null** for zone 3/4 | §2.5 |
| `purpose` | `"action"` \| `"session"` \| `"pairing"` | Zone of the issuing IHT (§2.5); the presenting endpoint must match |

### 2.3 Message Normalization for `messageHash`

`messageHash` is computed over a **deterministic JSON normalization** of the Telegram message payload relevant to the action:

```typescript
function computeMessageHash(update: TelegramUpdate): string {
  let normalized: string;

  if (update.kind === 'callback_query') {
    const cq = update.callback_query;
    normalized = JSON.stringify({
      data: cq.data ?? null,
      messageId: cq.message?.message_id,
      chatId: cq.message?.chat?.id
    });
  } else {
    const msg = update.message ?? update.edited_message;
    normalized = JSON.stringify({
      text: msg.text ?? null,
      caption: msg.caption ?? null,
      entities: msg.entities ?? null,
      parse_mode: msg.parse_mode ?? null,
      command: msg.text?.startsWith('/') ? msg.text.split(' ')[0] : null,
      args: msg.text?.startsWith('/') ? msg.text.substring(1) : null,
      messageId: msg.message_id,
      chatId: msg.chat.id
    });
  }

  return crypto.createHash('sha256').update(normalized).digest('hex');
}
```

The normalization is defined in B2 and **must not be changed** after issuance; any change invalidates all previously issued IHTs because `messageHash` will no longer match.

### 2.4 Issuance Flow (Within B1 Ingress)

After `TelegramUpdateLog.create` succeeds for a verified update:

1. Compute `jti` (UUIDv4 or `crypto.randomBytes(16).toString('hex')`).
2. Compute `messageHash` per §2.3.
3. Assemble claims per §2.2 with `iat = Math.floor(Date.now() / 1000)` and `exp = iat + 30`.
4. Sign the JWT with `TELEGRAM_HANDOFF_SECRET`.
5. Persist an `IdentityHandoff` document (§4.2) in MongoDB:
   - `jti`, `updateId`, `telegramId`, `chatId`, `messageId`, `messageHash`, `status: 'issued'`, `issuedAt`, `expiresAt`.
6. Mark the corresponding `TelegramUpdateLog` document `status = 'issued'` (atomic update by `updateId`); `normalizedContent` was persisted at `TelegramUpdateLog.create` (status `'received'`) to support deferred issuance after crash (§4.7).
7. Enqueue a **handoff delivery job** (§3.1): the IHT plus its bound normalized message content are delivered to Hermes over the authenticated internal transport. The IHT is **never** sent to a Telegram user, and the webhook HTTP response to Telegram remains `{ success: true }` as in B1.

**Important:** The IHT must not appear in the Telegram webhook HTTP response or in any Telegram bot message. Delivery is exclusively to Hermes via the transport defined in §3.1.

**Prerequisite for crash recovery (R8, declared not implemented):** the `TelegramUpdateLog` document stores `normalizedContent` — the deterministic normalized object of §2.3, bounded ≤ ~5 KB by the §9.7 text limit — at `status = 'received'`. This makes deferred IHT issuance after a crash (§4.7) deterministic: `messageHash` / `intentHash` / registry matching are recomputed from backend storage, without requiring the original Telegram payload or any Telegram re-delivery.

### 2.5 Command Registry and Four Zones (R8)

The **Command Registry** is a frozen, deterministic table owned by the backend: exact message / command / `callback_data` grammar → registry entry.

```json
{ "registryKey": "/asset lookup", "zone": 1, "action": "asset.lookup", "purpose": "action",
  "canonicalPayloadTemplate": "{ \"query\": \"$1\" }" }
{ "registryKey": "pairing_command", "zone": 2, "action": null, "purpose": "pairing" }
{ "registryKey": "conversational_free_text", "zone": 3, "action": null, "purpose": "session" }
```

Zone classification (matching is exact, per entry, case-sensitive after trim; a message matches **at most one** zone 1 entry, otherwise it is zone 3):

- **Zone 1 — recognized command.** Registry entry with a non-null `action`. IHT claims: `allowedAction` = entry action, `intentHash` = `sha256("v1|" + registryKey + "|" + canonicalPayloadJson)` (payload rendered through the entry's `canonicalPayloadTemplate`, keys sorted, no whitespace), `purpose` = `"action"`.
- **Zone 2 — pairing.** Pairing command grammar. `purpose` = `"pairing"`, `allowedAction` = null. Consumable only at `/telegram/pairing/link` (§3.3 step 6).
- **Zone 3 — free text.** No registry match → conversational intent. `purpose` = `"session"`, `allowedAction` = null, `intentHash` = null. The IHT can only be used at `/telegram/session/assert`. **A zone 3 IHT can never produce a business action**: `/telegram/action` rejects it (403 `ihs_action_not_allowed` / `ihs_purpose_mismatch`, IHT unspent).
- **Zone 4 — business action execution.** The endpoint that runs business writes. A business write happens only for a zone 1 IHT whose `allowedAction` + `intentHash` match the request (§3.3 step 6).

**Natural-language action is OUT OF SCOPE for B2 (§9.9).** Natural-language interpretation happens on the Hermes side for UX only; it never grants Hermes the authority to pick a business action. The backend remains the sole action selector, via IHT claims over backend-verified messages. If NL→action enters scope in a later phase, it requires an additional backend-side validation mechanism (backend-owned intent mapping, with the same `allowedAction` / `intentHash` binding — only the mapper source changes). This preserves the invariant "backend selects the action from a verified message; Hermes is only the carrier."

---

## 3. IHT Transport, Validation and Consumption

### 3.1 Backend → Hermes Transport (Concrete Design)

The backend is the IHT issuer; Hermes is the IHT consumer. The IHT travels over an **authenticated internal HTTP channel** owned by the existing Stage 1A service-to-service contract:

- **Channel:** `POST` to a dedicated Hermes ingest endpoint (e.g., `POST /internal/telegram/handoff` on the Hermes Gateway), called **synchronously** by the backend immediately after issuance. Hermes already authenticates every backend request with `verifyHermesHMAC` (`HERMES_HMAC_SECRET`, timestamp, nonce, raw-body hash) — B2 reuses exactly this mechanism; no new transport credential is introduced.
- **Payload (JSON):**
  ```json
  {
    "ihs": "<jwt>",
    "normalizedPayload": { ... the same normalized object hashed in §2.3 ... },
    "deliveryId": "<uuid — one per delivery attempt, stable across retries>",
    "attempt": 1,
    "issuedAt": 1780000000,
    "expiresAt": 1780000030
  }
  ```
  `normalizedPayload` is included so Hermes can process and echo the exact message content that is bound to the IHT, without having to re-parse Telegram fields; any divergence invalidates the later backend `messageHash` check.

- **Authentication:** `X-Hermes-Signature` / `X-Hermes-Timestamp` / `X-Hermes-Nonce` computed over the raw body with `HERMES_HMAC_SECRET` (the existing `verifyHermesHMAC` contract). Note the direction: this call authenticates **backend → Hermes**, which is why it uses the shared service secret, not the Telegram secret.
- **Retry policy (backend side):**
  - Delivery is attempted with the same `deliveryId` (stable UUID per issued IHT, **persisted in the `IdentityHandoff` record at issuance** — §4.2), `attempt` counter incremented. After a backend crash, the §4.7 crash-resume path continues with the *same* `deliveryId` and `attempt = deliveryAttempts + 1` — no new UUID is minted, so Hermes dedup remains intact across crashes.
  - **Monotonic `deliveryAttempts` (R9):** `deliveryAttempts` counts the number of HTTP delivery attempts that **started** — it is a persisted, ever-non-decreasing counter on the `IdentityHandoff` record. Before **every** outbound HTTP request, the backend reserves the next attempt number with a single-document atomic increment: `IdentityHandoff.updateOne({ jti }, { $inc: { deliveryAttempts: 1 } })`; the reserved number is read back from the same update (`$inc` + return-document, or a read-after-increment on the single record — single-document, safe on standalone MongoDB). The outbound request then carries `attempt = deliveryAttempts` (the freshly reserved value). **If the process crashes after the reservation but before the HTTP request is sent, the attempt still counts:** the persisted counter already reflects it, so a resumed delivery continues from the next number — attempt numbers never repeat across a crash, and Hermes (which dedupes on `deliveryId`, §3.1) is unaffected because the `deliveryId` is unchanged. `deliveryId` and IHT `jti` are **never** changed by retries, resume, or crashes. The reservation step is the single-writer guard point for the counter — see §4.5a for concurrent delivery workers.
  - Exponential backoff: 500 ms, 1 s, 2 s, then stop. Total retry budget **20 seconds** — the IHT expires at 30 seconds, so delivery after expiry is pointless.
  - Retries are idempotent for Hermes: it deduplicates on `deliveryId` (see below). Hermes-side persistent deduplication on `deliveryId` remains **mandatory** (§3.1, §8.4): a persisted attempt counter on the backend is not a substitute for Hermes keeping its own dedup state, because two backend processes (or a restart) can both observe the same persisted counter snapshot.
  - If all attempts fail or the IHT is near expiry, the `IdentityHandoff` record stays `issued` (it simply expires later); `TelegramUpdateLog.status` remains `issued`. **The user is told via a Telegram bot reply that the command could not be routed and must be repeated** — the bot message contains only a human-readable status, never the IHT. Re-sending the command generates a new update, a new IHT.
- **Acknowledgment (Hermes side):** Hermes answers `200 { "accepted": true }` once it has persisted the handoff locally. No 2xx other than 200-accepted is treated as success.
- **Duplicate delivery handling:**
  - Hermes deduplicates on `deliveryId`: a repeated delivery with the same `deliveryId` is acknowledged again with `200 accepted` and **not** reprocessed.
  - A later delivery carrying a *new* `deliveryId` but the *same* `jti` is a duplicate handoff; Hermes keeps only the first and ignores the rest, because the IHT itself is one-time on the backend (see §3.3). Duplicate IHTs can never both succeed because backend consumption is atomic on `jti`.
- **Why not Telegram `sendMessage`:** the IHT is a backend credential, not a Telegram user artifact. Routing it through Telegram would expose the token to Telegram infrastructure and to the user's device, enlarge the interception window beyond the internal network, and conflate the bot's conversational role with the identity handoff. The internal channel is the only supported path.

### 3.2 Single Consumption Authority — `verifyIhs` Middleware

Exactly one component performs IHT validation and consumption: the `verifyIhs` middleware. It is mounted on **all three** IHT-accepting endpoints:

- `POST /api/v1/telegram/action`
- `POST /api/v1/telegram/session/assert`
- `POST /api/v1/telegram/pairing/link`

No endpoint, controller, or utility may read, verify, or consume an IHT outside `verifyIhs`. After `verifyIhs` runs, the resolved handoff context is available as `req.ihs = { handoff, user, normalizedPayload }`; endpoints only read this context. This makes "one IHT consumed by multiple endpoints" structurally impossible: each presentation of a `jti` enters the same atomic gate, and the gate records which endpoint consumed it.

**Conflict resolution between the three endpoints:** there is no priority order — **first valid presentation wins**. Whichever endpoint receives the IHT first and passes all pre-consumption validations atomically consumes it and stamps `IdentityHandoff.endpoint` (e.g., `action` | `session_assert` | `pairing_link`). Later presentations of the same `jti` to any endpoint are rejected with reason `already_consumed:<endpoint>` (401). A pairing link therefore cannot be completed with an IHT that was already consumed by an action call, and vice versa. This is the intended semantics: one verified Telegram update authorizes exactly one handoff intent.

**Post-handoff processing per endpoint** (all after successful consumption):

- **`/telegram/action`:** resolve the linked `User`, run RBAC / branch / permission checks for the requested `action` + `payload`, then execute the business operation under the OperationLedger protocol (§5).
- **`/telegram/session/assert`:** resolve the linked `User`, verify active status, then issue the 60-second session assertion (design: `docs/PHASE_1B_SESSION_ASSERTION_DESIGN.md`) with `sub` = resolved `User._id`. The assertion registry (`TelegramSession`) tracks its **own** `jti`, distinct from the IHT `jti`.
- **`/telegram/pairing/link`:** resolve the linked `User` candidate via the pairing token hash presented alongside the IHT; bind `telegramId` (from the consumed IHT `sub` claim) to the matched user atomically; unset pairing fields. The `telegramId` is **never** taken from the request body.

### 3.3 Validation Sequence — All Checks Before Consumption

`verifyIhs` runs in strict order. Steps 1–6 are **read-only** with respect to the `IdentityHandoff` record; only step 7 mutates it. Any failure in steps 1–6 returns the IHT unspent (status stays `issued`), so a client can correct a bad request and retry within the 30-second window.

1. **Signature verification.** HS256 check with `TELEGRAM_HANDOFF_SECRET`; reject on mismatch (401, `invalid_signature`).
2. **Issuer / audience.** `iss === 'inventory-backend-ingress'`, `aud === 'inventory-backend-action'` (401, `wrong_issuer_audience`).
3. **Time bounds.** `exp > now`; `iat <= now`; `exp - iat <= 30` (401, `ihs_expired` / `ihs_future_issued` / `ihs_ttl_exceeded`).
4. **Record lookup (read).** Fetch `IdentityHandoff` by `jti`. Missing → 401 `unknown_jti`; `status = 'revoked'` → 401 `ihs_revoked`; `status = 'consumed'` → 401 `already_consumed:<endpoint>` (the recorded endpoint is included so operators see where it was spent); `expiresAt <= now` → 401 `ihs_expired`.
5. **Claim ↔ record binding.** `handoff.telegramId == IHT.sub`; `handoff.updateId == IHT.updateId`; `handoff.chatId == IHT.chatId` (when present); `handoff.messageId == IHT.messageId` (when present); `handoff.messageHash == IHT.messageHash` (403, `binding_mismatch` — logged as a high-severity integrity event).
6. **Payload hash + identity + updateKind pre-consumption checks.**
   - Recompute `sha256(normalized request payload)` per §2.3 and compare with `IHT.messageHash` **and** `handoff.messageHash` (both must agree) (403, `message_hash_mismatch`).
   - Verify `updateKind` against the endpoint's expected kinds: `/telegram/action` accepts all three; `/telegram/pairing/link` accepts only `message` or `callback_query` whose `callback_data` is the pairing command; `/telegram/session/assert` accepts all three (403, `unexpected_update_kind`).
   - **Purpose + action binding (R8, §2.5):** `IHT.purpose` must match the endpoint class — `action` → `/telegram/action`, `session` → `/telegram/session/assert`, `pairing` → `/telegram/pairing/link`; mismatch → 403 `ihs_purpose_mismatch`, IHT **not** consumed. At `/telegram/action` additionally: `IHT.allowedAction` must be non-null and equal to the request `action` (else 403 `ihs_action_not_allowed`), and `IHT.intentHash` must equal `sha256("v1|" + registryKey + "|" + canonicalPayloadJson)` recomputed from the request payload through the registry entry (else 403 `ihs_intent_mismatch`). A zone 3 (free-text) IHT has `allowedAction = null` and can never pass this step — it is usable only at `/telegram/session/assert`.
   - Resolve the linked `User`: `User.findOne({ telegramId: handoff.telegramId, isActive: true, status: 'Active' })` (403, `no_linked_active_user`).
7. **Atomic consumption gate (last step, the only mutation).**
   ```typescript
   const consumed = await IdentityHandoff.findOneAndUpdate(
     { jti, status: 'issued', expiresAt: { $gt: now } },
     { $set: { status: 'consumed', consumedAt: now, endpoint } },
     { new: true }
   );
   ```
   `null` result → 401 `consumption_race_lost` (a concurrent request consumed it first). This step can only fail by race or expiry — never by a validation error, because all validation completed before it.

8. **Attach context.** `req.ihs = { handoff: consumed, user, normalizedPayload }`; proceed to endpoint logic and RBAC.

### 3.4 Failure Handling (Revised)

| Failure | Stage | HTTP | IHT state after failure | Audit |
|---|---|---|---|---|
| Invalid signature | 1 | 401 | unchanged (`issued`) | `ihs_validation_failed:invalid_signature` |
| Wrong `iss`/`aud` | 2 | 401 | unchanged | `ihs_validation_failed:wrong_issuer_audience` |
| Expired / future / TTL-exceeded | 3 | 401 | unchanged (expired by clock) | `ihs_validation_failed:ihs_expired` |
| Unknown `jti` | 4 | 401 | n/a | `ihs_validation_failed:unknown_jti` |
| Record `revoked` | 4 | 401 | terminal | `ihs_validation_failed:ihs_revoked` |
| Record `consumed` (replay or cross-endpoint) | 4 | 401 | terminal, includes `endpoint` | `ihs_validation_failed:already_consumed:<endpoint>` |
| Claim/record binding mismatch | 5 | 403 | unchanged | high-severity `ihs_binding_mismatch` |
| Payload hash mismatch | 6 | 403 | **unchanged — IHT NOT consumed** | high-severity `ihs_message_hash_mismatch` |
| `updateKind` not allowed for endpoint | 6 | 403 | unchanged | `ihs_unexpected_update_kind` |
| Purpose mismatch (IHT `purpose` ≠ endpoint class) | 6 | 403 | unchanged | `ihs_purpose_mismatch` |
| `allowedAction` null / ≠ request action (zone 3 IHT at `/action`) | 6 | 403 | **unchanged — IHT NOT consumed** | `ihs_action_not_allowed` |
| `intentHash` mismatch | 6 | 403 | **unchanged — IHT NOT consumed** | `ihs_intent_mismatch` |
| No linked active user | 6 | 403 | unchanged | `ihs_no_linked_active_user` |
| Concurrent consumption race | 7 | 401 | `consumed` by winner | `ihs_consumption_race_lost` |
| MongoDB unavailable | 4/7 | 500 | unchanged, fail-closed | `ihs_validation_failed:db_unavailable` |

**Invariant: a validation failure never consumes a still-valid IHT.** Consumption is the final gate (§3.3 step 7) and is only reached after every pre-check passes.

---

## 4. Data Model and Lifecycle

### 4.1 `TelegramUpdateLog` (B1 Existing — Enum Extension Declared for B2)

Current B1 schema (unchanged today):
- `updateId` (unique, indexed)
- `telegramId`, `chatId`, `messageId`
- `status` enum: `received`, `processed`, `duplicate`
- `receivedAt`

**B2 declares (does not implement) additional fields:**
- `normalizedContent` — the deterministic normalized payload object of §2.3 (bounded ≤ ~5 KB by §9.7), stored at `status = 'received'`. Prerequisite for deterministic deferred IHT issuance after crash (§4.7) without any dependency on Telegram re-delivery.

**B2 declares (does not implement) an enum extension** of `status` to:
`received` | `issued` | `duplicate` | `failed` | `processed`

| Status | Meaning |
|---|---|
| `received` | Update logged, not yet processed into IHT |
| `issued` | IHT issued for this `updateId`; `jti` recorded in `IdentityHandoff` |
| `duplicate` | Telegram resubmitted the same `update_id`; B1 deduplication dropped it |
| `failed` | IHT issuance or handoff delivery failed permanently; update not consumable |
| `processed` | Handoff fully completed (action executed, session asserted, or pairing linked) |

**Deferred issuance (R8, §4.7):** `received` can transition to `issued` *outside the ingress request* — the reconciler's deferred issuance path when a crash left a `received` log without an `IdentityHandoff` record. No other transition out of `received` exists; terminal `failed` (e.g., `expired_before_delivery`) is set from `issued`, never from `received`.

B1 records remain valid under the extended enum (old documents keep old statuses). **No TTL index is added to `TelegramUpdateLog`** — B1's permanent-audit behavior is preserved; replay protection remains the unique `updateId` index plus explicit status transitions.

### 4.2 `IdentityHandoff` (New — B2 Design)

```typescript
const identityHandoffSchema = new mongoose.Schema({
  jti: { type: String, required: true, unique: true, index: true },
  updateId: { type: Number, required: true, index: true },
  telegramId: { type: String, required: true, index: true },
  chatId: { type: String, required: false },
  messageId: { type: Number, required: false },
  messageHash: { type: String, required: true },
  updateKind: { type: String, required: true, enum: ['message', 'edited_message', 'callback_query'] },
  purpose: { type: String, required: true, enum: ['action', 'session', 'pairing'] },
  allowedAction: { type: String, required: false },
  intentHash: { type: String, required: false },
  status: {
    type: String,
    enum: ['issued', 'consumed', 'revoked', 'expired'],
    default: 'issued'
  },
  endpoint: { type: String, required: false, enum: ['action', 'session_assert', 'pairing_link'] },
  deliveryId: { type: String, required: false },
  deliveryAttempts: { type: Number, default: 0 },
  deliveryState: { type: String, enum: ['pending', 'delivered', 'failed'], default: 'pending' },
  issuedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
  consumedAt: { type: Date, required: false },
  revokeReason: { type: String, required: false }
});

// No TTL index on expiresAt. Expired records are swept per §9.6 and never auto-deleted.
identityHandoffSchema.index({ status: 1, expiresAt: 1 });
```

**Indexes required by B2 (declared, not created in this design pass):**
- `jti` — unique (enforces one record per IHT; one-time consumption).
- `updateId` — **permanent unique index `{ updateId: 1 }`, no partial filter (R9, §4.5).** Exactly one `IdentityHandoff` document ever exists per Telegram `updateId`. The R8 partial-unique design (filter `{ status: 'issued' }`) is withdrawn: a partial filter only constrains records in `issued` state, so historical duplicates in other states (`consumed`, `expired`, `revoked`) are legal and undetectable; the unique-index creation itself races on pre-existing duplicates (§4.5). Under the permanent unique index, **duplicate `updateId` records observed in existing data are historical and read-only** — the system never deletes or rewrites them (§4.5 reconciliation policy). Index creation is a **production migration** requiring separate approval (§4.5.3); this design pass creates nothing. Standalone-MongoDB compatibility: unique indexes are fully supported on standalone; no replica-set feature is required. E11000 handling: insertion failures are caught, logged `failed`, and never surface as 5xx to Telegram or Hermes (§4.5.2).
- `{ status: 1, expiresAt: 1 }` — supports the expired-record sweeper (§9.6).
- `endpoint` — no index required (small enum, filtered with other predicates).

**Key properties:**
- `jti` unique → one-time consumption atomically enforced by MongoDB single-document atomicity.
- `updateId` (permanent unique index, R9) → **exactly one IHT record ever per Telegram update**, in any status; concurrent issuance for the same `updateId` fails closed on E11000 (§4.5, §4.7).
- `purpose` / `allowedAction` / `intentHash` → mirror the IHT claims (§2.5) so `verifyIhs` can cross-check token claims against the issued record (a forged or substituted claim fails binding at §3.3 step 5/6).
- No TTL index → records are never automatically deleted; replay and audit integrity preserved indefinitely.
- `endpoint` → records where the IHT was spent, making cross-endpoint replays diagnosable.
- `deliveryState` / `deliveryAttempts` / `deliveryId` → track the §3.1 transport without storing the IHT itself. `deliveryId` is minted **once at issuance** and persists across crash-resume (§4.7 Query B).

### 4.3 Status Transitions for `IdentityHandoff`

```
issued
  ├──▶ consumed  (verifyIhs gate passed; endpoint recorded; terminal)
  ├──▶ revoked   (administrative revocation, user unlink, or user deactivation; terminal)
  └──▶ expired   (expiresAt <= now; set lazily by verifyIhs or by the §9.6 sweeper; terminal)
```

- `consumed` is terminal; the IHT can never be re-used, and no other endpoint may act on it.
- `revoked` is terminal; set by pairing unlink, user deactivation, or security incident response.
- `expired` is terminal for usage; validation always checks `expiresAt <= now` explicitly, never document absence.

### 4.4 Atomic One-Time Consumption

Because standalone MongoDB has **no multi-document ACID transactions**, B2 relies on:
1. **Single-document atomic update** on `IdentityHandoff` (§3.3 step 7).
2. **Unique `jti` index** to prevent duplicate records.
3. **No cross-collection transaction.** The `TelegramUpdateLog` status update and the `IdentityHandoff` consumption are separate documents. If `IdentityHandoff` is consumed but the log status update fails, the IHT is safely spent; the log record stays `issued`, which is an audit anomaly resolved by the §5.4 reconciliation job (which **never** re-executes business writes).

### 4.5 Concurrency Handling (R9 — Permanent Unique `updateId`)

- Two concurrent presentations of the same `jti` (same or different endpoint): exactly one wins the atomic gate (§3.3 step 7); the loser gets `null` and returns 401 `consumption_race_lost`. No double consumption is possible.
- Two insertions for the same `updateId` — **in any status**: prevented by the permanent unique index `{ updateId: 1 }` (§4.2). The first insertion wins; every later attempt (concurrent ingress, deferred issuance, or crash-resume) fails with E11000 and is logged `failed` in `TelegramUpdateLog` (§4.5.2). This is strictly stronger than the R8 partial-unique filter: re-issuance for an *already terminal* `updateId` is now also blocked, which is the correct replay posture — a terminal `updateId` is never re-authorizable; only a *new* `updateId` from Telegram starts a fresh lifecycle.

#### 4.5.1 Historical duplicate inventory and deterministic reconciliation

The design **does not assume production data is duplicate-free.** If any existing `IdentityHandoff` documents (or other pre-existing duplicates discovered during migration) carry a repeated `updateId`, the reconciliation policy is deterministic, read-only, and never destroys audit history:

1. **Detection (read-only).** Before index creation (§4.5.3), enumerate `updateId` values with count > 1 via an aggregation (`$group` by `updateId`, `$match` count > 1). The result is the historical-duplicate inventory.
2. **No deletion. No rewrite. No deduplication of existing data.** Duplicates are *kept* as audit history. The system never runs `deleteMany`, `updateOne` on `updateId`, or any mutation of existing duplicate records to "fix" them.
3. **Index creation proceeds only after the precondition is satisfied** (§4.5.3) — i.e., the production migration decision has explicitly approved how pre-existing duplicates are treated *as data* (retained as historical records is the default position of this design). The unique index itself enforces the constraint on **new** writes from that moment; pre-existing duplicates remain as historical, read-only records and are flagged in the migration report.
4. **Runtime behavior after the index exists.** All new issuance paths treat `updateId` as globally unique: any E11000 on `IdentityHandoff.insert` for `updateId` is a duplicate-detection success, not an error — the path logs `TelegramUpdateLog.status = 'failed'` with reason `duplicate_updateid_historical` when the colliding record is pre-existing, or `duplicate_updateid_concurrent` when it is a live race (§4.5.2).
5. **Dependent references.** `IdentityHandoff` is referenced by `jti` (unique, unaffected) and by `updateId` (the constrained field). Nothing in the backend, OperationLedger (§5), or Hermes transport (§3.1) holds a foreign reference *to a specific duplicate document*; correlation is always by `updateId` value. Historical duplicates therefore have **no dependent-reference breakage**: readers that resolve "the record for this `updateId`" use a deterministic winner rule — the **oldest** record by `issuedAt` (ties: lowest `_id` lexicographically) is the authoritative one for status reporting; all other records are historical evidence only. This rule is implemented read-side only; it never mutates the losers.
6. **Audit preservation.** Duplicates, the reconciliation decision, and the migration report are all retained permanently (no TTL, consistent with §4.1/§4.2 audit principles). An operator can always see that N records existed for a `updateId`, which was authoritative, and that no data was destroyed.

#### 4.5.2 E11000 handling at issuance (deterministic, fail-closed)

On `IdentityHandoff.insert`:
- E11000 on `updateId` → fail closed. `TelegramUpdateLog.status = 'failed'`, reason distinguishes historical duplicate vs concurrent race (diagnosed by a read of the existing record's `status`: terminal status with `issuedAt` older than the current window ⇒ historical; `issued` within the window ⇒ concurrent). No second record is created; no 5xx is returned to Telegram (the webhook still answers 200 `{ success: true }` as in B1 — the IHT simply is not issued).
- E11000 on `jti` (theoretically, UUID collision) → same fail-closed treatment, reason `jti_collision`.
- Standalone MongoDB: unique-index violations surface synchronously on the inserting write with code 11000; no transactional rollback semantics are involved, so handling is a simple catch-and-log.

#### 4.5.3 Precondition before index creation; recovery on failure

Creating the permanent unique index in production is a **migration step requiring separate approval** (declared here, not performed by this design pass; B3 remains out of scope).

**Precondition (checked before the `createIndex` call):**
1. Duplicate inventory produced per §4.5.1 step 1 and reviewed; the approved treatment of historical duplicates (default: retain as read-only audit records) is recorded in the migration report.
2. Auto-indexing is confirmed OFF for this collection in the migration environment, so only the explicit migration step creates the index.
3. A write-time window is accepted during which `createIndex` runs; issuance continues but insertions that race the index build fail closed per §4.5.2 (no data corruption; worst case is a `failed` log entry for that update, user re-sends → new `updateId`).
4. The index is created with `unique: true, background` semantics appropriate to the live MongoDB version (standalone supported; `background` option honored or no-op per version, recorded in the migration report).

**Recovery if index creation fails (aborted, timeout, or E11000-while-building on pre-existing duplicates):**
- The index build is **atomic from the application's view**: either the index exists or it does not; a failed build leaves no partial usable index. Recovery is deterministic:
  1. **Verify state:** `listIndexes` on `IdentityHandoff`. If `updateId_1` exists and is unique → success; done. If absent → the build failed.
  2. **Diagnose:** a build that fails on a unique constraint is caused by pre-existing duplicate `updateId` values that the §4.5.1 precondition did not account for. Re-run the duplicate inventory; the failed build's duplicate set is exactly the new inventory.
  3. **Decision point (human, recorded):** either (a) re-approve under the §4.5.1 "retain historical duplicates" policy **only if the duplicates were introduced after the precondition check** — in which case the index is created as **non-unique** first, duplicates are flagged historical, and the upgrade to unique happens in a later approved migration window; or (b) defer the migration until duplicates are adjudicated. The system **never** auto-deletes duplicates to force the build.
  4. **Rollback safety:** until the unique index exists, runtime behavior is the R8 status-based policy (at most one *outstanding* IHT per `updateId` enforced by the deferred-issuance "no record exists" rule, §4.7); no code path depends on the unique index being present, so a failed build degrades gracefully with zero data loss.
  5. **Retry:** re-run the precondition + `createIndex` in a new approved window. The operation is idempotent (re-creating an existing index of the same spec is a no-op).

#### 4.5a Concurrent delivery workers and the single-writer guard (R9, monotonic `deliveryAttempts`)

The attempt counter must stay monotonic even when **multiple delivery workers** (the original ingress process, a crash-resume reconciler, or a second backend process under scaling) can attempt delivery of the **same** `IdentityHandoff` record. Design:

- **Reservation is the guard.** A worker may send HTTP attempt N only if it **atomically reserves N first**: `updateOne({ jti, deliveryAttempts: N-1 }, { $inc: { deliveryAttempts: 1 } })` — a conditional single-document update that succeeds for exactly one concurrent reserver. The conditional predicate on the *previous* value makes the reservation a mutual-exclusion-free atomic compare-and-increment: two workers both trying to reserve attempt 3 each require `deliveryAttempts == 2`; only one's update matches, the other affects 0 documents and aborts without sending.
- **Single active worker per record.** Under normal operation one process delivers a record (the issuer, or the reconciler after crash). The reservation rule is what makes *accidental* concurrency safe rather than forbidden: if a second worker races, it is either (a) a loser of the reservation and stands down, or (b) it reserved the next number after the first worker's last reservation — still monotonic, never a repeated attempt number.
- **Worker lease (optional hardening).** If the deployment may run two live backend processes that both run the reconciler (§4.7 Query B), a per-record delivery lease field (`deliveryLeaseUntil`) is reserved with the same atomic pattern; a worker holding no lease may not send. The lease is advisory — the counter reservation remains the monotonicity guarantee, so even a lease bug cannot produce repeated or out-of-order attempt numbers.
- **Crash between reservation and send:** the counter already moved; on resume the next worker reserves the *following* number. The reserved-but-never-sent attempt number is simply observed as a gap by no one (attempt numbers need not be contiguous — only monotonic and unique). This is the explicit hardening required by the R9 decision: the counter survives any crash point.
- **Hermes side remains authoritative for dedup.** Backend monotonicity guarantees operators and Hermes see non-decreasing `attempt` per `deliveryId`; Hermes's persistent dedup on `deliveryId` (§3.1) remains the processing guard, independent of the counter.

### 4.6 Crash / Ambiguous State Handling (Revised)

| Crash point | Result | Recovery |
|---|---|---|
| After IHT issuance, before delivery to Hermes | `IdentityHandoff.status = 'issued'`, `deliveryState = 'pending'`, Hermes has nothing | IHT expires after 30 s. Bot tells the user the command was not routed; user re-sends → new update, new IHT. No harm. |
| During delivery retry | `deliveryState = 'pending'`, `deliveryAttempts > 0` | Retries are idempotent via `deliveryId`; Hermes deduplicates. No duplicate processing. |
| Crash after attempt reservation, before HTTP send (R9) | `deliveryAttempts` already incremented (persisted); the reserved attempt number was never sent | Number is counted as started; resume reserves the **next** number (§4.5a). No repeat, no out-of-order; `deliveryId`/`jti` unchanged; Hermes dedup intact. |
| Crash after HTTP send, before response received (R9) | Attempt N reserved and sent; response lost in flight | N remains counted; Hermes persistent dedup on `deliveryId` guarantees single processing; next resume (if needed) uses N+1. |
| After `verifyIhs` consumed the IHT, before the business write | `status = 'consumed'`; business write did not happen | IHT cannot be reused. The pre-write ledger entry (§5.2) exists with state `started` and no `stepId` completion — flagged for **manual review** (§5.4). The operation is not re-executed automatically. |
| Business write completed, ledger completion update lost (crash before `completed`) | `OperationLedger` entry shows `started`, possibly a business row was written | **Ambiguous state.** The reconciler may only *detect* this (correlate business-side evidence, e.g. a unique business key that did land) and route it to **manual review**. It may never conclude "write did not happen" and retry — with standalone MongoDB there is no evidence a write was skipped when the ledger is incomplete. See §5.4. |
| `TelegramUpdateLog` status update fails after consumption | Log stays `issued` while handoff is `consumed` | Reconciler correlates `IdentityHandoff.endpoint/consumedAt` with `OperationLedger` state and sets the log to `processed` or `failed` as appropriate. Audit-only fix; no business writes. |

**Principle:** IHT safety under crash comes from single-document atomicity. Business-operation recovery is bounded by what the `OperationLedger` can *prove*; anything unprovable is manual review, never automatic re-execution.

### 4.7 IHT Issuance Crash Recovery (R8)

The ingress sequence is: `TelegramUpdateLog.create(status 'received', + normalizedContent)` → `IdentityHandoff.insert(status 'issued', deliveryId minted)` → `log.status → 'issued'` → delivery job. Three crash windows:

- **W1:** log `received` exists, `IdentityHandoff` **not** yet created → crash.
- **W2:** `IdentityHandoff issued` exists, log still `received` → crash.
- **W3:** both `issued`; in-memory delivery job lost → crash.

**Mechanism: periodic backend reconciler (every 30 s). Recovery is driven by backend timers, never by Telegram re-delivery.** A Telegram redelivery of an update whose log already exists is dropped by B1 dedup (`duplicate`) and is *not* a recovery path.

**Query A — orphan logs (W1 recovery):** `TelegramUpdateLog.find({ status: 'received', receivedAt < now - 10s })`.
For each: check `IdentityHandoff.findOne({ updateId })`:
- **None found → deferred issuance.** Issue the IHT now (fresh `iat/exp`, 30 s TTL re-running from issuance time), with `deliveryId` = new UUID **persisted in the record**, `TelegramUpdateLog.status → 'issued'`, then run delivery. This is the *only* legitimate second issuance for an `updateId`, and only because no record existed. **R9:** under the permanent unique index, this path is additionally protected by the index itself — if a competing deferred-issuance race wins, this insert fails E11000 and the reconciler logs `failed` (§4.5.2), never issuing a second record.
- **Found (W2)** → audit-only fix: set log `status → 'issued'`; delivery continuation is handled by Query B.

**Query B — stranded handoffs (W2/W3 recovery):** `IdentityHandoff.find({ status: 'issued', deliveryState: 'pending', expiresAt > now })`.
- **Resume delivery** with the **persistent `deliveryId`** from the record (not a new UUID) and `attempt = deliveryAttempts + 1`, where the resume **first reserves** the next attempt number atomically per §4.5a (`updateOne({ jti, deliveryAttempts: deliveryAttempts }, { $inc: { deliveryAttempts: 1 } })`) and sends with the reserved number. A crash between reservation and send is counted; the next resume takes the following number (§3.1 monotonicity rule).
- If `expiresAt <= now` (out of budget) → sweeper sets `status: 'expired'` (terminal) and log `status: 'failed'` (reason `expired_before_delivery`). The bot replies with a human-readable "command not routed, please re-send" (no IHT exposed). A user re-send is a *new* `update_id` → clean new issuance; the old `updateId` stays terminal forever.

**State transition diagram (log-level):**

```
TelegramUpdateLog.status:
  received ──ingress issuance ok────▶ issued ──handoff completed──▶ processed
     │                                   │
     │ W1 (crash, no IdentityHandoff)     │ expired before delivered
     ▼                                    ▼
 [reconciler Query A: deferred issuance] ─▶ issued
 [reconciler Query A: already has record] ─▶ issued (audit fix)     failed (expired_before_delivery, terminal)
  received ──Telegram redelivery────▶ duplicate (B1 dedup; NOT a recovery path)

IdentityHandoff.status:
  issued ─▶ consumed  (verifyIhs gate)
  issued ─▶ expired   (sweeper, terminal)
  issued ─▶ revoked   (admin, terminal)
```

**Invariants (all five enforced, testable):**
1. **No two IHTs for the same `updateId` — in any status.** Permanent unique index `{ updateId: 1 }` (§4.2, R9) + the recovery rule "deferred issuance only when no record exists". Two concurrent issuances for the same `updateId` → one fails E11000 → fail closed, logged `failed`. **W1/W2/W3 compatibility:** all three crash windows are unaffected by the index change — W1 recovery (deferred issuance) and W2/W3 recovery (log fix + delivery resume) never create a second record for an existing `updateId`; the index only tightens the race outcome from "status-dependent" to "always blocked". W3 in-memory job loss is still recovered by Query B with the persistent `deliveryId` and reserved attempt number.
2. **No permanent loss of un-IHT'd updates.** W1 is recovered by the reconciler from `normalizedContent` stored in the log — the original Telegram payload is not needed.
3. **Recovery does not depend on Telegram.** Trigger is the 30 s timer (Queries A/B), not any redelivery.
4. **No second IHT for an update that already has one.** W2/W3 only fix log status and resume delivery; deferred issuance runs only when no `IdentityHandoff` exists for the `updateId`.
5. **Delivery retries use the same `deliveryId` for the same IHT.** `deliveryId` is persisted at issuance; crash-resume continues the same UUID, so Hermes dedup (§3.1) stays intact across crashes.
6. **`deliveryAttempts` is monotonic across crashes (R9).** The counter records attempts that *started* and is persisted atomically before each outbound request (§3.1, §4.5a); a crash between reservation and send consumes that number; resume takes the next; no number is ever repeated for a `deliveryId`.

---

## 5. OperationLedger Design (Revised)

### 5.1 Identifier Separation

Three identifiers, three distinct roles — conflating them is the failure this revision eliminates:

| Identifier | Owner | Scope | Uniqueness | Purpose |
|---|---|---|---|---|
| `jti` | IHT issuer | One IHT (30 s window) | Unique per IHT | Proves which verified Telegram update authorized this handoff. Consumed exactly once. |
| `operationId` | Business layer | One logical user intent (may span multiple updates/steps) | Unique per intent | Idempotency key for the business operation. Stable across retries and across a proposal + confirmation pair when the intent is the same operation. |
| `stepId` | Business layer | One step within an operation (e.g., "deduct stock" then "record ticket") | Unique per step | Order + deduplication inside a multi-step operation. |

Derivation rule (design decision, see §9): `operationId = uuidv5(namespace-inventory, jti || confirmationId)` — deterministic, derived **only from backend-trusted values**, never from client-supplied data. A confirmation flow therefore binds the confirmation IHT's `jti` to the original proposal's `operationId` so the two steps of one intent share an `operationId` while each step has its own `stepId`.

**`operationRef` (R8):** the short correlation handle stamped into business documents is `operationRef = sha256(operationId + "|" + stepId)` (hex, truncated to 16 bytes in storage). It is *not* a unique key by itself — it correlates a business write back to exactly one ledger `(operationId, stepId)` pair. Never stored as a single overwritable scalar: correlation evidence is the bounded `operationEvidence` array of §5.3.

### 5.2 Pre-Write Ledger Protocol

1. **Before** any business write, upsert an `OperationLedger` document:
   ```json
   {
     "operationId": "...",
     "stepId": "...",
     "jti": "<IHT jti of the authorizing update>",
     "endpoint": "action",
     "action": "maintenance.create",
     "userId": "<resolved User._id>",
     "state": "started",
     "startedAt": "...",
     "completedAt": null
   }
   ```
   Upsert predicate: `{ operationId, stepId }` unique. If a `completed` entry already exists for this `operationId+stepId`, the step is **skipped** (idempotent no-op, return the stored result). This is the replay guard.
2. Execute the business write.
3. **After** success, update the same document: `{ state: 'completed', completedAt, resultRef }`.
4. On write failure (non-ambiguous): update `{ state: 'failed', error }`. The IHT is already spent; the user re-sends → new IHT → new `jti`, but the **same** `operationId` (derived deterministically when the intent is retryable). The ledger therefore dedupes at the business level even though the IHT changed.

**Honest limitation (stated, not glossed over):** the pre-write entry is itself a write. If the process dies between the ledger `started` entry and the business write, the ledger shows `started` with no completion. This is *correct* — it is exactly the ambiguous state that must go to manual review (§5.4). The pre-write design guarantees that no business write exists *without* at least a `started` ledger entry; it does **not** guarantee that a `started` entry means the write happened.

### 5.3 Business-Write Correlation

To make post-crash ambiguity decidable *without* multi-document transactions:
- Each business operation has a **natural or synthetic unique business key** (e.g., `maintenance ticket code`, `stock movement ref` = `sha256(operationId + stepId + branchId)`), written **in the same business document** it creates/updates.
- The reconciler (§5.4) correlates by this key: if the business key exists in the domain collection, the write **provably happened** (single-document evidence). If it does not exist, the state is still ambiguous (the write may have succeeded but not yet be visible, or the process died mid-write), and — for *updates* to existing documents — no key-based proof exists at all.

**`operationEvidence` — bounded correlation proof on domain documents (R8).**

A single overwritable `operationRef` scalar is a defect: the *next* operation on the same document overwrites the previous operation's evidence, and the reconciler can no longer prove the earlier write. The fix is a bounded array, written **atomically with the business update** (single-document update — no multi-document transaction).

**UPDATE** (one atomic document update):

```js
DomainColl.updateOne(
  { _id: targetId },
  {
    $set: { /* business fields */ },
    $push: {
      operationEvidence: {
        $each: [{ ref: operationRef, jti, stepId, at: new Date() }],
        $sort: { at: -1 },
        $slice: 8
      }
    }
  }
)
```

- `$push` + `$sort` + `$slice` in one update → evidence lands **atomically with** the business fields; a crash mid-operation cannot produce "evidence without business write" or the inverse.
- `operationRef = sha256(operationId + "|" + stepId)` (§5.1); `jti` is the IHT that authorized the operation.
- `$slice: 8` → retention bound: the 8 newest operations that touched this document survive; older entries are deterministically evicted. Size bound: 8 × ~120 B ≈ < 1 KB per document. Per-collection sizing may differ for high-churn domains (§9.10) — chosen so that the SLO window below (§5.3) is provably covered.
- Previous operation evidence is **preserved until 8 newer operations** have landed on the same document — never clobbered by the immediately-following operation.

**CREATE** (single-document insert, inherently atomic):

```js
DomainColl.insertOne({ /* business fields */,
  operationEvidence: [{ ref: operationRef, jti, stepId, at }] })
```

**Reconciler inspection (read-only on domain collections):**

```js
DomainColl.findOne({ operationEvidence: { $elemMatch: { ref: expectedRef, jti } } })
```

- Found (ref + jti both match) → write **provably happened** → ledger repaired to `completed` (audit fix only).
- Absent → **ambiguous** → manual review (§5.4). The reconciler never writes to domain collections.

**Retention rules and SLO:**
- Correlation window: a `started` ledger entry is picked up by the reconciler within 30 s of creation; entries younger than **30 minutes** are always still covered by their evidence (8 slots × normal per-document churn does not evict within 30 minutes for domains that pay for operations; high-churn domains get a larger per-collection `$slice` — §9.10).
- A `started` entry older than 30 minutes that is still unresolved → automatic escalation to `state: 'ambiguous'` with flag `evidence_evicted_risk: true` → explicit manual review.
- No automatic recovery claim is made outside the window: if evidence may have been evicted, the state is ambiguous, full stop.
- Final retention: `operationEvidence` is kept permanently as audit trail (no TTL); bounded by size, not by age.

### 5.4 Crash After Business Write, Ledger Not Completed — Manual Review Rule

When the ledger shows `started` (or is missing its `completed` update) after a crash:

1. The reconciler runs **read-only** correlation (§5.3): business key first, then the `operationEvidence` array check (`$elemMatch` on `ref` + `jti`).
2. **Proven completed** (business key found, or matching `operationEvidence` entry found, or `completedAt` present): mark ledger `completed` (audit fix only). Done.
3. **Proven not executed** (a `failed` state with a captured error, no partial effects): mark ledger `failed`; user may retry the command via a fresh IHT. Done.
4. **Ambiguous** (any `started` without completion that correlation cannot resolve — in particular *all* update-type operations whose `operationEvidence` entry is absent or evicted, and any create-type operation whose business key is absent but whose write cannot be ruled out):
   - Set ledger `state = 'ambiguous'` and open a **manual review** record (audit queue with `operationId`, `jti`, business key, timestamps, correlation evidence; add `evidence_evicted_risk: true` when the §5.3 30-minute window has lapsed).
   - **The system never automatically re-executes the business write.** Automatic retry of an unproven write is the exact failure the original document claimed away; with standalone MongoDB that claim is invalid, so ambiguous states stop at human review.
   - The consumed IHT stays consumed; the user is informed via bot reply that the operation requires operator review.

### 5.5 Relationship to IHT Lifecycle

```
Telegram update ──▶ IHT issued (jti A) ──▶ Hermes ──▶ verifyIhs consumes jti A
                                          └▶ business layer: operationId O (derived from jti A [+ confirmationId])
                                              step S1: ledger started → write → ledger completed
                                              step S2: ledger started → write → ledger completed
Confirmation update ──▶ IHT issued (jti B) ──▶ verifyIhs consumes jti B
                                             └▶ same operationId O (deterministic), step S3
```

Each IHT is consumed exactly once; each `(operationId, stepId)` executes at most once (ledger guard); ambiguous execution states resolve to manual review, never to blind retry.

---

## 6. Update-Kind Flows (Revised Transport Section)

### 6.1 `message` Flow

```
Telegram user sends text/command to bot
        │
        ▼
Inventory Backend Ingress receives POST /telegram/webhook
        │
        ├── Verify X-Telegram-Bot-Api-Secret-Token
        ├── Validate update_id (safe integer, >= 0)
        ├── Extract telegramId = message.from.id
        ├── Extract chatId = message.chat.id
        ├── Extract messageId = message.message_id
        ├── Insert TelegramUpdateLog (status: 'received')
        ├── Compute messageHash = sha256(normalized(message.text))
        ├── Issue IHT (jti, claims)
        ├── Persist IdentityHandoff (status: 'issued')
        ├── Set TelegramUpdateLog.status = 'issued'
        └── Delivery job: POST <hermes>/internal/telegram/handoff
              { ihs, normalizedPayload, deliveryId, attempt }   [HMAC-authenticated]
              (IHT is NEVER shown to the Telegram user; bot may reply "command received")
                │
                ▼
Hermes processes the bound message; when the intent needs a backend action:
Hermes Gateway POST /api/v1/telegram/action
        │
        ├── verifyHermesHMAC (Hermes → Backend direction)
        ├── verifyIhs middleware (signature, iss/aud, time, record, binding,
        │   payload hash, updateKind, user resolution — then atomic consume)
        ├── RBAC / branch / permission checks
        └── OperationLedger pre-write → business write → ledger completion
```

### 6.2 `edited_message` Flow

Identical to `message`, except:
- `updateKind = 'edited_message'`.
- The edited message is a **new** verified update (new `update_id`); `messageHash` is computed over the **new** text.
- If the original `message_id` produced a consumed IHT, the edited message produces a **new** IHT with a new `jti`; no deduplication conflict because `updateId` differs.

### 6.3 `callback_query` Flow

```
User clicks an inline button (callback_data = "action_token_xyz")
        │
        ▼
Inventory Backend Ingress receives callback_query update
        │
        ├── Verify secret token
        ├── Validate update_id
        ├── Extract telegramId = callback_query.from.id   (button presser)
        ├── Extract chatId = callback_query.message.chat.id
        ├── Extract messageId = callback_query.message.message_id
        ├── Insert TelegramUpdateLog (status: 'received')
        ├── Compute messageHash = sha256(normalized(callback_query.data))
        ├── Issue IHT (jti, updateKind: 'callback_query')
        ├── Persist IdentityHandoff
        ├── Set TelegramUpdateLog.status = 'issued'
        ├── Delivery job → Hermes (as in §6.1; answerCallbackQuery is optional UI-only)
        └── Bot may answer the callback (human-readable status only, no IHT)
                │
                ▼
Hermes Gateway POST /api/v1/telegram/action (or /session/assert, /pairing/link) with the IHT
```

**Critical rule (unchanged from B1):** For `callback_query`, `telegramId` is **always** `callback_query.from.id` (the user who pressed the button), never `callback_query.message.from.id`. `messageId` is **always** `callback_query.message.message_id`, never `callback_query.id`.

---

## 7. Threat Model (Revised)

### 7.1 Threats and Mitigations

| # | Threat | Impact | Mitigation | Residual Risk |
|---|---|---|---|---|
| T1 | **Hermes fully compromised** (attacker holds `HERMES_HMAC_SECRET`, can sign backend-bound requests and replay intercepted handoffs) | Forged service requests; replay of any IHT Hermes ever received | Attacker cannot mint IHTs (no `TELEGRAM_HANDOFF_SECRET`). Every backend action requires an IHT that (a) verifies cryptographically, (b) was issued only for a genuine Telegram update, (c) is bound to the exact message content, (d) is consumed exactly once by `verifyIhs`. An attacker-constructed request with a *different* payload than the IHT's `messageHash` fails at §3.3 step 6. | Attacker can spend, within 30 s, the exact IHTs Hermes legitimately delivered. Bounded window, exact-content only. |
| T2 | **IHT stolen in transit on the backend→Hermes or Hermes→backend legs** | Replay to backend | One-time atomic consumption + 30 s `exp` + `messageHash` binding + HMAC on both legs (raw-body signature covers the IHT in transit). | Same 30 s bound as T1. |
| T3 | **IHT replay** (re-submission of a consumed IHT, same or different endpoint) | Duplicate business action / cross-endpoint abuse | `jti` unique + `status: 'issued'` gate → 401; the recorded `endpoint` field makes cross-endpoint replay diagnosable. | None. |
| T4 | **Message substituted after IHT issuance** (payload altered in the action request) | Unauthorized action | `messageHash` pre-consumption check (§3.3 step 6) → 403 **without consuming** the IHT. | None. |
| T5 | **Two concurrent requests use the same IHT** | Race, double execution | Atomic gate → exactly one winner (§3.3 step 7). | None. |
| T6 | **Backend restart during processing** | Inconsistent state | IHT consumption atomic; `OperationLedger` pre-write + correlation + manual-review rule (§5). | Ambiguous update-type operations require human resolution. |
| T7 | **Telegram webhook secret leaked** (`TELEGRAM_WEBHOOK_SECRET`) | Forged Telegram updates | Immediate rotation; IHTs are tied to real `update_id` values not predictable without Telegram control. | Rotation-required; no architectural fix for a leaked secret. |
| T8 | **Handoff signing secret leaked** (`TELEGRAM_HANDOFF_SECRET`) | Arbitrary IHT forgery | Immediate rotation invalidates all outstanding IHTs; revoke outstanding records. | Rotation-required. |
| T9 | **Huge/structured Telegram payload** | DoS / hash abuse | Size limit on `message.text` and `callback_data` before issuance (§9.7); oversized → `failed` log, no IHT. | None if limit enforced. |
| T10 | **Unpaired Telegram user triggers IHT** | IHT issued with no linked user | Issuance proceeds; `verifyIhs` step 6 rejects at user resolution (403, IHT unspent — user can correct and retry). | IHT may expire unused; acceptable. |
| T11 | **Duplicate delivery to Hermes** (retries, network retransmission) | Double handoff processing | `deliveryId` dedup at Hermes (§3.1); backend-side one-time IHT consumption means duplicate handoffs can never both yield a backend action. | None. |
| T12 | **Ambiguous ledger state exploited** (attacker retries a crashed operation hoping for double execution) | Double business write | Pre-write ledger guard: a `completed` entry blocks re-execution; ambiguous states go to manual review and are **not** auto-retried (§5.4). | Manual-review backlog under crash-heavy conditions. |
| T13 | **Hermes submits a free-text (zone 3) IHT to `/telegram/action` with an arbitrary action name** (R8) | Unauthorized business action | `allowedAction = null` on zone 3 IHTs → 403 `ihs_action_not_allowed` / `ihs_purpose_mismatch` at §3.3 step 6, IHT **not** consumed (§2.5). The IHT is still usable at `/telegram/session/assert`. | None. |
| T14 | **Crash between `TelegramUpdateLog` insert and `IdentityHandoff` insert** (R8) | Update stranded in `received`, handoff lost | §4.7 deferred issuance (reconciler Query A) re-issues deterministically from stored `normalizedContent`; permanent unique `updateId` index (R9, §4.5) guarantees at most one IHT record ever per `updateId`; no dependency on Telegram redelivery. | IHT TTL restarts on deferred issuance; if expiry budget is already out, update is terminally `failed` and the user re-sends (new `updateId`). |

### 7.2 Security Boundaries (Unchanged, Restated)

**IHT proves:** the Telegram user identity verified by the Inventory Backend from a genuine Telegram update; the exact triggering message content; the update identifiers.

**IHT does NOT prove or grant:** any Inventory business authorization, the right to execute any specific action, or ongoing session validity.

Authorization is **always** re-evaluated by the backend against the linked `User` document: `isActive === true`, `status === 'Active'`, RBAC / custom permissions via `checkPermission`, branch scope via `user.branchId`.

**HMAC between Hermes and Backend is NOT evidence of Telegram identity.** It proves only that the caller knows `HERMES_HMAC_SECRET`. The IHT is the sole carrier of verified Telegram identity to the action layer.

---

## 8. Endpoint Contracts (Revised)

All three IHT-accepting endpoints run: `verifyHermesHMAC` (Hermes → backend auth) → `verifyIhs` (§3.2/§3.3). Request bodies no longer contain `telegramId` anywhere.

### 8.1 `POST /api/v1/telegram/action`

**Request:**
```http
POST /api/v1/telegram/action
X-Hermes-Signature: <hex>
X-Hermes-Timestamp: <unix-seconds>
X-Hermes-Nonce: <nonce>
Content-Type: application/json

{
  "ihs": "<jwt>",
  "action": "<action.name>",
  "payload": { ... }
}
```

**Response (200):**
```json
{
  "success": true,
  "userId": "650123456789abcdef012345",
  "operationId": "...",
  "action": "maintenance.create",
  "result": { ... }
}
```

**Response (401/403):**
```json
{
  "success": false,
  "error": "ihs_validation_failed",
  "reason": "message_hash_mismatch",
  "ihsStateAfterRequest": "issued"
}
```
`ihsStateAfterRequest` tells Hermes whether the IHT is still usable (`issued`) or spent (`consumed`), so it can tell the user to re-send the command.

### 8.2 `POST /api/v1/telegram/session/assert`

**Request:** identical shape with body `{ "ihs": "<jwt>" }` under the same three HMAC headers.

**Response (200):**
```json
{
  "success": true,
  "assertion": "<jwt>",
  "assertionJti": "<distinct from IHT jti>",
  "expiresIn": 60
}
```

The assertion's own `jti` is minted fresh by the backend and tracked in `TelegramSession`; it is not the IHT `jti`.

### 8.3 `POST /api/v1/telegram/pairing/link`

**Request:**
```http
POST /api/v1/telegram/pairing/link
X-Hermes-Signature: <hex>
X-Hermes-Timestamp: <unix-seconds>
X-Hermes-Nonce: <nonce>
Content-Type: application/json

{
  "ihs": "<jwt>",
  "tokenHash": "<sha256-hex of the pairing token sent by the user>"
}
```

**Response (200):**
```json
{
  "success": true,
  "userId": "650123456789abcdef012345",
  "telegramId": "123456789"
}
```

`telegramId` is **never** in the request body; it is extracted from the verified IHT `sub` claim after full `verifyIhs` validation, then atomically bound to the user whose pairing token hash matches.

### 8.4 Backend → Hermes Handoff Delivery Contract (New)

**Request (backend calls Hermes):**
```http
POST <hermes>/internal/telegram/handoff
X-Hermes-Signature: <hex>
X-Hermes-Timestamp: <unix-seconds>
X-Hermes-Nonce: <nonce>
Content-Type: application/json

{
  "ihs": "<jwt>",
  "normalizedPayload": { ... },
  "deliveryId": "<uuid>",
  "attempt": 1,
  "issuedAt": 1780000000,
  "expiresAt": 1780000030
}
```

**Response (Hermes → backend):** `200 { "accepted": true }` on first receipt of a `deliveryId` (ack repeated for duplicates). `5xx` triggers backend retry with the same `deliveryId`, higher `attempt`, within the 20 s budget (§3.1).

---

## 9. Design Decisions — Recommendations, Alternatives, Security Impact

Each of the eight original open questions is now decided below with recommendation, alternatives, and security impact. Items marked **APPROVAL NEEDED** still require human sign-off before implementation.

### 9.1 IHT Delivery Channel → **Recommendation: backend → Hermes internal HTTP with `verifyHermesHMAC` (§3.1, §8.4).**
- **Alternatives:** (a) IHT in the Telegram webhook HTTP response — rejected: exposes the token to Telegram infrastructure and breaks the "no IHT to the user/Telegram" invariant. (b) Telegram `sendMessage` of the IHT to the user — rejected: same exposure, plus the user's device becomes a token custody point. (c) Shared queue (e.g., Redis stream) — rejected: adds infrastructure not in the current monorepo deployment.
- **Security impact:** IHT transit is covered by HMAC on the raw body on both directions; delivery failures degrade to "user re-sends command" (fresh update, fresh IHT), never to a fallback that bypasses verification.
- **APPROVAL NEEDED:** confirm Hermes exposes the internal ingest endpoint and both sides share `HERMES_HMAC_SECRET` as in Stage 1A.

### 9.2 OperationLedger Write Timing → **Recommendation: pre-write ledger (`started` before the business write) + post-write completion update + ambiguous-state manual review (§5).**
- **Alternatives:** (a) post-write only — rejected: a crash between write and ledger entry creates an untracked, undetectable write; the original "reconciliation proves success" claim is false on standalone MongoDB. (b) two-phase with multi-document transaction — not possible (no replica set).
- **Security impact:** No business write ever exists without a `started` ledger entry; replay of a completed step is blocked; ambiguous states are human-reviewed and never auto-retried. Cost: a `started` entry can outlive a failed write (phantom entry) — harmless, reconcilable via `failed` state capture.
- **APPROVAL NEEDED:** confirm the manual-review queue (operator console or admin endpoint) is acceptable operations-wise.

### 9.3 Concurrent IHT Issuance per `updateId` → **Recommendation (R9, supersedes R8): permanent unique index `{ updateId: 1 }`, no partial filter.**
- **R8 position withdrawn.** R8 recommended a partial unique index (filter `{ status: 'issued' }`) and rejected a full unique index as blocking later re-issuance. R9 supersedes: the partial filter leaves historical duplicates in other states undetectable and unprevented, and — decisively — **index creation itself can fail or race on pre-existing duplicates** (proven by the R8 post-review note: the named partial index could not even be created due to IndexKeySpecsConflict). A permanent unique index is the durable, correct constraint: one IHT record ever per `updateId`, enforced in all statuses, with deterministic handling of historical duplicates (§4.5.1) and of creation failure (§4.5.3).
- **Alternatives:** (a) R8 partial-unique filter — rejected on R9: weaker, and the filter condition does not survive a production dataset that already contains duplicates in terminal states. (b) No uniqueness on `updateId` — rejected: two concurrent issuances would both be legal, widening the consumption-race surface and destroying replay forensics. (c) Application-level check-then-insert — rejected: the race is inherent; only the index is atomic on standalone MongoDB.
- **Security impact:** exactly one live IHT per Telegram update in *any* state; second insertion attempt (concurrent, deferred, or crash-resume) fails closed on E11000 and is logged `failed`. Historical duplicates are retained as read-only audit records — never deleted (§4.5.1).
- **Migration:** creating the index in production is a **separate, separately-approved migration step** (§4.5.3); this design pass declares the constraint but creates no index.
- **APPROVAL NEEDED (R9):** (1) ratify the permanent unique index `{ updateId: 1 }` in place of the R8 partial filter; (2) approve the historical-duplicate reconciliation policy (retain, read-only, deterministic oldest-`issuedAt` authority rule); (3) schedule the production index-creation migration with its precondition check and failure-recovery procedure.

### 9.4 `message` vs `callback_query` Normalization → **Recommendation: full, untruncated content for both kinds — `callback_data` verbatim (64-byte platform limit), text fields per §2.3; no truncation anywhere.**
- **Alternatives:** (a) truncated hash of `callback_data` — rejected: truncation is an arbitrary boundary, weakens content binding, and callback_data is already tiny. (b) separate scheme per kind with different fields — rejected: one §2.3 normalization function keeps the contract single-source.
- **Security impact:** maximal content fidelity of the hash binding; no DoS vector because Telegram itself caps `callback_data` at 64 bytes and `text` at 4096 characters.
- **APPROVAL NEEDED:** ratify the §2.3 normalization function as the frozen contract (any later change invalidates outstanding IHTs by design).

### 9.5 Session Assertion Issuance with IHT → **Recommendation: one IHT per assertion; `/telegram/session/assert` accepts a fresh, unconsumed IHT only — no re-issuance from an already-consumed `jti` (§3.2, decision Q5).**
- **Alternatives:** (a) allow assertion re-issuance by looking up a consumed IHT's `jti` — rejected: extends IHT validity beyond 30 s, couples session lifetime to IHT audit records, and creates a second consumer of the `jti` (breaks single-consumption authority).
- **Security impact:** IHT remains a strict one-time 30 s credential; session continuity comes from the assertion's own 60 s `TelegramSession` registry (distinct `jti`). Fewer long-lived token surfaces.
- **APPROVAL NEEDED:** confirm Hermes tolerates "one handoff = one assertion" (i.e., it must request a new handoff per message it needs a session for).

### 9.6 Background Sweeper for Expired `IdentityHandoff` → **Recommendation: periodic sweeper (every 5 min) that (a) sets `status = 'expired'` for `issued` records past `expiresAt`, and (b) archives records older than 7 days to an audit collection; no auto-deletion of consumed/revoked records.**
- **Alternatives:** (a) no sweeper, records stay `issued` forever — rejected: status lies (a "stale issued" record looks live to operators); (b) TTL deletion — rejected: violates B1's no-TTL audit principle.
- **Security impact:** zero — usage decisions never read the sweeper's flag; `verifyIhs` always checks `expiresAt` itself. Purely operational hygiene + bounded collection growth.
- **APPROVAL NEEDED:** approve the 7-day archive retention as the audit floor.

### 9.7 Maximum `message.text` Length for IHT Issuance → **Recommendation: 4096 characters (Telegram's own cap); reject longer/malformed payloads with `TelegramUpdateLog.status = 'failed'` before any IHT work. `callback_data` needs no separate limit (platform caps at 64 bytes).**
- **Alternatives:** (a) no limit — rejected: hash/parse cost is unbounded per update; (b) 256 chars — rejected: too small for legitimate commands with parameters.
- **Security impact:** bounds DoS cost of issuance to a constant; oversized content cannot enter the IHT pipeline at all.
- **APPROVAL NEEDED:** confirm 4096 covers every planned command grammar.

### 9.8 `updateKind` as JWT Claim → **Recommendation: keep as a private/custom claim named `updateKind`; additionally prefix all B2 custom claims under a reserved namespace check (`typ: "JWT"`, `alg: "HS256"` enforced at decode, unknown-alg rejected).**
- **Alternatives:** (a) standard registered claims only — not applicable: no standard claim models update kind; (b) encode kind into `sub` — rejected: corrupts identity semantics.
- **Security impact:** custom claims are safe under RFC 7519; the real risk is library behavior (e.g., a library that ignores `aud` for non-standard claims) — mitigated by pinning the JWT validation path and the §10 test matrix covering each claim.
- **APPROVAL NEEDED:** pin the JWT library + version used for HS256 verification in the implementation pass.

### 9.9 Natural-Language → Business Action (R8) → **Recommendation: OUT OF SCOPE for B2 (ratified).**
- **Rationale:** B2 keeps the invariant "the backend selects the business action from a verified Telegram message; Hermes is only the carrier." Zone 3 free-text IHTs carry `allowedAction = null` and can only be spent at `/telegram/session/assert` (§2.5, §3.3 step 6). Natural-language interpretation happens in Hermes for UX only and never grants Hermes the authority to pick a business action freely.
- **Alternatives:** (a) allow Hermes to map NL text to actions in B2 — rejected: turns Hermes into an unvalidated action oracle and defeats the `messageHash` binding, since NL text has no deterministic action. (b) defer to B3 with a backend-owned intent mapper — acceptable future path; the `allowedAction`/`intentHash` binding carries over unchanged, only the mapping source moves from the frozen Command Registry to a backend validator.
- **Security impact:** zero for B2; no new trust surface introduced.
- **APPROVAL NEEDED:** ratified in R8 review — NL action out of B2 scope.

### 9.10 `operationEvidence` Retention Sizing (R8) → **Recommendation: default `$slice: 8` per domain document; per-collection override for high-churn domains, sized so the §5.3 30-minute correlation window is provably covered.**
- **Rationale:** eviction of not-yet-correlated evidence would silently convert provable states into ambiguous ones. The slice size must out-run the maximum plausible operation count on a single document within the 30-minute window for each collection.
- **Alternatives:** (a) unbounded array — rejected: unbounded document growth on hot documents. (b) TTL-based evidence expiry — rejected: same silent-loss failure as eviction.
- **Security impact:** correct sizing preserves reconciler provability inside the SLO; mis-sizing degrades to ambiguous/manual review (safe direction — never to auto-retry).
- **APPROVAL NEEDED:** approve the 30-minute SLO and per-collection sizing review at implementation.

---

## 10. Test Scenarios (Revised and Extended)

### 10.1 IHT Issuance Tests

| # | Scenario | Expected Result |
|---|---|---|
| I1 | Valid `message` update from paired user | `TelegramUpdateLog.status = 'issued'`; `IdentityHandoff` created `status = 'issued'`; IHT claims correct |
| I2 | Valid `message` update from unpaired user | `IdentityHandoff` created; later `verifyIhs` rejects at user-resolution (403, IHT unspent) |
| I3 | Duplicate `update_id` (Telegram resubmits) | `TelegramUpdateLog` insert fails E11000; returns `duplicate: true`; no IHT issued |
| I4 | `callback_query` update with different `from.id` than message sender | IHT `sub` = `callback_query.from.id`; `messageId` = `callback_query.message.message_id` |
| I5 | `edited_message` update | New `jti`; `messageHash` over edited text |
| I6 | Invalid `update_id` | 400; no IHT |
| I7 | `message.text` exceeds 4096-char limit | No IHT; `TelegramUpdateLog.status = 'failed'`; bot replies with error (no IHT shown) |
| I8 | Second issuance attempt for same `updateId` while first is `issued` | E11000 on unique index (permanent, R9); second attempt logged `failed` |
| I9 (R8) | Crash in window W1 (log `received`, no `IdentityHandoff`); reconciler Query A runs | Deferred issuance from stored `normalizedContent`; log → `issued`; delivery starts with persisted `deliveryId`; exactly one IHT for the `updateId` ever exists |
| I10 (R8) | Reconciler Query A for a log that *does* have an `IdentityHandoff` (W2) | Audit-only log fix `received → issued`; **no** second IHT issued |
| I11 (R8) | Two concurrent deferred-issuance attempts for the same orphaned `updateId` | Exactly one insert succeeds; the other fails E11000 → logged `failed` (fail closed) |

### 10.2 IHT Validation & Consumption Tests

| # | Scenario | Expected Result |
|---|---|---|
| V1 | Valid unconsumed IHT, matching payload | 200; `IdentityHandoff.status = 'consumed'`, `endpoint` recorded |
| V2 | Expired IHT | 401 `ihs_expired`; **record stays as-is, not consumed** |
| V3 | Wrong `iss` or `aud` | 401; record not consumed |
| V4 | Invalid signature | 401; record not consumed |
| V5 | Replayed consumed IHT (same endpoint) | 401 `already_consumed:<endpoint>` |
| V6 | IHT with modified payload (hash mismatch) | 403 `message_hash_mismatch`; **IHT remains `issued` and fully usable on retry with the correct payload** (new test, required) |
| V7 | IHT `sub` ≠ `IdentityHandoff.telegramId` | 403; record not consumed |
| V8 | IHT `updateId` ≠ `IdentityHandoff.updateId` | 403; record not consumed |
| V9 | Two concurrent presentations, same IHT | Exactly one 200; other 401 `consumption_race_lost` |
| V10 | IHT for unpaired `telegramId` | 403 `no_linked_active_user`; record not consumed |
| V11 | MongoDB unavailable at consumption gate | 500 fail-closed |
| V12 | Malformed IHT with `exp - iat > 30` | 401 `ihs_ttl_exceeded` |
| V13 | Same IHT presented first to `/action`, then to `/session/assert` | First wins (200, `endpoint = action`); second 401 `already_consumed:action` (new test, required) |
| V14 | Same IHT presented first to `/pairing/link`, then to `/action` | First wins; second 401 `already_consumed:pairing_link` (new test, required) |
| V15 (R8) | Zone 3 (free-text) IHT presented to `/telegram/action` with any `action` | 403 `ihs_action_not_allowed` / `ihs_purpose_mismatch`; **IHT not consumed**; still usable at `/telegram/session/assert` |
| V16 (R8) | Zone 1 IHT (`allowedAction = asset.lookup`) presented to `/telegram/action` with `action = maintenance.create` | 403 `ihs_action_not_allowed` (or `ihs_intent_mismatch` on payload recompute); IHT not consumed; substitution of a different action is rejected (TH-substitution test) |
| V17 (R8) | IHT with `purpose = session` presented to `/telegram/pairing/link` | 403 `ihs_purpose_mismatch`; IHT not consumed — wrong endpoint never spends a valid IHT |

### 10.3 Delivery Tests (New)

| # | Scenario | Expected Result |
|---|---|---|
| D1 | Delivery succeeds on first attempt | Hermes 200; `deliveryState = 'delivered'`; no retry |
| D2 | Hermes 5xx on attempts 1–2, 200 on attempt 3 | Same `deliveryId`; Hermes processes once; duplicates of `deliveryId` re-ack without reprocessing (new test, required) |
| D3 | All retries fail within 20 s budget | `deliveryState = 'failed'`; IHT stays `issued` until natural expiry; bot replies "command not routed, please re-send" |
| D4 | Network retransmission duplicates delivery to Hermes | Hermes dedup on `deliveryId`; exactly one handoff processed |
| D5 | IHT expiry during delivery retries | Delivery abandoned at budget boundary; no post-expiry delivery attempted |
| D6 (R8) | Backend crash mid-retry (W3); reconciler Query B resumes | Delivery resumes with the **same** `deliveryId` and `attempt = deliveryAttempts + 1`; Hermes dedups on `deliveryId`; no new UUID minted |

### 10.4 Threat Scenario Tests (New)

| # | Scenario | Expected Result |
|---|---|---|
| TH1 | Hermes compromised: attacker signs valid HMAC requests with a *substituted* payload for a captured IHT | 403 `message_hash_mismatch`; IHT unspent; high-severity audit entry (new test, required) |
| TH2 | Hermes compromised: attacker replays a captured, still-valid IHT with its *exact* original payload | At most one success within the 30 s window (first presentation wins); subsequent presentations 401 |
| TH3 | Hermes compromised: attacker presents an arbitrary `telegramId` body field | Field ignored (not part of the contract); resolution uses IHT `sub` only |
| TH4 | Backend restart after IHT consumption, before business write | Ledger `started` without completion → manual review; **no automatic re-execution** |
| TH5 | Business write completed, crash before ledger completion | Ambiguous → manual review queue; reconciler is read-only; no double write on any path |

### 10.5 Crash / Recovery Tests

| # | Scenario | Expected Result |
|---|---|---|
| C1 | Backend restarts after issuance, before action request | IHT valid until `exp`; usable |
| C2 | Backend restarts during IHT consumption | Atomic gate; exactly one winner |
| C3 | Ledger write succeeds, business write fails cleanly | Ledger `failed`; user re-send → new IHT, same `operationId`; step skipped only if `completed` exists |
| C4 | Business write succeeds, ledger completion lost (crash) | Ledger `started` → ambiguous → **manual review record created; system never auto-retries the write** (new test, required) |
| C5 | `TelegramUpdateLog.status` update fails after consumption | Reconciler correlates handoff vs ledger; log fixed to `processed`/`failed`; business data untouched |
| C6 | Re-issuance after a consumed/expired IHT for the same updateId is blocked while first is issued; after terminal state, a *new* updateId (user re-send) issues cleanly | Partial-unique index behavior verified |
| C6a (R9) | Insertion of a second `IdentityHandoff` for an `updateId` whose existing record is `consumed`, `expired`, or `revoked` | E11000 on the permanent unique index — rejected in **all** statuses; log `failed`, no second record (permanent-index semantics; supersedes C6's partial-index expectation) |
| C7 (R8) | Crash window W1: `TelegramUpdateLog` `received`, backend dies before `IdentityHandoff` insert | Reconciler Query A (≤ 30 s) performs deferred issuance from stored `normalizedContent`; log → `issued`; delivery with persisted `deliveryId`; update not lost (invariant §4.7-2) |
| C8 (R8) | Crash window W2: `IdentityHandoff issued`, log still `received` | Reconciler Query A audit-fixes the log; Query B resumes delivery with the same `deliveryId`; no second IHT ever exists for the `updateId` |
| C9 (R8) | Crash window W3: both `issued`, delivery job lost; `expiresAt` still in the future | Query B resumes with the persistent `deliveryId`, `attempt = deliveryAttempts + 1`; if `expiresAt` already passed → `expired` + log `failed (expired_before_delivery)`, bot replies re-send; old `updateId` terminal |
| C10 (R8) | Telegram redelivers the same `update_id` during crash-recovery | B1 dedup drops it as `duplicate`; recovery path is **not** triggered by redelivery; the in-flight IHT is unaffected |
| C11 (R8) | Concurrent deferred issuance for the same orphaned `updateId` | Exactly one `IdentityHandoff` insert wins; loser E11000 → fail closed, logged `failed` (invariant §4.7-1) |
| C12 (R9) | **Concurrent issuance under the permanent index** — two ingress requests + one reconciler deferred-issuance for the same `updateId` simultaneously | Exactly one `IdentityHandoff` record exists in the end; all losers E11000 → logged `failed`; no 5xx to Telegram; invariant §4.7-1 (permanent-index form) |
| C13 (R9) | **Crash after attempt reservation, before HTTP send** — `deliveryAttempts` incremented to N, process dies before attempt N is sent | `deliveryAttempts` persisted = N (the reserved number counts); resume per §4.7 Query B reserves N+1 and sends with N+1; no attempt number ever repeats; `deliveryId` and IHT `jti` unchanged |
| C14 (R9) | **Crash after HTTP send, before response** — attempt N sent, response lost | Hermes persistent dedup on `deliveryId`: exactly one handoff processed regardless of redelivery; N remains counted; any subsequent resume (if the IHT is still within budget) uses N+1; no duplicate processing |
| C15 (R9) | **Resume produces the next attempt number** — W3 crash-resume after two recorded attempts | Resumed request carries `attempt = deliveryAttempts + 1` exactly (reservation per §4.5a); sequence observed by Hermes: strictly increasing, no gaps permitted to be filled by repeated numbers |
| C16 (R9) | **Concurrent delivery workers** — two live backend processes both run Query B on the same stranded `IdentityHandoff` | The conditional reservation `updateOne({ jti, deliveryAttempts: N }, { $inc: 1 })` succeeds for exactly one worker; the other affects 0 documents and stands down (or reserves N+2); **no two workers ever send the same attempt number**; `deliveryId`/`jti` unchanged; Hermes dedup as final guard (§4.5a single-writer guard) |

### 10.7 Permanent Unique `updateId` — Historical Duplicate and Migration Tests (R9)

| # | Scenario | Expected Result |
|---|---|---|
| DU1 | Pre-migration duplicate inventory: aggregation `group by updateId, count > 1` on seeded data (duplicates in `issued` and in terminal statuses) | Inventory lists every repeated `updateId` with counts and statuses; run is read-only (no mutation observed) |
| DU2 | Reconciliation of historical duplicates (seeded duplicates present at migration time) | **No records deleted or rewritten**; duplicates retained as read-only audit history; migration report names the authoritative record per §4.5.1 step 5 |
| DU3 | Authoritative-record resolution against a `updateId` with N historical duplicates | Read-side rule: oldest `issuedAt` (tie: lowest `_id`) reported as authoritative; other N−1 records remain queryable; no mutation of any record |
| DU4 | Unique index creation **fails** on pre-existing duplicates during the migration window | §4.5.3 recovery: `listIndexes` shows no usable index → diagnose → human decision recorded → **no automatic duplicate deletion** → retry in a new approved window; until then runtime degrades to the R8 status-based policy with zero data loss |
| DU5 | Unique index creation **succeeds**; subsequent new issuance for a `updateId` with historical duplicates | New insert fails E11000 (reason `duplicate_updateid_historical`); log `failed`; webhook still 200 `{ success: true }`; no second record |
| DU6 | Permanent index rejects a duplicate in **every** status | Parameterized over `issued`, `consumed`, `expired`, `revoked`: second insert for the same `updateId` always E11000 (C6a) |

### 10.6 `operationEvidence` Tests (R8)

| # | Scenario | Expected Result |
|---|---|---|
| E1 | UPDATE writes business fields + `operationEvidence` entry in one atomic update | Crash mid-update never yields "evidence without business fields" or vice versa (single-document atomicity verified) |
| E2 | 9 sequential operations on one document | `$slice: 8` retains the 8 newest entries; oldest deterministically evicted; entry size < 1 KB |
| E3 | UPDATE operation N+1 on a document that already carries operation N's evidence | Evidence for N **preserved** after N+1 (no clobbering); reconciler can still `$elemMatch` N's `ref` + `jti` |
| E4 | Ledger `started` unresolved < 30 min; evidence present | Reconciler proves write → ledger `completed` (audit fix only) |
| E5 | Ledger `started` unresolved ≥ 30 min (evidence possibly evicted) | Auto-escalate: ledger `state = 'ambiguous'`, `evidence_evicted_risk: true`; manual review; **no** auto re-write |
| E6 | CREATE with `operationEvidence`; reconciler lookup via `$elemMatch` | Write provably happened / not found → ambiguous, exactly as §5.4 |

---

## 11. Security Assumptions

1. **MongoDB is the system of record** for IHT consumption. Standalone, no multi-document transactions. Single-document atomicity is sufficient for IHT one-time consumption; business-write proof is limited to single-document evidence, which is why §5.4 routes ambiguity to manual review.
2. **`TELEGRAM_HANDOFF_SECRET` is high-entropy** (≥ 256 bits), used only for IHT signing.
3. **`HERMES_HMAC_SECRET` and `TELEGRAM_HANDOFF_SECRET` are distinct secrets.** Compromise of one does not compromise the other.
4. **Clock skew** between Telegram servers, backend, and Hermes is < 30 s; `iat <= now` tolerates small future offsets.
5. **No IHT is stored in plaintext logs.** Structured logs record `jti` and validation results, never the full JWT.
6. **The Telegram bot account is under backend control** for conversational replies; those replies carry human-readable status only, never credentials.
7. **Hermes exposes the internal handoff ingest endpoint** (§8.4) and enforces `verifyHermesHMAC` on it.

---

## 12. Residual Risks (Revised)

| Risk | Likelihood | Impact | Acceptance |
|---|---|---|---|
| IHT stolen/replayed within 30 s window; exact original content executed | Low (requires interception on the internal leg) | Medium (bounded to exact original message) | Accepted — 30 s TTL + one-time consumption + message binding |
| Hermes compromise spends IHTs it legitimately delivered (≤ 30 s each, exact content only) | Low | Medium | Accepted — the design goal is identity-proof; the residual is content-bounded replay, not identity forgery |
| Ambiguous ledger states accumulate into a manual-review backlog (crash-heavy periods) | Medium | Low-Medium (delayed operations, no data corruption) | Accepted — automatic re-execution of unproven writes is explicitly NOT an option; backlog is operable |
| Delivery retry exhaustion → user must re-send command | Medium (network blips) | Low (conversation delay) | Accepted — re-send yields a fresh, fully-verified IHT; no degraded-security path |
| `TELEGRAM_HANDOFF_SECRET` compromise | Very Low | High (arbitrary IHT forgery) | Not accepted — immediate rotation + revocation of outstanding records |
| Telegram webhook secret compromise | Very Low | High (fake updates) | Not accepted — immediate rotation |
| Permanent unique `updateId` index build fails on pre-existing duplicates (R9) | Low-Medium | Low (issuance degrades to R8 status-based policy; migration deferred) | Accepted — deterministic recovery per §4.5.3 (verify → diagnose → human decision → retry); **no automatic duplicate deletion**; production creation requires separate approval |
| Historical `updateId` duplicates exist in production data (R9) | Unknown (not assumed absent) | Low-Medium (read-only audit records; no runtime breakage — dependent references correlate by value, §4.5.1) | Accepted — retain as audit history; authoritative-record rule (oldest `issuedAt`, tie lowest `_id`) is read-side only |

---

## 13. B2 Implementation File Impact (Design Only, Revised)

The following files **would** be created or modified in a future B2 implementation. **No implementation is performed in this document.**

| File | Action |
|---|---|
| `apps/backend/src/models/identityHandoff.model.ts` | New model per §4.2, incl. `updateKind`, `endpoint`, `deliveryId`, `deliveryAttempts`, `deliveryState`, `purpose`, `allowedAction`, `intentHash`; indexes: `jti` unique, **permanent unique `updateId` `{ updateId: 1 }` (R9; created only via the separately approved §4.5.3 migration, not by the implementation pass)**, `{status, expiresAt}` |
| `apps/backend/src/models/operationLedger.model.ts` | New model per §5.2: `operationId`, `stepId`, `jti`, `endpoint`, `action`, `userId`, `state` (`started`/`completed`/`failed`/`ambiguous`), `businessKey`, `evidenceEvictedRisk`, timestamps; unique `{operationId, stepId}` |
| `apps/backend/src/middleware/verifyIhs.middleware.ts` | New middleware implementing the full §3.3 sequence (all pre-consumption checks, then the atomic gate) |
| `apps/backend/src/config/commandRegistry.ts` | New: frozen Command Registry (§2.5) — registryKey → `{ zone, action, purpose, canonicalPayloadTemplate }`; loaded once, hash-pinned at startup |
| `apps/backend/src/services/operationEvidence.ts` | New: §5.3 helpers — `operationRef` derivation, the atomic `$push`/`$sort`/`$slice` UPDATE pattern, CREATE embedding, per-collection `$slice` sizing (§9.10) |
| `apps/backend/src/services/ihsDelivery.service.ts` | New: §3.1/§8.4 delivery job with `deliveryId`, retry budget, `deliveryState` updates |
| `apps/backend/src/controllers/telegramWebhook.controller.ts` | Modified: after `TelegramUpdateLog.create`, run IHT issuance + delivery enqueue; set log status `issued`/`failed` |
| `apps/backend/src/models/telegramUpdateLog.model.ts` | Modified: `status` enum extended (`issued`, `failed`) per §4.1; new declared field `normalizedContent` (§4.1, §4.7) |
| `apps/backend/src/services/issueReconciler.service.ts` | New: §4.7 periodic reconciler (30 s) — Query A orphan-log deferred issuance, Query B stranded-handoff delivery resume with persistent `deliveryId` |
| `apps/backend/src/routes/telegramIhs.routes.ts` | New route file: `POST /telegram/action`, `POST /telegram/session/assert` |
| `apps/backend/src/routes/telegramPairing.routes.ts` | Modified: `link` route takes `ihs` + `tokenHash`, no `telegramId` |
| `apps/backend/src/controllers/telegramPairing.controller.ts` | Modified: `linkTelegram` derives `telegramId` from consumed IHT `sub` |
| `apps/backend/src/controllers/telegramSession.controller.ts` (future) | Modified: `assert` accepts IHT only; mints distinct assertion `jti` |
| `apps/backend/src/index.ts` | Modified: mount IHT routes; `TELEGRAM_HANDOFF_SECRET` in required env |
| Hermes side (out of backend repo) | New internal endpoint `POST /internal/telegram/handoff` with `verifyHermesHMAC` + `deliveryId` dedup (§8.4) |

---

## 14. Readiness Verdict

**DESIGN APPROVED (R8) — R9 design amendment recorded; IMPLEMENTATION OF B2 NOT YET AUTHORIZED.**

R8 design review accepted the design: the four-zone Command Registry with NL action out of scope, bounded `operationEvidence` correlation, and IHT issuance crash recovery with persistent `deliveryId` are ratified. **R9 (B2 final correction, design amendment only)** records the review decisions: (A) the permanent unique index `{ updateId: 1 }` is accepted as the correction direction — superseding the R8 partial-unique filter — with deterministic read-only reconciliation of historical duplicates and a preconditioned, separately approved production migration; (B) `deliveryAttempts` is hardened to a crash-monotonic, atomically reserved counter. R9 adds acceptance criteria AC-3 and AC-4 (§16). Approval of all conditions remains conditional on their satisfaction in the B2 implementation pass. No source code, database schema, index, environment variable, deployment artifact, database deduplication, or webhook activation has been performed by this document or its revisions. B3 remains blocked pending separate authorization.

---

## 15. Revision Notes (Revision 2 — Change Log)

| # | Correction Area | What Changed in This Revision |
|---|---|---|
| R1 | IHT delivery (§2.4, new §3.1, §6, §8.4, §13) | Replaced "bot `sendMessage` of IHT to user" with a concrete backend → Hermes internal HTTP transport: `verifyHermesHMAC`-authenticated, `deliveryId`-keyed retries (20 s budget, exponential backoff), 200-ack semantics, Hermes-side duplicate dedup on `deliveryId`. The IHT is now explicitly never exposed to the Telegram user or the Telegram webhook response; the bot reply is human-readable status only. `IdentityHandoff` gains `deliveryId`/`deliveryAttempts`/`deliveryState`. |
| R2 | Single consumption authority (new §3.2, §8) | Declared `verifyIhs` the **only** consumer of IHTs, mounted on all three endpoints; endpoints only read `req.ihs`. Added `IdentityHandoff.endpoint` so first-presentation-wins is enforced and cross-endpoint replays are diagnosable (`already_consumed:<endpoint>`). §8.2/§8.3 contracts now show the IHT-only request shapes. |
| R3 | Validation ordering (§3.3, §3.4) | Reordered: signature → iss/aud → time → record lookup (read) → claim/record binding → payload-hash + updateKind + user-resolution checks → **atomic consume as the last, only mutating step** → context attach. Added the invariant "validation failure never spends a still-valid IHT" and updated the §3.4 table so pre-gate failures leave the record `issued` (V2/V3/V4/V6/V7/V8/V10 all unspend). |
| R4 | OperationLedger (new §5, §4.6, §12) | Separated `jti` / `operationId` / `stepId` with derivation rule (uuidv5 over backend-trusted values). Mandated **pre-write** ledger entries (`started`) with a unique `{operationId, stepId}` guard, post-write completion update, business-key correlation, and the explicit rule that **ambiguous states go to manual review and are never auto-re-executed** (correcting the Revision-1 claim that reconciliation "proves" write success). |
| R5 | §9 decisions | All eight questions converted from "Decision needed" to recommendation + alternatives + security impact + **APPROVAL NEEDED** flag (9.1–9.8). |
| R6 | Document consistency | Fixed dangling `§8.4` references (OperationLedger now §5; `§8.4` is the handoff delivery contract). `§4.1` now explicitly declares the B1→B2 `TelegramUpdateLog.status` enum extension (`issued`, `failed`) as a declared-not-implemented schema change. Required indexes listed in §4.2 without being created. Endpoint contracts (§8), sequence flows (§6), lifecycle (§4.3), crash recovery (§4.6/§5.4), and test matrix (§10) realigned to the single-consumption + pre-gate-validation model. |
| R7 | Test scenarios | Added V6 (bad payload leaves IHT unspent), V13/V14 (cross-endpoint single-consumption), D1–D5 (delivery retry + duplicate ack), TH1–TH5 (Hermes compromised, ambiguous ledger, manual review), C4 (crash after write with uncompleted ledger → manual review), I8 (partial-unique index behavior). |
| R8 | Final gap closure + R8 review finalization | (1) **Command Registry & four zones** (new §2.5): frozen backend-owned registry; zone 1 recognized commands carry `allowedAction` + `intentHash` + `purpose: "action"`; zone 2 pairing; zone 3 free text (`allowedAction = null`, usable only at `/telegram/session/assert`); zone 4 business execution. NL action explicitly **out of B2 scope** (new §9.9). New claims in §2.2 (`allowedAction`, `intentHash`, `purpose`); new `verifyIhs` pre-consumption checks and §3.4 failure rows (`ihs_purpose_mismatch`, `ihs_action_not_allowed`, `ihs_intent_mismatch`); T13 added. (2) **`operationEvidence` correlation (§5.1, §5.3, §5.4)**: replaced the single overwritable `operationRef` scalar with a bounded `operationEvidence` array written atomically with the business update (`$push`/`$sort`/`$slice 8`), UPDATE/CREATE patterns, 30-minute SLO window, auto-escalation with `evidence_evicted_risk`, new §9.10 sizing decision, §10.6 tests E1–E6. (3) **IHT issuance crash recovery (new §4.7)**: crash windows W1/W2/W3; 30 s reconciler Query A (deferred issuance from stored `normalizedContent`) and Query B (delivery resume with **persistent `deliveryId`**); five invariants (no two IHTs per `updateId`, no lost updates, no Telegram-redelivery dependency, no second IHT for already-issued updates, stable `deliveryId` across crash); `TelegramUpdateLog.normalizedContent` declared (§4.1); T14; tests I9–I11, D6, C7–C11. (4) **R8 approval recorded**: §14 verdict updated to "DESIGN APPROVED WITH IMPLEMENTATION CONDITIONS"; new §16 acceptance criteria (AC-1 `operationEvidence`, AC-2 issuance crash recovery). |
| R9 | B2 final correction — design amendment only (permanent `updateId` uniqueness + monotonic `deliveryAttempts`) | **(A) Permanent unique index (supersedes R8 §9.3 partial-unique position).** §4.2 index declaration rewritten: `updateId` is now a **permanent unique index `{ updateId: 1 }` with no partial filter** — exactly one `IdentityHandoff` per Telegram `updateId` in any status; the R8 IndexKeySpecsConflict post-note and the partial-index design are withdrawn. New **§4.5.1 historical-duplicate inventory & deterministic reconciliation**: duplicates in existing data are treated as read-only audit history — no deletion, no rewrite, no database deduplication; authoritative-record rule (oldest `issuedAt`, tie lowest `_id`) is read-side only; dependent references (always by `updateId` value, never by document id) are unaffected. New **§4.5.2 E11000 fail-closed policy** (historical vs concurrent diagnosis, no 5xx to Telegram). New **§4.5.3 precondition + recovery for index creation**: duplicate inventory precondition, autoIndex-OFF, background-build semantics, and a deterministic failure-recovery procedure (verify → diagnose → human decision → idempotent retry; **never** auto-delete duplicates to force the build; graceful degradation to R8 status-based policy until the index exists). Production index creation remains a **separately approved migration**; this pass creates nothing. W1/W2/W3 (§4.7) documented as compatible: the index only tightens the race outcome; crash windows and Query A/B behavior unchanged. §9.3, §12, §4.6, §4.7 invariants (new #6), §10 tests (I8/C6a/C12/DU1–DU6) realigned. **(B) Monotonic `deliveryAttempts`.** New **§4.5a concurrent delivery workers & single-writer guard**: the counter is defined as the number of HTTP delivery attempts that **started**; the next number is **reserved atomically** (`updateOne({ jti, deliveryAttempts: N }, { $inc: 1 })`) **before every outbound request**; a crash between reservation and send still counts the attempt; resume takes the next number; `deliveryId` and IHT `jti` are never changed; Hermes-side **persistent** dedup on `deliveryId` remains mandatory (advisory lease field for multi-process deployments). §3.1 retry policy, §4.6 crash table (two new rows), §4.7 Query B, new invariant §4.7-6, §10 tests (C13–C16). **No source code, test, production index, deduplication, deployment, restart, or webhook activation performed; B3 remains out of scope.** |

---

## 16. Implementation Acceptance Criteria (R8 Conditions, Extended by R9)

The R8 design approval is **conditional**. The B2 implementation pass is accepted only when all criteria below are satisfied and evidenced by automated tests. AC-1/AC-2 are the two implementation conditions recorded in the R8 review; **AC-3/AC-4 are the R9 (B2 final correction) conditions**.

**AC-1 — `operationEvidence` correlation (from §5.1, §5.3, §5.4, §9.10):**
Implementation MUST demonstrate, via automated tests (matrix §10.6 E1–E6):
1. **Atomicity** — `operationEvidence` entries land in the same single-document update/insert as the business fields; no state exists where evidence and business write diverge after a crash.
2. **Retention** — the bounded array (`$slice`, default 8, per-collection sizing per §9.10) deterministically retains the newest entries; eviction order and size bound (< 1 KB per document) are verified.
3. **Evidence preservation** — a subsequent operation (N+1) does not clobber the previous operation's (N) evidence within the SLO window.
4. **Correlation bound** — the 30-minute SLO window holds; entries past it escalate to `state: 'ambiguous'` with `evidence_evicted_risk: true` and route to manual review; **no automatic re-execution of any business write** on any path.

**AC-2 — IHT issuance crash recovery (from §4.7, §4.2):**
Implementation MUST guarantee, via automated tests (matrix I9–I11, D6, C7–C11):
1. **Concurrency safety for issuance** — concurrent issuance attempts (ingress or deferred) for the same `updateId` produce at most one outstanding `IdentityHandoff`; losers fail closed.
2. **Permanent unique index (R9 supersedes the R8 partial-filter wording)** — `updateId` index created as a **permanent unique index `{ updateId: 1 }` with no partial filter** (§4.2, §4.5.3), subject to the §4.5.3 precondition check (duplicate inventory reviewed, autoIndex OFF) and the failure-recovery procedure; a second outstanding IHT for an `updateId` is impossible in **any** status.
3. **E11000 handling** — duplicate-key errors during issuance/deferred issuance are caught, diagnosed (historical vs concurrent, §4.5.2), logged `failed`, and never surface as 5xx or as a second IHT.
4. **Persistent `deliveryId`** — `deliveryId` is minted once at issuance, stored in `IdentityHandoff`, and reused unchanged across crash-resume delivery (attempt increments only); Hermes dedup on `deliveryId` remains intact across backend restarts.

**AC-3 — Permanent `updateId` uniqueness and historical-duplicate reconciliation (R9, from §4.5, §9.3):**
Implementation MUST demonstrate, via automated tests (matrix §10 I8, C6a, C12, DU1–DU6) plus the migration precondition procedure:
1. **All-status rejection** — with the permanent unique index `{ updateId: 1 }` present, a second `IdentityHandoff` insertion for an existing `updateId` is rejected with E11000 for **every** status value (`issued`, `consumed`, `expired`, `revoked`); no second record ever lands.
2. **Concurrent issuance** — N concurrent issuance attempts (ingress and/or reconciler deferred-issuance) for the same `updateId` yield exactly **one** record; all losers fail closed, are logged `failed`, and no 5xx is returned to Telegram.
3. **Historical duplicate handling** — pre-existing duplicate `updateId` records are inventoried (read-only aggregation), **retained without deletion or rewrite** as audit history; the authoritative-record rule (oldest `issuedAt`, tie lowest `_id`) is applied read-side only; dependent references (by `updateId` value) are unaffected.
4. **Index-creation precondition and failure recovery** — creation of the production index follows §4.5.3 (precondition check, separate approval, background-build semantics) and the deterministic recovery path (verify → diagnose → human decision → idempotent retry); a failed build **never** triggers automatic duplicate deletion and degrades gracefully to the status-based policy. Production index creation is a separately approved migration, not part of the implementation pass.

**AC-4 — Monotonic `deliveryAttempts` (R9, from §3.1, §4.5a, §4.7):**
Implementation MUST guarantee, via automated tests (matrix §10 C13–C16, D6, C9):
1. **Definition** — `deliveryAttempts` equals the count of HTTP delivery attempts that **started** for the `deliveryId`; it is persisted on the `IdentityHandoff` record and is ever-non-decreasing.
2. **Atomic pre-request reservation** — every outbound delivery request is preceded by the atomic conditional increment `updateOne({ jti, deliveryAttempts: N }, { $inc: { deliveryAttempts: 1 } })`; the request carries the reserved number N+1. No HTTP request is sent without a completed reservation.
3. **Crash after reservation, before send** — the reserved-but-unsent number N is already persisted; after resume, the delivery reserves and sends **N+1** (the next number from the persisted counter); no number repeats and none is skipped into a reused value.
4. **Crash after send, before response** — attempt N stays counted; Hermes's persistent dedup on `deliveryId` ensures single processing; any later resume uses N+1-or-later; `deliveryId` and IHT `jti` are unchanged on all crash/retry paths.
5. **Concurrent workers** — two or more delivery workers racing on the same record never send the same attempt number; the conditional reservation admits exactly one reserver per number (single-writer guard, §4.5a); Hermes-side persistent dedup on `deliveryId` remains a mandatory backstop, not a substitute.

**Status:** conditions accepted by design review R8; **AC-3/AC-4 accepted by R9 (B2 final correction, design amendment only)**; all conditions to be verified in the B2 implementation pass. **Implementation of B2 remains unauthorized** until a separate approval is given. No part of this document authorizes source-code, schema, index, environment, deployment, or configuration changes; no production index is created, no database deduplication is performed, and no Telegram webhook may be activated. B3 remains out of scope.
