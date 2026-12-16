# STAGE 1B — ARCHITECTURE B MIGRATION & SECURITY DESIGN

## 1. Executive Summary

This document specifies the comprehensive migration and security design for transitioning from the Trusted Hermes Broker identity architecture (**Architecture A**) to **Independent Telegram Ingress (**Architecture B**)**. 

Under Architecture A, the Inventory Backend trusts Hermes to report which `telegramId` initiated a request. If Hermes is fully compromised, an attacker possessing `HERMES_HMAC_SECRET` can forge requests and impersonate any legitimately paired Telegram user. Architecture B introduces an isolated, independently trusted Telegram webhook verification layer that generates cryptographically signed **Identity Handoff Tokens (IHT)**, ensuring that Hermes can never forge or substitute verified Telegram sender identities.

---

## 2. Current Architecture A Security Limitations

### Baseline Architecture (Stage 1A)
- Hermes receives Telegram updates and forwards requests to Inventory Backend.
- Backend verifies HMAC (`X-Hermes-Signature`, `X-Hermes-Timestamp`, `X-Hermes-Nonce`, raw body hash).
- Backend resolves `telegramId` supplied in the request body to a `User` document.
- Backend issues a short-lived Session Assertion (JWT) tracked via `jti` in MongoDB (`TelegramSession`).

### Limitations
1. **Identity Injection at Hermes:** Hermes directly provides the `telegramId` (or resolves it locally). If Hermes is compromised, an attacker can substitute any paired `telegramId`, bypassing backend identity guarantees.
2. **HMAC Limits:** HMAC proves request integrity and service-level authenticity (that the caller knows `HERMES_HMAC_SECRET`), **not** user-level cryptographic identity origin.

---

## 3. Alternative Evaluation (B1 vs. B2 vs. B3)

| Evaluation Dimension | Option B1 — Ingress Inside Inventory Backend | Option B2 — Separate Ingress Service | Option B3 — Direct Backend Processing |
|---|---|---|---|
| **Description** | Inventory Backend acts as the direct webhook receiver for Telegram, validates signatures, creates handoffs, and passes control to Hermes. | A separate lightweight microservice receives Telegram webhooks, verifies secrets, signs handoffs, and forwards to Hermes. | Inventory Backend handles all Telegram updates directly; Hermes is bypassed or reduced to an optional assistant. |
| **Security** | High (backend owns webhook secret and identity verification). | High (isolated ingress service with zero database access). | Maximum (no middleman broker). |
| **Operational Complexity** | Low (uses existing Express backend infrastructure). | High (requires managing, building, and deploying a second service). | High (requires moving all bot conversation logic into backend). |
| **Credential Isolation** | Medium (stored in backend env). | High (isolated in ingress env). | High (stored in backend env). |
| **Migration Complexity** | Low (add ingress route to backend). | High (new container, networking, deployment). | High (rewrite bot communication layer). |
| **Recommendation** | **SELECTED (Option B1)** | Rejected (unnecessary microservice overhead in current monorepo scale). | Rejected (Hermes is designed as an agentic consumer). |

---

## 4. Recommended Architecture & Trust-Boundary Diagram

### Option B1 Selected: Ingress Within Inventory Backend
Inventory Backend hosts a dedicated webhook ingress route (`POST /api/v1/telegram/webhook`) that verifies Telegram's official webhook secret (`TELEGRAM_WEBHOOK_SECRET`). When a valid update arrives, the backend extracts the verified `telegramId`, generates a short-lived **Identity Handoff Token (IHT)**, and exposes it to Hermes via an internal secure channel or hands it to Hermes upon request.

```
[Telegram Servers] 
       │ (HTTPS Webhook POST + X-Telegram-Bot-Api-Secret-Token)
       ▼
[Inventory Backend Telegram Ingress] 
       │ (Verifies secret, extracts verified sender id & update_id, issues IHT)
       ▼
[Hermes Gateway] 
       │ (Receives IHT + Update payload)
       ▼
[Inventory Backend Action API] 
       │ (Verifies IHT signature, resolves User, enforces RBAC & Session Assertion)
       ▼
[Authorized Action Execution]
```

---

## 5. Trusted Identity Handoff Protocol (Identity Handoff Token - IHT)

