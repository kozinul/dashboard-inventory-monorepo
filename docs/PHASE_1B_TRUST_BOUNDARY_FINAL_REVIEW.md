# STAGE 1B — CRITICAL TRUST-BOUNDARY VALIDATION REPORT

This document provides a rigorous security review of the trust boundaries between Hermes Gateway and Inventory Backend, specifically addressing the risk profile under complete Hermes Gateway compromise.

---

## 1. Critical Scenario Analysis (Compromised Hermes Gateway)

### Scenario Setup
An attacker achieves complete control of Hermes Gateway, obtaining:
- `HERMES_HMAC_SECRET`
- Telegram Bot API credentials
- Cached Session Assertions
- Full capability to construct and sign arbitrary HTTP POST requests directed at Inventory Backend with valid HMAC headers (`X-Hermes-Signature`, `X-Hermes-Timestamp`, `X-Hermes-Nonce`).

The attacker crafts an HTTP request to `POST /api/v1/telegram/session/assert` supplying the `telegramId` of another legitimately paired Inventory user (e.g., `telegramId: "987654321"` belonging to a senior technician or branch manager).

---

### Questions & Answers

1. **Does the backend accept telegramId supplied by Hermes when resolving the linked Inventory user?**
   - **Yes.** In Architecture A (Trusted Hermes Broker), the backend trusts Hermes to truthfully report which `telegramId` initiated the request. Since the attacker controls Hermes and possesses `HERMES_HMAC_SECRET`, the backend's HMAC middleware accepts the request as authentic service communication and proceeds to query the User model using the attacker-supplied `telegramId`.

2. **If yes, what independently proves that this Telegram ID belongs to the actual sender of a legitimate Telegram update?**
   - **Nothing.** Under total Hermes compromise, there is **no independent proof** at the Inventory Backend level that a real Telegram message was sent by that user. The backend relies entirely on the assumption that Hermes correctly authenticated the Telegram webhook update via Telegram's API token. Once Hermes is compromised, that assumption is broken.

3. **Can a compromised Hermes generate a valid assertion for another linked user?**
   - **Yes.** Because Hermes holds `HERMES_HMAC_SECRET` and can pass any valid paired `telegramId` in the request body, the backend will successfully resolve the target user, verify they are active, and issue a valid Session Assertion.

4. **Does the current architecture prevent this, or merely prevent Hermes from selecting an arbitrary Inventory userId?**
   - **It merely prevents Hermes from selecting an arbitrary Inventory `userId`.** The current architecture enforces a strict translation boundary: Hermes cannot say `userId: "12345"`. Instead, Hermes must say `telegramId: "987654321"`, and the backend maps that `telegramId` to `userId`. However, if the attacker can *choose any paired `telegramId`* from the database, they effectively select any paired user.

5. **What is the maximum realistic data exposure after Hermes compromise?**
   - The attacker can impersonate **any and all legitimately paired Telegram users** in the system. If paired users include branch managers or technicians across multiple branches, the attacker gains access to all data and operational workflows accessible to those users.

---

## 2. Architecture Comparison: Trusted Broker vs. Independent Ingress

| Evaluation Dimension | Architecture A — Trusted Hermes Broker (Current) | Architecture B — Independent Telegram Ingress |
|---|---|---|
| **Description** | Hermes receives Telegram updates, authenticates to Inventory Backend via HMAC, and supplies `telegramId`. | A dedicated, hardened Ingress service receives Telegram webhooks directly, verifies Telegram signatures, and communicates securely with Backend. Hermes is untrusted for identity assertions. |
| **Security Posture** | **Weaker.** Compromise of Hermes compromises all paired user identities. | **Stronger.** Hermes cannot forge identities because Telegram webhook verification is decoupled and handled by an isolated, hardened ingress layer. |
| **Operational Complexity** | Low (single integration channel). | Medium (requires an additional ingress microservice or dedicated webhook handler). |
| **Replay Protection** | Handled via nonces and timestamps at backend HMAC layer. | Handled at ingress and backend layers. |
| **Residual Risks** | Complete user impersonation upon Hermes compromise. | Compromise of the dedicated ingress service (mitigated by minimal attack surface). |

---

## 3. Recommended Trust Architecture

To achieve the highest security posture without over-engineering an immediate multi-service split, we formally recommend evolving toward **Architecture B (Independent Telegram Ingress)** or implementing a **Cryptographic Handoff Protocol** for future production deployment:

### Recommended Mitigation Strategy (Cryptographic Challenge-Handoff)
1. **Telegram Ingress Validation:** Webhook updates from Telegram are verified at the backend or a dedicated ingress using `TELEGRAM_WEBHOOK_SECRET`.
2. **Ephemeral Identity Handoff:** When a user interacts with the bot, the backend issues an ephemeral, single-use nonce challenge linked directly to the verified `update.message.from.id` during the Telegram webhook callback.
3. **No Raw Telegram ID Injection:** Hermes cannot initiate arbitrary assertions out-of-band merely by guessing or listing `telegramId`s. It must present proof of a recent interactive challenge originating from Telegram.

---

## 4. Additional Validation Confirmations

- **Branch Isolation:** Enforced at the controller/query level (`branchId` filters) in addition to User model loading. However, if an attacker successfully impersonates a user belonging to Branch A, they can access Branch A data. Cross-branch access is blocked unless the impersonated user has multi-branch or superuser privileges.
- **Current Permission Checks:** Performed live on every request via `checkPermission` / `checkAnyPermission` middleware.
- **Registry Failures:** Fail closed (HTTP 500 / 401).
- **Revoked Checks:** Independent of TTL cleanup (explicit `revoked: true` boolean check).
- **Assertion Bypass Prevention:** Session assertions do not bypass existing route authorization; `req.user` is populated from the assertion, and all standard RBAC middleware executes normally.

---

## 5. Required Changes to Stage 1B Design Document

The Stage 1B design document (`docs/PHASE_1B_SESSION_ASSERTION_DESIGN.md`) must be amended with a dedicated **"Hermes Compromise & Threat Mitigation"** section acknowledging that:
1. HMAC service authentication protects against network-level tampering and unauthorized external clients, **not** against a full compromise of the Hermes Gateway itself.
2. In the event of Hermes compromise, all paired `telegramId` mappings are exposed to impersonation.
3. Mitigation requires strict principle of least privilege for paired user roles, continuous audit logging (`AuditLog`), and rapid incident response (rotating secrets and revoking all active sessions).

---

## 6. Final Verdict

**VERDICT: PASS WITH CONDITIONS**

- The architecture correctly prevents arbitrary `userId` injection and ensures strict runtime RBAC enforcement.
- **Condition:** The monorepo team must acknowledge that Architecture A (Trusted Hermes Broker) inherently trusts Hermes to report `telegramId` accurately. In a high-threat production environment, migrating to an independent Telegram webhook verification ingress (Architecture B) is strongly recommended to eliminate the risk of Hermes identity spoofing.
