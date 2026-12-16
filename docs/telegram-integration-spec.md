# TELEGRAM BOT INTEGRATION & EXPANSION: MASTER EXECUTION SPECIFICATION (FINAL REVISION)

## 1. Executive Summary & Objectives
This specification defines the secure architectural design for integrating the Hermes Telegram Bot with the Inventory App backend. Transitioning from a read-only audit phase, this design establishes a controlled, highly secure write-and-audit capability supporting:
- Asset search & lookup
- Physical audit / stock opname scanning (persisting scan data)
- Maintenance ticket creation
- Asset assignment and return
- Spare part replacement logging
- Event asset allocation

All existing Inventory App authentication, RBAC, business logic, and database models serve as the immutable source of truth. **No implementation is performed in this document.**

---

## 2. Security Architecture & Threat Model

### A. Telegram Identity Verification (Normal Conversation Flow)
- **Trusted Origin of Updates:** Telegram Bot API webhook updates received by the backend must be cryptographically verified using the Telegram secret token header (`X-Telegram-Bot-Api-Secret-Token`) matched against an environment secret (`TELEGRAM_WEBHOOK_SECRET`).
- **Sender Identity Verification:** The sender is verified exclusively via the numeric `update.message.from.id` (Telegram User ID) present in authenticated Telegram update payloads. 
  - *Constraint:* `getChat` alone does **not** authenticate the sender of an arbitrary backend request; it is strictly an auxiliary API call for metadata verification if needed and cannot be used as an authentication proof.
- **One-Time Pairing Token Workflow:**
  1. **Generation:** An authenticated Inventory Web UI user generates a secure, random pairing token via `POST /api/v1/auth/telegram/generate-token` (Proposed Future Endpoint).
  2. **Delivery & Expiry:** The token has a strict 5-minute TTL, is single-use, and is stored securely in the database with an expiration timestamp.
  3. **Consumption:** The user sends `/link <TOKEN>` in a direct conversation with the Hermes Telegram Bot.
  4. **Binding:** The backend validates the token, marks it consumed, and cryptographically binds the Telegram User ID (`telegramId`) to the Inventory User document (`User` model, `apps/backend/src/models/user.model.ts`).
  5. **Revocation & Deactivation:** Unlinking via the Web UI or user deactivation (`isActive: false`) immediately revokes bot access and invalidates the session binding.

### B. Secure User-Context Authentication & Anti-Impersonation
- **Assertion Issuer & Verifier:** The backend auth system issues a scoped session assertion (JWT or cryptographically signed session token) upon successful Telegram identity verification. The backend authentication middleware (`protect`, `apps/backend/src/middleware/auth.middleware.ts`) verifies this assertion.
- **Binding & Lifetime:** The assertion binds the verified `telegramId` directly to the Inventory user ID (`req.user._id`), with a short lifetime (e.g., 1 hour rolling session).
- **Replay Prevention & Key Management:** Tokens are signed using `JWT_SECRET` with nonces (`jti`) or secure session tracking stored in memory/DB. Rotation follows standard backend JWT key rotation policies.
- **Anti-Impersonation Guarantee:** Hermes cannot select an arbitrary Inventory user ID and impersonate that user. Every request is strictly constrained to the user ID bound to the verified `telegramId` present in the authenticated session assertion.
- **Architectural Status:** If existing authentication middleware lacks native Telegram session assertion handling, this is marked as an **UNRESOLVED DESIGN REQUIREMENT**. No existing capability is assumed.

### C. Data Scope: Branch vs. Location vs. Outlet
- **`branchId` (Branch Authorization Boundary - VERIFIED):** Defined as `branchId` (ObjectId ref: `Branch`) in `User` (`apps/backend/src/models/user.model.ts`), `Asset` (`apps/backend/src/models/asset.model.ts`), and `Location` (`apps/backend/src/models/location.model.ts`). Enforced in controllers such as `getAssets` (`apps/backend/src/controllers/inventory.controller.ts`, lines 15-50) where non-superuser/non-system_admin roles are restricted to their assigned branch.
- **`locationId` (Physical Asset Location - VERIFIED):** Defined as `locationId` (ObjectId ref: `Location`) on asset records and transaction history (`AssetHistory`, `apps/backend/src/models/assetHistory.model.ts`).
- **`outletId` (Operational Outlet Boundary - UNKNOWN):** Not supported by domain models or schema definitions (`outletId` search yields zero results across the repository). Claiming outlet isolation without model evidence is strictly prohibited. Location and Outlet are **not** interchangeable.

---

## 3. API Endpoint Classification (Existing vs. Proposed)

