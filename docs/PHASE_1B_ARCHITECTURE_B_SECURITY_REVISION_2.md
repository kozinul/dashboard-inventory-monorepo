# STAGE 1B — ARCHITECTURE B SECURITY REVISION 2

**MODE: READ-ONLY — DESIGN CORRECTION ONLY — NO IMPLEMENTATION**

## Executive Summary

This document (`docs/PHASE_1B_ARCHITECTURE_B_SECURITY_REVISION_2.md`) provides the definitive security hardening and architectural revision for Architecture B of the Inventory Telegram Integration. It addresses all independent human review findings (SEC-01 through SEC-08), closing critical residual risks regarding Identity Handoff Token (IHT) theft, message payload binding, atomic replay protection, secure pairing migration, credential custody, and session assertion compatibility.

---

## SEC-01 — IHT Theft and Abuse (Message Payload Binding & Non-Repudiation)

### Threat Scenario
A compromised Hermes Gateway intercepts a valid, unexpired Identity Handoff Token (IHT) issued for user Alice. The attacker attempts to replay or substitute this IHT to execute unauthorized commands (e.g., disposal approval or stock adjustment) on behalf of Alice.

### Architectural Defense: Cryptographic Message Binding
An IHT alone is **not** an authorization ticket for arbitrary commands. To prevent stolen IHT abuse, Architecture B mandates **Cryptographic Message Payload Binding**.

1. **Message Hash inclusion (`messageHash`):** The IHT must include a cryptographic hash of the exact incoming Telegram text/command payload:
   $$\text{messageHash} = \text{sha256}(\text{normalized\_text\_or\_payload})$$
2. **Action API Verification:** When Hermes submits an action request to Inventory Backend accompanied by an IHT and a command payload, the backend validates:
   - Signature, issuer, audience, and expiry of the IHT.
   - Exact match between `sha256(request.body.payload)` and the `messageHash` embedded within the verified IHT.
3. **Result:** Even if an attacker steals Alice's IHT, they **cannot** use it to execute any command other than the exact original Telegram message sent by Alice. Any modification of the command payload results in a hash mismatch and immediate rejection (HTTP 401/403).

---

## SEC-02 — Message Binding & Ingress Processing

### Required Claims in Identity Handoff Token (IHT)
- `iss`: `inventory-backend-ingress`
- `aud`: `inventory-backend-action`
- `sub`: Verified Telegram `telegramId`
- `updateId`: Telegram `update_id` (replay protection)
- `chatId`: Telegram `chat_id`
- `messageId`: Telegram `message_id`
- `messageHash`: SHA-256 hash of the normalized message content
- `jti`: Unique session/handoff UUID
- `iat`: Issued-at timestamp
- `exp`: Expiration timestamp (strict TTL: 30 seconds)

### Ingress & Backend Flow
1. **Webhook Ingress:** Inventory Backend receives webhook from Telegram directly. Validates `X-Telegram-Bot-Api-Secret-Token`.
2. **Storage of Webhook Proof:** Ingress records `updateId` in the `TelegramUpdateLog` collection with a unique index to ensure deduplication.
3. **Command Processing:** Hermes receives the verified IHT and normalized command structure from the Ingress handler. Hermes cannot modify the command without invalidating the `messageHash`.
4. **Direct Command Processing Consideration:** While fully parsing all inventory domain logic inside the webhook ingress is possible, keeping ingress strictly focused on verification, deduplication, and IHT issuance maintains separation of concerns while routing actual business execution through Hermes and Backend Action APIs.

---

## SEC-03 — Atomic Replay Protection & Lifecycle Separation

Architecture B establishes four distinct lifecycles with independent storage and enforcement mechanisms:

| Lifecycle Phase | Identifier / Key | Storage Model | Uniqueness / Atomicity | Failure Behavior |
|---|---|---|---|---|
| **1. Telegram Update Deduplication** | `updateId` | `TelegramUpdateLog` | Unique index on `updateId` | Fail closed (duplicate updates dropped) |
| **2. IHT One-Time Consumption** | `jti` | `IdentityHandoff` | Unique index on `jti`, consumed flag / TTL | Fail closed (already consumed = 401) |
| **3. Session Assertion** | `jti` | `TelegramSession` | Unique index on `jti`, TTL 10m post-expiry | Fail closed (revoked/missing = 401) |
| **4. Business Operation Idempotency** | `operationId` / `idempotencyKey` | `OperationLedger` | Unique index on business key | Fail closed (duplicate action prevented) |

### MongoDB Availability & Fail-Closed Guarantee
If MongoDB is unavailable during any validation phase, the middleware immediately rejects the request with HTTP 500 / 401 (Fail Closed). No request proceeds on database timeout or connection failure.

---

## SEC-04 — Stage 1A Pairing Migration (`POST /api/v1/telegram/pairing/link`)

### Security Refinement for Pairing Link
Under Architecture B, the `pairing/link` endpoint is restructured to eliminate client-side Telegram ID selection:

1. **Incoming Request:** The pairing link request must be accompanied by a valid, ingress-verified IHT or originate from the verified Telegram webhook flow where the user clicks a deep-linked pairing URL containing a secure pairing token.
2. **Ingress Association:** The `telegramId` is extracted **exclusively** from the verified IHT, never from an unauthenticated request body parameter.
3. **Atomic User Binding:**
   - Matches pairing token hash on the target User document.
   - Verifies expiration (`telegramPairingExpiresAt > now`).
   - Verifies active status (`isActive === true`, `status === 'Active'`).
   - Checks that the extracted `telegramId` is not already bound to another account (enforced by unique sparse index).
   - Atomically sets `telegramId` and unsets pairing token fields.
