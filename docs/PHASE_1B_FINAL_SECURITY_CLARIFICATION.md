# STAGE 1B — FINAL SECURITY DESIGN CLARIFICATION REPORT

This document provides rigorous clarification and security evaluation for the four core security areas of the Stage 1B Session Assertion Architecture (`docs/PHASE_1B_SESSION_ASSERTION_DESIGN.md`).

---

## 1. JTI Lifecycle & Assertion Reuse

### Answers to Clarification Questions
1. **API Requests per Assertion:** One assertion (with a unique `jti`) is permitted for **multiple API requests** during its short validity window.
2. **Distinguishing Reuse vs. Replay:** Because assertions are short-lived (maximum 60 seconds) and cryptographically signed, legitimate reuse within that 60-second window is validated against the backend session registry (`TelegramSession`), user active status, and Telegram binding on every request. Replays of expired assertions are rejected by JWT expiration (`exp`). Replays of revoked assertions are rejected by the registry `revoked: true` flag.
3. **`jti` Classification:** `jti` acts as a **session issuance identifier** (a session handle), **not** a one-time request nonce. Treating `jti` as a one-time request nonce would break multi-step conversational flows or batched API calls made by Hermes within the same 60-second window.
4. **Lifecycle Timeline:**
   - **Created:** Upon successful Hermes HMAC verification and Telegram ID lookup in `POST /api/v1/telegram/session/assert`.
   - **Activated:** Immediately upon generation and database persistence in the `TelegramSession` collection.
   - **Revoked:** Explicitly when unlinking Telegram, deactivating a user, changing user status away from `Active`, or via administrative revocation.
   - **Expired:** Automatically when `exp` timestamp is reached (max 60s) and cleaned up via MongoDB TTL index.
5. **Concurrent API Requests:** Handled safely. Multiple concurrent requests using the same valid `jti` will all succeed if the session is valid, active, and unrevoked, because validation performs read-only checks against the session registry and User model.
6. **Stolen Assertion Risk:** If an assertion is intercepted while valid, an attacker can make authenticated API requests for up to the remaining duration of the 60-second window.

### Recommended Design Decision
- **Assertion Lifetime:** Maximum 60 seconds.
- **Reuse Model:** `jti` is a session identifier allowing reuse within the 60-second window. Every API request independently validates signature, issuer, audience, expiry, registry status (`revoked: false`), current user status (`isActive: true`, `status: 'Active'`), and Telegram binding (`user.telegramId === assertion.telegramId`).
- **Justification:** Balances high security (ultra-short 60s exposure window, instant revocation) with practical agent utility (allowing rapid sequential tool calls or API queries without hammering the issuance endpoint for every single HTTP request).

---

## 2. Immediate Revocation

### Answers to Clarification Questions
1. **Causes of Revocation:** Telegram unlinking (`POST /telegram/pairing/unlink`), user deactivation (`isActive = false`), status change away from `'Active'`, Telegram ID rebinding, user deletion, or session secret rotation.
2. **Middleware Detection:** Session middleware queries the `TelegramSession` collection for `jti` and checks `revoked: true` or missing document, then queries the `User` model to verify `isActive` and `status === 'Active'`.
3. **Frequency of Check:** **Checked on every single authenticated API request.**
4. **Registry Outage Behavior:** **Fail closed (500 / 401 Unauthorized).** If MongoDB is unreachable, session validation must reject the request rather than failing open.
5. **Cached Authorization Risk:** No authorization data (role, permissions, branchId) is cached inside the JWT. Every request fetches fresh user data from the database, eliminating stale authorization risk.
6. **Multiple Active Sessions:** Supported. A user may have multiple valid assertions (e.g., across different Hermes worker threads or conversations), each with a distinct `jti`. Revocation targets either a specific `jti` (for session termination) or all sessions associated with a `userId` / `telegramId` (e.g., during unlinking or deactivation via `TelegramSession.updateMany({ userId }, { $set: { revoked: true } })`).

### Mandatory Requirement Compliance
- MongoDB TTL deletion is strictly for database storage cleanup (reclaiming disk space from expired documents). **Authorization enforcement relies exclusively on explicit boolean flags (`revoked: true`), expiration checks (`exp < now`), and database lookups**, never on document absence due to TTL deletion.

---

## 3. Current RBAC & Branch Authorization

### Answers to Clarification Questions
1. **Request-Level Re-evaluation:** **Yes.** Every request re-evaluates user status, role, custom permissions, and branch scope from the database.
2. **Permission Changes:** Applied instantly on the very next API request, because roles and custom permissions are queried live from the `User` model.
3. **Branch Reassignment:** Applied instantly on the next API request.
4. **Superuser / System Admin Bypass:** Fully consistent with existing backend middleware (`checkPermission`, `checkAnyPermission`, `auth.middleware.ts`), where `superuser` and `system_admin` roles bypass standard resource checks.
5. **Branch-Scoped Queries:** Enforced by filtering queries with `branchId` derived from the verified `req.user.branchId` (unless superuser).

### Residual Risk Analysis
- While controllers and middleware are designed to enforce branch isolation, any legacy or unmigrated query that omits `branchId` filtering represents a residual risk (mitigated globally by existing repository RBAC patterns).

---