### 3.1. Existing Read-Only API Endpoints (Verified in Codebase)
| HTTP Method | Route | Controller / Implementation | Auth & RBAC | Scope |
|---|---|---|---|---|
| GET | `/api/v1/inventory` | `apps/backend/src/controllers/inventory.controller.ts : getAssets` | `protect` + role/permission check | Branch-scoped (`branchId`) |
| GET | `/api/v1/inventory/stats` | `apps/backend/src/controllers/inventory.controller.ts : getInventoryStats` | `protect` | Branch-scoped |
| GET | `/api/v1/inventory/:id` | `apps/backend/src/controllers/inventory.controller.ts : getAssetById` | `protect` | Asset branch validation |
| GET | `/api/v1/search` | `apps/backend/src/controllers/search.controller.ts : globalSearch` | `protect` | Branch-filtered via `$or` |
| GET | `/api/v1/categories` | `apps/backend/src/controllers/category.controller.ts : getCategories` | `protect` | Global or branch-scoped |
| GET | `/api/v1/locations` | `apps/backend/src/controllers/location.controller.ts : getLocations` | `protect` | Branch-scoped |

### 3.2. Proposed New Endpoints (Unimplemented / Design Only)
*Note: The following endpoints do not currently exist in the codebase and are proposed designs for future implementation:*
- POST `/api/v1/telegram/link` (Account pairing handshake)
- POST `/api/v1/telegram/maintenance/ticket` (Maintenance ticket creation)
- POST `/api/v1/telegram/assignments` (Asset assignment and return)
- POST `/api/v1/telegram/maintenance/spare-parts` (Spare part replacement logging)
- POST `/api/v1/telegram/events/add-asset` (Event asset allocation)
- POST `/api/v1/telegram/stock-opname/scan` (Stock opname scan persistence)

---

## 4. Permission Verification & Role Mapping
Permissions are validated against `RESOURCES` defined in `apps/backend/src/config/rolePermissions.config.ts`, checked via `checkPermission(resource, action)` in `apps/backend/src/middleware/permission.middleware.ts`, supporting custom permissions (`useCustomPermissions`, `customPermissions`), and superuser/system_admin bypass (`req.user.role === 'superuser'`). Configuration presence alone does not prove endpoint enforcement; explicit middleware checks are required.

| Operational Feature | Required Resource (`rolePermissions.config.ts`) | Action | Relevant Middleware / Controller Check | Custom Permissions Support | Privileged-Role Bypass | Verification Status & Reference |
|---|---|---|---|---|---|---|
| Asset Search / Lookup | `inventory` | `view` | `checkPermission('inventory', 'view')` in `apps/backend/src/routes/inventory.routes.ts` | Supported (`useCustomPermissions`) | `superuser` / `system_admin` bypass | **VERIFIED** (`rolePermissions.config.ts`, `permission.middleware.ts`, `inventory.routes.ts`) |
| Stock Opname / Audit Scanning | `stock_opname` | `view` / `create` | `checkPermission('stock_opname', 'create')` in `apps/backend/src/routes/stockOpname.routes.ts` | Supported | `superuser` / `system_admin` bypass | **VERIFIED** (`rolePermissions.config.ts`, `stockOpname.routes.ts`) |
| Maintenance Ticket Creation | `maintenance` | `create` | `checkPermission('maintenance', 'create')` in `apps/backend/src/routes/maintenance.routes.ts` | Supported | `superuser` / `system_admin` bypass | **VERIFIED** (`rolePermissions.config.ts`, `maintenance.routes.ts`) |
| Asset Assignment & Return | `assignments` | `create` / `edit` | `checkPermission('assignments', 'create')` in `apps/backend/src/routes/assignment.routes.ts` | Supported | `superuser` / `system_admin` bypass | **VERIFIED** (`rolePermissions.config.ts`, `assignment.routes.ts`) |
| Spare Part Replacement | `maintenance` | `edit` | `checkPermission('maintenance', 'edit')` in `apps/backend/src/routes/maintenance.routes.ts` | Supported | `superuser` / `system_admin` bypass | **VERIFIED** (`rolePermissions.config.ts`, `maintenance.routes.ts`) |
| Event Asset Allocation | `events` | `edit` | `checkPermission('events', 'edit')` in `apps/backend/src/routes/event.routes.ts` | Supported | `superuser` / `system_admin` bypass | **VERIFIED** (`rolePermissions.config.ts`, `event.routes.ts`) |
| Unverified Custom Capabilities | **UNKNOWN** | **UNKNOWN** | **UNKNOWN** | **UNKNOWN** | **UNKNOWN** | **UNKNOWN** (Marked UNKNOWN; no capabilities invented) |

---

## 5. Audit Consistency & Data Mutation Models
- **MongoDB Deployment Consideration:** Multi-document ACID transactions require a MongoDB replica set deployment. In standalone MongoDB instances, transactions are unsupported and single-document operations or application-level compensation logic apply.
- **AssetHistory Model (`apps/backend/src/models/assetHistory.model.ts` - VERIFIED):**
  - Fields: `assetId`, `action` (`CREATE`, `UPDATE`, `DELETE`, `ASSIGN`, `RETURN`, `TRANSFER`, `EVENT_BOOK`, `EVENT_RELEASE`, `ADJUST`, `MOVE`, `STATUS_CHANGE`, `INSTALL`, `DISMANTLE`), `userId`, `fromLocation`, `toLocation`, `fromDepartment`, `toDepartment`, `fromStatus`, `toStatus`, `notes`, `referenceType` (`Event`, `Assignment`, `Transfer`, `Manual`, `StockOpname`, `Import`, `Maintenance`, `Rental`, `Disposal`, `null`), `referenceId`, `timestamps`.
  - Usage: Tracks specific asset state and movement operations.