4. **Conflict Prevention:** Concurrent requests attempting to consume the same pairing token or bind the same Telegram ID fail safely via MongoDB unique constraints and atomic find-and-update operators (`$and` conditions).

---

## SEC-05 — Telegram Bot Credential Custody

### Credential Separation and Boundaries
- **Telegram Bot Token:** Owned **exclusively** by Inventory Backend Ingress. Hermes does not need or hold the Telegram Bot Token for receiving webhooks; Hermes interacts with Telegram only via backend-approved channels or specialized worker endpoints if required, but webhook ingestion belongs entirely to Backend.
- **`TELEGRAM_WEBHOOK_SECRET`:** Owned by Backend Ingress to validate Telegram webhook signatures.
- **`TELEGRAM_HANDOFF_SECRET`:** Owned by Backend Ingress/Issuer; used to sign IHTs.
- **`HERMES_HMAC_SECRET`:** Shared exclusively between Hermes and Inventory Backend for service-to-service communication.
- **`TELEGRAM_SESSION_SECRET`:** Owned exclusively by Inventory Backend to sign Session Assertions.

### Compromise Impact Analysis
If Hermes is fully compromised:
- Attacker obtains `HERMES_HMAC_SECRET` and cached Session Assertions.
- Attacker **does not** obtain Telegram Bot Token, `TELEGRAM_WEBHOOK_SECRET`, or `TELEGRAM_HANDOFF_SECRET`.
- Therefore, attacker cannot forge valid IHTs or spoof incoming Telegram webhooks.

---

## SEC-06 — Session Assertion Compatibility

### Compatibility & Enforcement Rules
- **Issuer / Audience:** `iss: inventory-backend`, `aud: inventory-backend`.
- **Subject (`sub`):** Inventory User ID (ObjectId).
- **Telegram Binding:** Verified against User document `telegramId` on every request.
- **Lifetime:** Maximum 60 seconds.
- **Revocation:** Checked live against `TelegramSession.revoked` and User active status (`isActive`, `status`).
- **No Arbitrary Issuance:** Hermes can never request a Session Assertion by supplying an arbitrary `telegramId` or `userId`. Assertions are issued only upon presentation of a valid, ingress-verified IHT matching the paired user binding.

---

## SEC-07 — Final Threat Model

| Threat / Attack Vector | Impact | Architectural Mitigation | Residual Risk |
|---|---|---|---|
| **Compromised Hermes** | Full API execution as attacker's own paired account | IHT cryptographic binding & backend ingress validation | Limited to attacker's own paired account privileges |
| **Stolen IHT** | Unauthorized command execution | `messageHash` binding (can only execute exact original message) | 30-second window before IHT expiry |
| **Modified Telegram Message** | Command tampering by middleman | SHA-256 `messageHash` validation in IHT | None (mismatch fails closed) |
| **Replayed Webhook** | Duplicate command execution | `TelegramUpdateLog` unique index on `updateId` | None (duplicates rejected) |
| **Replayed IHT** | Second execution using old IHT | One-time consumption flag + `jti` unique index | None (replays rejected) |
| **Concurrent IHT Consumption** | Race condition double execution | Atomic MongoDB update operations ($set / $inc) | None |
| **Stolen Bot Token** | Bot impersonation / webhook hijack | Bot Token isolated in backend; Hermes lacks token | None at backend |
| **Revoked Telegram Account** | Unauthorized continued access | Live DB check on every request (`telegramId` & `isActive`) | Revoked instantly on next request |
| **Inactive Inventory User** | Suspended user access | Strict `isActive: true` & `status === 'Active'` check | Rejected instantly |
| **Unauthorized Branch Access** | Cross-branch data read/write | Live branch scope enforcement in controllers | Legacy query residual risk (mitigated by review) |
| **MongoDB Unavailable** | System failure / outage | Fail-closed middleware design (HTTP 500/401) | Temporary availability degradation |
| **Backend Crash During Op** | Inconsistent state | Transaction logs / `OperationLedger` idempotency | Recoverable via idempotency key |

---

## SEC-08 — Migration Impact Analysis (Stage 1A Files)

| File Path | Status | Action / Impact under Architecture B |
|---|---|---|
| `apps/backend/src/models/user.model.ts` | **Retained** | Schema unchanged (`telegramId` unique sparse index, pairing fields). |
| `apps/backend/src/models/apiNonce.model.ts` | **Retained** | Service-to-service HMAC nonces preserved. |
| `apps/backend/src/middleware/hermesAuth.middleware.ts` | **Retained** | HMAC authentication preserved for backend-to-hermes service calls. |
| `apps/backend/src/controllers/telegramPairing.controller.ts` | **Modified** | Restructured to ensure `telegramId` is derived exclusively from verified IHT during linking. |
| `apps/backend/src/routes/telegramPairing.routes.ts` | **Retained** | Routes preserved with strengthened middleware bindings. |
| `apps/backend/src/config/db.ts` | **Retained** | `autoIndex` settings preserved. |
| `apps/backend/src/index.ts` | **Modified** | Added webhook ingress endpoint mount (`POST /api/v1/telegram/webhook`). |

---

## Final Readiness Verdict

**ARCHITECTURE B SECURITY REVISION 2 — READY FOR FINAL HUMAN SIGN-OFF**

- All human review findings (SEC-01 through SEC-08) have been fully addressed with cryptographic message binding, atomic lifecycle separation, strict credential isolation, and robust fail-closed safeguards.
- **Zero code changes have been executed.** All files remain in strict compliance with the read-only design phase.