## 4. Compromised Hermes Gateway Threat Analysis

Assuming an attacker has complete control of Hermes Gateway, including `HERMES_HMAC_SECRET`, cached assertions, and API credentials:

1. **Telegram User Impersonation:** The attacker **can** impersonate any currently linked (paired) Telegram user, because they can forge valid HMAC headers and request assertions or make API requests on behalf of those paired users.
2. **Arbitrary User ID Request:** **No.** The assertion issuance endpoint requires `telegramId`. The backend resolves the `userId` exclusively from the database binding associated with that `telegramId`. An attacker cannot supply an arbitrary `userId`.
3. **Cross-Branch Access:** **Restricted.** The attacker can only access data belonging to the branch assigned to the compromised user(s). If they compromise a user assigned to Branch A, they cannot access Branch B data unless that user is a superuser.
4. **Mutations:** The attacker can perform any mutation that the compromised user's role and custom permissions permit (e.g., creating maintenance tickets, assigning assets). Destructive operations are limited by RBAC.
5. **Prevention of Arbitrary Identity Selection:** Backend-enforced database mapping (`telegramId` → `User`). The client (Hermes) cannot inject `userId`.
6. **Maximum Residual Data Exposure:** Data belonging to branches and resources authorized for the specific paired users compromised at Hermes.
7. **Post-Compromise Protections:**
   - HMAC secret rotation (`HERMES_HMAC_SECRET`).
   - Session secret rotation (`TELEGRAM_SESSION_SECRET`), instantly invalidating all active assertions.
   - Administrative unlinking or deactivation of affected user accounts.
8. **Emergency Response:** Immediately rotate `HERMES_HMAC_SECRET` and `TELEGRAM_SESSION_SECRET`, revoke all active sessions in `TelegramSession`, and audit audit logs (`AuditLog`).

---

## 5. Registry & Storage Design

### MongoDB Schema: `TelegramSession`
```typescript
const telegramSessionSchema = new mongoose.Schema({
    jti: { type: String, required: true, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    telegramId: { type: String, required: true, index: true },
    revoked: { type: Boolean, default: false, index: true },
    expiresAt: { type: Date, required: true }
});

// TTL index for automatic storage cleanup (10 minutes after expiration)
telegramSessionSchema.index({ expiresAt: { expireAfterSeconds: 600 } });
```

- **Unique Index:** `jti` is strictly unique (`unique: true`).
- **TTL Index:** `expiresAt` with `expireAfterSeconds: 600` ensures expired records are purged by MongoDB's background thread without affecting active authorization logic.
- **Atomicity:** Handled via Mongoose/MongoDB atomic operations.
- **Registry Outage:** If MongoDB fails, requests fail closed (HTTP 500 / 401).
- **Redis Requirement:** **Optional / Unnecessary**. MongoDB already provides single-document atomicity, unique indexes, TTL indexing, and high availability in this monorepo architecture, avoiding unnecessary infrastructure complexity.

---

## 6. Comprehensive Test Matrix

| # | Test Scenario | Test Type | Expected Outcome |
|---|---|---|---|
| 1 | Valid assertion with active user | Integration | Success (200 OK) |
| 2 | Expired assertion (`exp` passed) | Unit / Integration | Reject (401 Unauthorized) |
| 3 | Invalid JWT signature | Unit | Reject (401 Unauthorized) |
| 4 | Wrong issuer (`iss`) | Unit | Reject (401 Unauthorized) |
| 5 | Wrong audience (`aud`) | Unit | Reject (401 Unauthorized) |
| 6 | Unknown `jti` not in registry | Integration | Reject (401 Unauthorized) |
| 7 | Revoked `jti` (`revoked: true`) | Integration | Reject (401 Unauthorized) |
| 8 | Reused valid assertion within TTL | Integration | Success (200 OK) |
| 9 | Concurrent requests with same assertion | Integration | All succeed if valid |
| 10 | User deactivation (`isActive: false`) | Integration | Instant rejection (401) |
| 11 | User status change (e.g. 'Inactive') | Integration | Instant rejection (401) |
| 12 | Telegram unlinking | Integration | Instant revocation & rejection |
| 13 | Telegram ID rebinding | Integration | Old session rejected |
| 14 | Role change during session | Integration | Fresh role evaluated on next request |
| 15 | Custom permission change | Integration | Fresh permissions evaluated on next request |
| 16 | Branch reassignment | Integration | New branch scope applied instantly |
| 17 | Database outage during validation | Integration | Fail closed (500 / 401) |
| 18 | HMAC secret compromise | Integration | Attacker cannot forge assertions without session secret |
| 19 | Arbitrary user impersonation attempt | Integration | Blocked (backend maps telegramId strictly) |
| 20 | Cross-branch data access attempt | Integration | Blocked by branch scope enforcement |

---

## 7. Final Verdict

**VERDICT: PASS WITH CONDITIONS**

- All architectural and security questions are fully answered and resolved.
- **Conditions for Future Implementation (Stage 1C):**
  1. Integration tests covering concurrency, instant revocation, and database outage fail-closed behavior must be implemented alongside code.
  2. `TELEGRAM_SESSION_SECRET` must be provisioned securely in production.
  3. MongoDB `TelegramSession` indexes must be verified upon deployment.
