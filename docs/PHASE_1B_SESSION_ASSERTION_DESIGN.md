# STAGE 1B — SESSION ASSERTION ARCHITECTURE & SECURITY DESIGN

## 1. Executive Summary & Architecture Overview

This document specifies the Session Assertion architecture for Phase 4B Stage 1B of the Inventory App Telegram integration. It defines how the Hermes Telegram Bot establishes secure, short-lived user sessions after successful Phase 1A Identity Pairing (`telegramId` bound to `User`).

### Core Design Principles
- **Backend as Ultimate Authority:** The Inventory Backend is the sole authority for identity, roles, permissions, branch scopes, and active status. Hermes is strictly a trusted transport/identity broker.
- **Zero Trust in Hermes for Authorization Claims:** Hermes never supplies `userId`, `branchId`, or `role`. The backend derives all authorization contexts exclusively from the bound `telegramId` via authenticated HMAC service requests.
- **Defense in Depth:** Combines Stage 1A HMAC service authentication (`X-Hermes-Signature`, `X-Hermes-Timestamp`, `X-Hermes-Nonce`, raw body hashing), short-lived cryptographically signed Session Assertions (maximum 60-second TTL), and database-backed `jti` session tracking.

---

## 2. Trust Boundary & Request Flow

```
[Telegram User] 
       │ (Sends message / command)
       ▼
[Hermes Gateway] 
       │ (Signed HTTP POST with HMAC + telegramId)
       ▼
[Inventory Backend (HMAC Middleware)] 
       │ (Verifies HMAC, Timestamp, Nonce, Raw Body)
       ▼
[Telegram Pairing Resolver] 
       │ (Resolves bound User by telegramId, verifies isActive & status === 'Active')
       ▼
[Session Assertion Issuer] 
       │ (Generates short-lived signed JWT session assertion with unique jti, TTL 60s)
       ▼
[Authorized Inventory Action Execution]
```

### Trust Boundary Analysis
1. **Telegram User → Hermes Gateway:** Hermes trusts Telegram via Telegram Bot API webhook verification (`X-Telegram-Bot-Api-Secret-Token`).
2. **Hermes Gateway → Inventory Backend:** Authenticated via HMAC-SHA256 (`HERMES_HMAC_SECRET`). HMAC proves the request originates from the authorized Hermes Gateway service, not an arbitrary client.
3. **Inventory Backend Processing:** The backend resolves the Telegram ID (`telegramId`) found in the authenticated payload, queries the database for the bound `User`, verifies account status (`isActive: true`, `status: 'Active'`), and issues a short-lived Session Assertion (`exp: now + 60s`).
4. **Compromise Mitigation (Hermes Compromised):** If Hermes Gateway is compromised, an attacker can send validly signed HMAC requests for any *validly paired* Telegram ID. However, the attacker cannot:
   - Impersonate *unpaired* or *unlinked* users.
   - Inject arbitrary `userId`, `branchId`, or `role` headers (the backend ignores any client-supplied user parameters and resolves them strictly from the database mapping).
   - Reuse expired session assertions (TTL ≤ 60s, `jti` single-use tracking).

---

## 3. Session Assertion Issuance & Token Structure

### Required Claims
```json
{
  "iss": "inventory-backend",
  "aud": "inventory-backend",
  "sub": "650123456789abcdef012345",
  "telegramId": "123456789",
  "jti": "uuid-v4-random-nonce",
  "iat": 1780000000,
  "exp": 1780000060
}
```

### Secret Key Segregation
- `JWT_SECRET`: Used for web UI user authentication sessions (long-lived, e.g., 30d).
- `HERMES_HMAC_SECRET`: Used for Hermes → Backend service HMAC authentication.
- `TELEGRAM_SESSION_SECRET`: Dedicated, high-entropy secret exclusively used for signing and verifying Telegram Session Assertions.

### Algorithm Evaluation: HS256 vs RS256
- **Recommendation:** **HS256** (HMAC-SHA256).
- **Reasoning:** Since the Inventory Backend both *issues* and *validates* the Session Assertions (there are no decentralized microservices or external third-party verifiers in this monorepo deployment), HS256 provides strong cryptographic integrity with zero public key distribution overhead, eliminating key management complexity.

### Omission of Authoritative Authorization Claims
Claims such as `role`, `branchId`, `departmentId`, and `permissions` are **deliberately omitted** from the Session Assertion payload. 
- *Why:* Including them in a JWT risks stale authorization data if a user's role or branch is modified during the 60-second window. 
- *Resolution:* The Session Assertion contains only `sub` (User ID) and `telegramId`. Protected routes fetch the fresh user record from the database or validate status on every request.