- **AuditLog Model (`apps/backend/src/models/auditLog.model.ts` - VERIFIED):**
  - Fields: `userId`, `action`, `resourceType`, `resourceId`, `resourceName`, `details`, `ipAddress`, `userAgent`, `branchId`, `departmentId`, `timestamps`.
  - Usage: Tracks broader administrative and resource mutations across the system.
- **Consistency Rule:** Business writes, `AssetHistory`, and `AuditLog` records must remain consistent. Asset-specific mutations require `AssetHistory` creation alongside business model updates, while general resource operations require `AuditLog`.

---

## 6. Strict Confirmation State Machine
Every write operation proposed via Telegram must pass through a rigorous confirmation state machine before execution:
1. **Unique Confirmation ID:** Every proposed write operation generates a unique confirmation UUID (`confirmationId`).
2. **Identity & User Binding:** Cryptographically bound strictly to the initiating Telegram identity (`telegramId`) and linked Inventory user ID (`userId`). A confirmation callback from a different Telegram user must be **rejected immediately** with an unauthorized error.
3. **Immutable Operation & Payload Binding:** The exact operation type and immutable payload are stored with the confirmation request.
4. **Expiration & Consumption:** Strict TTL (e.g., 60 seconds) and single-use consumption. Once confirmed or expired, the confirmation token cannot be reused.
5. **States:** `pending`, `confirmed`, `cancelled`, `expired`, `executed`, `failed`.
6. **Idempotency & Duplicate Protection:** Duplicate callback queries are detected and rejected to prevent double execution.
7. **Revalidation at Execution:** Upon confirmation callback, the backend must re-validate:
   - User active status and permissions (`checkPermission`),
   - Branch and location authorization scope (`branchId`, `locationId`),
   - Target-data revalidation: if the confirmed asset, ticket, or inventory state has changed since proposal, the operation is **rejected**.

---

## 7. Execution Phasing Plan (Strict Read-Only First)

- **Phase 1: Read-Only Repository Inspection (Mandatory First Step - VERIFIED)**
  - Thoroughly inspect existing backend controllers, middleware, models, and permission configurations without making any code or schema modifications.
- **Phase 2: Security Architecture & Assertion Design Review**
  - Review Telegram identity linking protocol, token pairing flow, session assertion mechanism, and confirmation state machine design with stakeholders.
- **Phase 3: Database Schema Readiness Assessment**
  - Review proposed model schema additions (`telegramId`, pairing tokens) without executing schema modifications or database writes.
- **Phase 4: Middleware & Controller Implementation (Proposed Future Phase)**
  - Implement Telegram verification middleware, confirmation state machine, and write endpoints subject to explicit human approval.
- **Phase 5: Security Testing & Validation (Proposed Future Phase)**
  - Execute test cases for unauthorized callbacks, token expiration, branch isolation, and prompt injection resilience.

All phases remain subject to explicit human review and approval. **No schema extension or implementation may occur before approval.**

---

## 8. Evidence & Claim Classification
- **Verified Existing Behavior:**
  - `branchId` authorization boundaries in controllers (`apps/backend/src/controllers/inventory.controller.ts`).
  - Role permissions and RESOURCES (`apps/backend/src/config/rolePermissions.config.ts`).
  - Permission check middleware (`apps/backend/src/middleware/permission.middleware.ts`).
  - AssetHistory and AuditLog models (`apps/backend/src/models/assetHistory.model.ts`, `apps/backend/src/models/auditLog.model.ts`).
- **Proposed Future Behavior:**
  - Telegram webhook secret token header verification (`X-Telegram-Bot-Api-Secret-Token`).
  - One-time pairing token generation, delivery, and consumption endpoints (`POST /api/v1/auth/telegram/generate-token`, `/link`).
  - Confirmation state machine workflow for write mutations.
- **Unknown / Unresolved Requirements:**
  - Native Telegram session assertion handling in existing authentication middleware (marked as UNRESOLVED DESIGN REQUIREMENT).
  - Outlet boundary (`outletId`) support (marked as UNKNOWN / unsupported).

---

## 9. Scope and Compliance
- **Approved Operational Scope:**
  - Asset search and lookup.
  - Physical audit / stock opname scanning.
  - Maintenance ticket creation.
  - Asset assignment and return.
  - Spare part replacement logging.
  - Event asset allocation.
- **Mutation Rule:** Every data mutation requires explicit confirmation via the Confirmation State Machine.

---

## 10. Strict Change Restrictions
- **Document-Only Confirmation:** Only the specification document `docs/telegram-integration-spec.md` was modified.
- **No Code Modified:** No source code files in `apps/backend` or `apps/frontend` were created, edited, or deleted.
- **No Database Changes:** No database queries, migrations, seeds, or writes were executed.
- **No Configuration Changes:** No environment variables, build scripts, or project configurations were altered.
- **No Packages Installed:** No npm/pnpm packages were added or updated.
- **No Containers Restarted:** No Docker containers were restarted or rebuilt.

**STOP after document revision. Do not proceed to implementation.**