### Claims Set
- `iss`: `inventory-backend-ingress`
- `aud`: `inventory-backend-action`
- `sub`: Verified Telegram `telegramId`
- `updateId`: Telegram `update_id` (replay protection)
- `jti`: Unique random UUID
- `iat`: Issued-at timestamp
- `exp`: Expiration timestamp (strict TTL: 30 seconds)

### Properties
- **Signed By:** Inventory Backend using `TELEGRAM_HANDOFF_SECRET` (isolated secret).
- **One-Time Consumption:** Tracked in MongoDB via `IdentityHandoff` collection using `jti` and `updateId` unique constraints.

---

## 6. Hermes Compromise Analysis Under Architecture B

If an attacker fully compromises Hermes Gateway (obtaining `HERMES_HMAC_SECRET` and cached tokens):
1. **Can the attacker impersonate another linked user?** **No.** To obtain a valid Identity Handoff Token (IHT), the request must originate from Telegram servers with the correct `X-Telegram-Bot-Api-Secret-Token` and be signed by the backend ingress. Hermes cannot forge an IHT for another user because it does not possess `TELEGRAM_HANDOFF_SECRET`.
2. **Can the attacker forge sender IDs?** **No.** Ingress extracts `telegramId` directly from the validated Telegram payload.
3. **Can the attacker replay handoffs?** **No.** Enforced by `updateId` unique indexes and `jti` session registry.

---

## 7. Stage 1A Impact Analysis

- **`user.model.ts`:** Retained without changes (`telegramId`, pairing fields).
- **`apiNonce.model.ts`:** Retained for service-to-service HMAC nonces.
- **`hermesAuth.middleware.ts`:** Retained for general Hermes API service authentication, but supplemented or superseded by IHT validation for identity-sensitive actions.
- **`telegramPairing.controller.ts` & `.routes.ts`:** Retained (pairing token generation and linking flow remain unchanged).
- **New Additions for Architecture B:** Telegram webhook ingress endpoint, IHT issuance logic, and IHT validation middleware.

---

## 8. Session Assertion & Mutation Security

- **Session Assertion:** Issued only after successful verification of the Identity Handoff Token (IHT).
- **Mutation Security:** Retains all Stage 1A confirmation state machine rules, binding every mutation to the cryptographically verified `telegramId` and resolved Inventory `userId`.

---

## 9. Infrastructure & Deployment Topology

- **Webhook Endpoint:** `POST /api/v1/telegram/webhook` exposed securely via HTTPS.
- **Secrets:** `TELEGRAM_WEBHOOK_SECRET` (Telegram verification) and `TELEGRAM_HANDOFF_SECRET` (IHT signing).
- **Network Isolation:** Backend container handles ingress directly; no separate ingress service required for Option B1.

---

## 10. Staged Migration Plan

- **Stage A:** Architecture & Trust-Boundary Design Approval (Current Stage).
- **Stage B:** Implementation of Telegram Webhook Ingress & IHT Issuance.
- **Stage C:** Integration of IHT Validation Middleware in Backend Actions.
- **Stage D:** Security Testing & Penetration Simulation (Identity Spoofing tests).
- **Stage E:** Production Deployment & Controlled Rollout.

---

## 11. Security Test Matrix

| # | Test Scenario | Test Type | Expected Outcome |
|---|---|---|---|
| 1 | Valid Telegram Webhook | Integration | Valid IHT issued |
| 2 | Invalid Webhook Secret | Unit / Security | Reject (401 Unauthorized) |
| 3 | Forged Telegram Sender ID | Integration | Ingress extracts true sender ID from signed payload; spoofing fails |
| 4 | Compromised Hermes attempting identity substitution | Integration | Backend rejects request lacking valid ingress-signed IHT |
| 5 | Replayed Identity Handoff Token | Integration | Reject (401 / Duplicate updateId) |

---

## 12. Final Readiness Verdict

**ARCHITECTURE B (OPTION B1) DESIGN COMPLETE — READY FOR HUMAN DESIGN REVIEW**

- The design successfully resolves the trust-boundary vulnerability of Architecture A by introducing cryptographically bound Identity Handoff Tokens issued by an independent ingress layer within the backend.
- **No code or configuration has been modified.**