---

## 4. Session Validation & Registry (jti Tracking)

### Session Registry Design
To prevent replay attacks, stolen token reuse, and support instant revocation upon unlinking or user deactivation, every issued assertion `jti` is tracked in MongoDB via a dedicated `TelegramSession` model.

#### Model Schema: `TelegramSession`
- `jti`: String (unique, indexed)
- `userId`: ObjectId (ref: `User`, indexed)
- `telegramId`: String (indexed)
- `expiresAt`: Date (with MongoDB TTL index for automatic cleanup)
- `revoked`: Boolean (default `false`)

### Validation Sequence on Request
1. Decode and verify JWT signature using `TELEGRAM_SESSION_SECRET`.
2. Verify `iss === 'inventory-backend'`, `aud === 'inventory-backend'`.
3. Verify `exp` has not passed (strict max 60s window).
4. Query `TelegramSession` collection for `jti`:
   - If missing, revoked, or expired: **Reject (401 Unauthorized)**.
5. Query `User` by `sub` (`_id`):
   - If not found, `isActive !== true`, or `status !== 'Active'`: **Reject (401 Unauthorized)**.
   - If `user.telegramId` does not match assertion `telegramId` (e.g., unlinked or rebound in the interim): **Reject (401 Unauthorized)**.
6. Attach resolved user object to `req.user` and proceed to RBAC middleware.

---

## 5. Threat Model & Mitigations

| Threat | Mitigation | Residual Risk |
|---|---|---|
| **Compromised Hermes Gateway** | HMAC signature required; backend resolves user exclusively from bound `telegramId`; no client-supplied role/branch accepted. | Attacker can issue authorized commands as currently paired users until unlinked. |
| **Stolen Session Assertion** | Short TTL (max 60s); single-use or session registry check (`jti` tracking); backend re-verifies user active status. | Exposure window limited to < 60 seconds. |
| **Replayed Assertion** | `jti` uniqueness check in database registry; expired timestamp rejected. | None (blocked by backend registry and TTL). |
| **Telegram Account Unlinking** | Unlink action clears `telegramId` and marks active `TelegramSession` records as revoked. | None (subsequent requests fail binding check). |
| **User Deactivation (`isActive: false`)** | Validation middleware queries current User document; deactivation immediately invalidates all active sessions. | None. |
| **Role / Permission Changes** | Role/permissions are NOT stored in the JWT; fresh evaluation occurs on every request against the User model. | None. |
| **Branch Reassignment** | Branch ID resolved from fresh User model lookup per request. | None. |
| **Redis / Registry Outage** | Uses MongoDB (existing primary datastore) with unique index and TTL index. | Relies on MongoDB availability (same as application). |

---

## 6. Proposed API Contracts

### 1. Issue Session Assertion
- **Endpoint:** `POST /api/v1/telegram/session/assert`
- **Auth:** `verifyHermesHMAC` (Stage 1A HMAC middleware)
- **Request Body:**
  ```json
  {
    "telegramId": "123456789"
  }
  ```
- **Response (200 OK):**
  ```json
  {
    "success": true,
    "assertion": "eyJhbGciOiJIUzI1NiIsIn...",
    "expiresIn": 60
  }
  ```

### 2. Revoke Session
- **Endpoint:** `POST /api/v1/telegram/session/revoke`
- **Auth:** `verifyHermesHMAC`
- **Request Body:**
  ```json
  {
    "jti": "uuid-v4-random-nonce"
  }
  ```
- **Response (200 OK):**
  ```json
  {
    "success": true
  }
  ```

---

## 7. Implementation Readiness & Proposed File Impact

### Proposed New Files (Stage 1B Implementation - Future)
- `apps/backend/src/models/telegramSession.model.ts`
- `apps/backend/src/middleware/telegramSession.middleware.ts`
- `apps/backend/src/controllers/telegramSession.controller.ts`
- `apps/backend/src/routes/telegramSession.routes.ts`
- `apps/backend/tests/unit/telegramSession.test.ts`

### Unresolved Decisions & Prerequisites
1. Human review and approval of this Phase 1B design document.
2. Verification of `TELEGRAM_SESSION_SECRET` environment variable requirement.

---

## 8. Readiness Verdict

**DESIGN COMPLETE — READY FOR HUMAN REVIEW AND APPROVAL**
