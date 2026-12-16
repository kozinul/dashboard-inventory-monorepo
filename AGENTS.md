# AGENTS.md — Work Summary

> **Documentation scope:** This file records verified, committed state as
> of 2026-07-18 plus the working-tree implementation of the Telegram
> Integration (Architecture B) discovered on 2026-12-14. Working-tree code
> and uncommitted docs are marked **[WORKING TREE]**; design docs that have
> not yet been implemented are marked **[DESIGN]**. Nothing marked
> [WORKING TREE] should be described as production-ready, deployed, or
> verified in production without an explicit commit and release.

## Current State
- **User:** bndhit (admin, BND Hotel, IT department)
- **User:** agung (technician, Bali Nusa Dua Convention Center, IT department)
- **Branch:** BND Hotel (`6a3488a78e9c8aa5102a85ca`)
- **Backend:** Docker container (localhost:3000)
- **Frontend:** Docker container (port 80)
- **Database:** standalone MongoDB, database `inventory` (no replica set — no multi-doc transactions; single-document atomicity + background reconcilers are the design constraint)
- **Git remote:** `git@github.com:kozinul/dashboard-inventory-monorepo.git` (SSH)
- **Telegram Integration (Architecture B):** working-tree implementation present as of 2026-12-14, not committed. See "Telegram Integration (Architecture B)" section below.

## Committed Changes Since 2026-07-18

The following changes were made on 2026-12-05 through 2026-12-09 (commits
`0d8b6ee` … `6a1565d`). All are committed and verified at working-tree
level.

### Asset Location & Warehouse Consistency
- `assignment.controller.ts` + `rental.controller.ts` — location sync
  enforced on create/return/complete; assignment location now resolves
  through `locationSync.ts` and `warehouseResolution.ts`.
- `inventory.controller.ts` — asset location and warehouse consistency
  enforced on create/update; location snapshot fields added.
- `utils/locationSync.ts` + `utils/warehouseResolution.ts` — new utility
  modules (committed with tests in `f2de69e`).
- `docs/LOCATION_ASSET_CONSISTENCY_ARCHITECTURE.md` +
  `docs/ASSET_MUTATION_ARCHITECTURE_REVISION_2.md` +
  `docs/ASSET_MUTATION_ARCHITECTURE_REVISION_3.md` — architecture docs
  committed alongside the code.
- `e6de8d9` — assignment typecheck and location resolution errors fixed.

### Item Mutation Report — Location Fix
- `2402ad7` — `report.controller.ts` now populates `fromLocation` and
  `toLocation` from `AssetHistory` records in the Item Mutation report.

### master_admin Role
- `07bbbe2` — New `master_admin` role: branch-scoped user with full access
  to all resources **except** branches, where permission is view-only.
  Added to `UserRoleSchema` (shared zod schema) and
  `DEFAULT_ROLE_PERMISSIONS` in `rolePermissions.config.ts`.
  Frontend `AssetHero.tsx` updated for the new role.

### QR / Barcode — Asset Hero
- `6a1565d` — Asset Hero "Asset Label" modal now shows QR and Barcode
  separately with individual **Download** and **Print** buttons for each.
  Download saves PNG; print opens a new browser window with the image.
- Committed dependencies: `jsbarcode` + `@types/jsbarcode` added in
  `07bbbe2`; `qrcode` + `@types/qrcode` were already pre-existing
  dependencies in frontend `package.json`. Both are used in
  `AssetHero.tsx` (download/print buttons since `6a1565d`).

### Docker / Build Fixes
- `8c7afb1` — Docker `Dockerfile.backend` and `Dockerfile.frontend` updated
  to allow `esbuild` during `pnpm install --frozen-lockfile`
  (previously failed with `ERR_PNPM_IGNORED_BUILDS`).
- `a688bdf` — pnpm store artifacts untracked from git.

## Completed Tasks

### 2026-07-18
- **Indonesian to English translation** — Converted all Indonesian text to English across 21 files (frontend + backend). UI labels, error messages, Excel column headers, history notes, modal texts, button labels, filter labels all translated. Import column lookups kept backward-compatible with `||` fallback to Indonesian.
- **Currency format standardization** — All manual `Rp ... toLocaleString('id-ID')` replaced with centralized `formatIDR()` from `@/utils/currency`. Added `formatNumber()` utility. Updated 13+ files.
- **Selective Wipe Transactions** — Backend `resetTransactions` now accepts `{ collections: string[] }` body; frontend replaced single "Wipe All" button with 2-step modal (select checkboxes → confirm). Fixed admin authorization bug.
- **Asset status 'broken'** — Added `broken` to shared `AssetStatusSchema` enum; `brokenReason` field on Asset model/schema; badge styles in `AssetTableParts`/`AssetHero`; conditional textarea in `EditInventoryModal`/`AddInventoryModal`.
- **Hide Low Stock from Dashboard** — Added `hideFromLowStock` (Boolean) to Supply model; excluded in `getLowStockSupplies` query; toggle icon column in `SuppliesPage`.
- **Item Mutation Report — full asset movement tracking** — Added `AssetHistory.create` to 7 controllers:
  - `maintenance.controller.ts` — STATUS_CHANGE on send/accept/complete/reject/cancel tickets
  - `rental.controller.ts` — STATUS_CHANGE on create/delete rental
  - `disposal.controller.ts` — STATUS_CHANGE on approve disposal
  - `stockOpname.controller.ts` — STATUS_CHANGE on asset missing during SO
  - `importExport.controller.ts` — CREATE on Excel import
  - `assignment.controller.ts` — ASSIGN/RETURN on create/return assignment
  - `transfer.controller.ts` — TRANSFER on approve transfer
- **Item Mutation Report — Assignment fix** — Removed `isDeleted` filter from Assignment query so soft-deleted assignments (returned/cleaned) still appear in report history.
- **Item Mutation Report — AuditLog expanded** — Added maintenance, transfer, rental actions to auditActions query and action mapping.
- **Item Mutation Report — frontend fixes** — Header "Keterangan" → "Notes"; added action badge styles for STATUS_CHANGE, CREATE, DELETE, INSTALL, DISMANTLE, EVENT_BOOK, EVENT_RELEASE.
- **AssetHistory model updated** — Added `Maintenance`, `Rental`, `Disposal` to `referenceType` enum.
- **URL path rename** — `/reports/mutasi-barang` → `/reports/item-mutation`.
- **Pending ticket start fix** — `startTicket` handler `validStatuses` changed from `['Accepted', 'Sent']` to `['Accepted', 'Sent', 'Pending']`.

### 2026-07-16
- **Category page empty fix** — Added `!cat.branchId` to frontend branch filter in `CategoryManagement.tsx` so global categories (no branchId) appear.
- **Units page empty fix** — Added `!unit.branchId` to frontend branch filter in `UnitManagementPage.tsx` so global units appear.
- **Parent Asset searchable selector** — Replaced `<select>` dropdown with searchable input + debounced dropdown in `EditInventoryModal.tsx`; alias displayed first (bold); removable chip for selected parent.
- **Global search supplies fix** — Updated `search.controller.ts` supply search to handle null `branchId` via `$or`; added `partNumber` to search fields.
- **Request Delete feature (technician only)** — New `pending_delete` asset status; technician can request delete with optional reason via modal; admin/superuser/system_admin can approve (hard delete) or reject (revert to active).
- **Notification system** — Backend `Notification` model + controller + routes; frontend bell icon dropdown with unread badge, polling every 30s, mark as read / mark all read.
- **Request Delete modal** — SweetAlert2 textarea modal for optional reason input when requesting delete.

### 2026-07-12
- **Item Mutation Report — Keterangan column added** — New column showing supply history notes; colSpan updated to 9.
- **Item Mutation Report — auto-apply filters** — useEffect now depends on `itemTypeFilter`, `startDate`, `endDate` (no manual "Filter" click needed).
- **Item Mutation Report — AssetHistory integration** — Backend now queries `AssetHistory` alongside `AuditLog` for asset mutations; `referenceType` included in all rows.
- **SupplyHistory — referenceType & referenceId added** — New schema fields: `referenceType` (Event/Manual/Import/StockOpname) + `referenceId`.
- **AssetHistory model created** — Unified asset movement log with actions: CREATE, UPDATE, DELETE, ASSIGN, RETURN, TRANSFER, EVENT_BOOK, EVENT_RELEASE, ADJUST, MOVE, STATUS_CHANGE, INSTALL, DISMANTLE.
- **Supply deduction/restock in event controller** — Deduct on planning→scheduled; restock on cancelled only (consumables not restocked on completion); restock on deleteEvent for scheduled/ongoing.
- **All SupplyHistory.create calls updated** — Added `userId`, `referenceType`, Indonesian notes across supply, event, stockOpname, importExport controllers.
- **RBAC fixes** — `item_mutation_report` removed from `user` role defaults; added to fallback arrays for manager, supervisor, technician, auditor in DashboardLayout.tsx.
- **DB RBAC overrides updated** — Added `item_mutation_report` and `stock_opname` to technician and supervisor role overrides in MongoDB.
- **Excel export updated** — Added "Keterangan" and "Sumber" columns to item mutation Excel export.

### 2026-07-11
- **Vendor Management fix** — Client-side filter `data.filter(v => v.branchId === activeBranchId)` removed; now passes `branchId` query param to backend API. Non-superuser backend uses `$or` (`{branchId: userBranch} OR {branchId: null}`) so global vendors with null branchId appear.
- **Rental menu activated** — Uncommented `{ name: 'Rental', href: '/rental', icon: CalendarDaysIcon }` in DashboardLayout.tsx sidebar navigation.

### 2026-07-10
- **Category Summary integrated into ReportsPage** — Removed standalone route; added `category-summary` card to `REPORT_TYPES`.
- **Category Summary grouped by category → unique asset name** — Backend aggregation: group by `{ category, name, status }` then `{ category, name }`; frontend shows category header with per-name rows indented.
- **Grand total row removed** from Category Summary table.
- **ObjectId conversion fix** — `getCategorySummary` now uses `new mongoose.Types.ObjectId()` for branch filter in aggregation $match.
- **RAK CCTV department updated** — Set to IT (`69a45010c62dc66c69587040`).
- **Item Mutation Report — alias field added** — Backend select/populate includes `alias`; frontend shows alias as primary line above asset name in Item column; qty displays `1` for assets, stock change for supplies.

## Telegram Integration (Architecture B) — WORKING TREE

> **Status: implemented in working tree, NOT committed, NOT deployed.**
> All files below are untracked. Do not describe as production-ready.
> See `docs/PHASE_1B_*.md` for design context.

### B1 — Independent Telegram Webhook Ingress
`docs/PHASE_1B_B1_IMPLEMENTATION_REPORT.md` claims 44 tests passed, 0 failed.
**Not independently re-verified in this session.**

- **Raw body capture** — `apps/backend/src/index.ts`: `express.json({ verify })`
  stores `rawBody` buffer on every request for HMAC verification.
- **Webhook route** — `POST /api/v1/telegram/webhook`
  (`routes/telegramWebhook.routes.ts` + `controllers/telegramWebhook.controller.ts`):
  - Auth: `X-Telegram-Bot-Api-Secret-Token` checked against
    `TELEGRAM_WEBHOOK_SECRET` using `crypto.timingSafeEqual`.
  - Payload validation: `update_id` must be a valid non-negative safe integer.
  - Identity extraction: `callback_query` → `from.id` (button clicker),
    `message`/`edited_message` → `message.from.id`.
  - Deduplication: `TelegramUpdateLog` model with `updateId` unique index,
    **no TTL index** (permanent replay protection + audit).
    E11000 duplicate → HTTP 200 `{ duplicate: true }`.
- **B2 extension of B1** — The webhook controller now also:
  - Classifies the message through the frozen **Command Registry**
    (`config/commandRegistry.ts`).
  - Issues an IHT via `issueIHTForUpdate` (`services/iht.service.ts`).
  - Enqueues handoff delivery to Hermes via `deliverHandoff`
    (`services/ihsDelivery.service.ts`).
  - Stores `normalizedContent` on `TelegramUpdateLog` at `status='received'`
    for crash-resume deferred issuance.

### B2 — Identity Handoff Token (IHT)
`docs/PHASE_1B_B2_IHT_DESIGN.md` (Rev 2.1 / R9) — design doc.
Working-tree files implementing B2:

- **IHT service** — `services/iht.service.ts`:
  - IHT = JWT HS256, `iss=inventory-backend-ingress`,
    `aud=inventory-backend-action`, TTL ≤ 30 s.
  - Claims: `jti`, `updateId`, `telegramId` (sub), `chatId`, `messageId`,
    `messageHash`, `updateKind`, `allowedAction`, `intentHash`, `purpose`.
  - `messageHash` = SHA-256 of normalized payload JSON (frozen contract).
  - IHT is **never** sent to Telegram users or exposed in webhook responses.
- **Command Registry** — `config/commandRegistry.ts`:
  - Frozen deterministic table: exact message/command/callback_data grammar
    → registry entry.
  - **Zone 1** (recognized command → `allowedAction` + `intentHash`),
    **Zone 2** (pairing → `purpose="pairing"`),
    **Zone 3** (free text → `purpose="session"`, `allowedAction=null`,
    can never produce a business write).
  - Currently registered zone-1 actions: `asset.lookup`, `maintenance.create`.
  - Zone-2: `pairing` (`/pair <64-hex>`).
- **verifyIhs middleware** — `middleware/verifyIhs.middleware.ts`:
  - Single IHT consumption authority. Mounted on all three IHT endpoints.
  - All validation (signature, iss/aud, time bounds, record lookup,
    claim↔record binding, payload hash, updateKind, purpose, allowedAction,
    intentHash, user resolution) is **read-only** and runs **before**
    the single atomic `findOneAndUpdate` consumption gate.
  - A validation failure never consumes a still-valid IHT.
- **IHT gateway endpoints** — `routes/telegramIhs.routes.ts`:
  - `POST /telegram/action` → `verifyHermesHMAC` → `verifyIhs('action')`
    → `handleTelegramAction` (`controllers/telegramIht.controller.ts`).
    Executes zone-1 business actions; backend re-evaluates RBAC on the
    resolved user (never trusts Hermes-supplied identity claims).
  - `POST /telegram/session/assert` → `verifyHermesHMAC` →
    `verifyIhs('session_assert')` → `handleSessionAssert`.
    Issues 60-second session assertion (design:
    `docs/PHASE_1B_SESSION_ASSERTION_DESIGN.md`); `TelegramSession`
    registry tracks assertion `jti` (separate from IHT `jti`).
  - `POST /telegram/media` → `verifyHermesHMAC` →
    `handleTelegramMediaRelay` (`controllers/telegramMedia.controller.ts`).
    Read-only media relay: fetches Telegram media file (JPEG/PNG/WebP,
    ≤ 10 MB, 10 s deadline) so Hermes can decode barcode/QR images.
    Bot token only ever used inside Telegram API URLs built in this
    controller; no token or URL echoed in error responses.
- **Pairing routes** — `routes/telegramPairing.routes.ts`:
  - `POST /pairing/generate` → `protect` (authenticated web user) →
    `generatePairingToken` (`controllers/telegramPairing.controller.ts`):
    5-minute TTL, single-use, stored as SHA-256 hash.
  - `POST /telegram/pairing/link` → `verifyHermesHMAC` →
    `verifyIhs('pairing_link')` → `linkTelegram`: binds `telegramId`
    (from IHT `sub` claim, **never** from request body) to the matched
    user atomically; unsets pairing fields.
  - `POST /telegram/pairing/unlink` → `protect` → `unlinkTelegram`.
  - **Gap (working tree, unfixed):** `generatePairingToken` stores only
    the SHA-256 hash and never returns the plaintext token to the user
    (the `rawToken` response field is commented out,
    `telegramPairing.controller.ts:82-83`, "For testing only"). The
    `/pair <token>` flow therefore cannot complete end-to-end with the
    current implementation — **pairing is incomplete**.
- **IdentityHandoff model** — `models/identityHandoff.model.ts`:
  - `jti` (unique), `updateId`, `telegramId`, `chatId`, `messageId`,
    `messageHash`, `updateKind`, `purpose`, `allowedAction`, `intentHash`,
    `status` (issued/consumed/revoked/expired), `endpoint`,
    `deliveryId`, `deliveryAttempts`, `deliveryState`,
    `issuedAt`, `expiresAt`, `consumedAt`, `revokeReason`.
  - No TTL index. `{ status: 1, expiresAt: 1 }` compound index.
- **OperationLedger** — `models/operationLedger.model.ts` +
  `services/operationLedger.service.ts` +
  `services/operationEvidence.service.ts`:
  - Pre-write ledger entry before business write; `jti` ≠ `operationId`
    ≠ `stepId` (distinct identifiers, design §5).
  - Ambiguous post-write crash states → manual review
    (`models/ihtManualReview.model.ts`), **never** automatic re-execution.
  - `operationEvidence` array on `MaintenanceRecord` (design R8 §5.3):
    bounded correlation proof written atomically with the business update
    via `$push`/`$sort`/`$slice` (default slice 8). Retention by size,
    not age (no TTL).
- **Issue reconciler** — `services/issueReconciler.service.ts`:
  - Backend timer (30 s interval), started in `index.ts` after
    `syncPermissions()`.
  - Query A: orphan logs (W1) — deferred IHT issuance from stored
    `normalizedContent` for logs older than 10 s still in `received`.
  - Query B: stranded handoffs (W2/W3) — delivery resume with the same
    persistent `deliveryId` (no new UUID across crash-resume).
  - Expired sweep: `issued` + past expiry → `expired` + log `failed`.
  - Ledger escalation: `started` entries older than 30-min SLO →
    `ambiguous` + manual review record.
  - **Does NOT create production indexes** (autoIndex disabled in
    production via `config/db.ts`).
- **ihsDelivery service** — `services/ihsDelivery.service.ts`:
  - Synchronous delivery to Hermes over authenticated internal HTTP
    channel (`HERMES_HMAC_SECRET`, existing `verifyHermesHMAC` contract).
  - Retry: exponential backoff 500 ms / 1 s / 2 s, total budget 20 s
    (IHT expires at 30 s). `deliveryId` stable across retries.
  - Monotonic `deliveryAttempts` — atomic increment before every outbound
    request; crash between reservation and send still counts (R9).
  - Hermes deduplicates on `deliveryId`; backend counter is not a
    substitute for Hermes-side persistent dedup.
- **hermesAuth middleware** — `middleware/hermesAuth.middleware.ts`:
  - `verifyHermesHMAC`: HMAC-SHA256 over
    `METHOD\nBASE_URL\nTIMESTAMP\nNONCE\nSHA256(rawBody)` using
    `HERMES_HMAC_SECRET`; 300 s timestamp tolerance (past and future);
    `ApiNonce` TTL model for replay protection; fails closed if
    `rawBody` missing.
- **apiNonce model** — `models/apiNonce.model.ts` — TTL-based nonce
  storage for Hermes HMAC replay prevention.
- **telegramSession model** — `models/telegramSession.model.ts` —
  session assertion `jti` registry (60-second assertions).
- **telegramUpdateLog model** — `models/telegramUpdateLog.model.ts` —
  B1 dedup log; B2 extension adds `normalizedContent` field and
  `status` enum extension (`received`/`issued`/`duplicate`/`failed`/`processed`).
- **User model extensions** — `models/user.model.ts` (working tree,
  uncommitted):
  - `telegramId` (String, unique, sparse) — bound Telegram user ID.
  - `telegramPairingTokenHash` (String) — SHA-256 of active pairing token.
  - `telegramPairingExpiresAt` (Date) — 5-minute TTL.
- **Maintenance model extension** — `models/maintenance.model.ts`
  (working tree, uncommitted): `operationEvidence` subdocument array
  (design R8 §5.3) — see above.
- **db.ts change** — `config/db.ts` (working tree, uncommitted):
  `autoIndex: process.env.NODE_ENV !== 'production'` — index creation
  only in dev/test; production indexes must be created explicitly.
- **index.ts changes** — `src/index.ts` (working tree, uncommitted):
  - Raw body capture middleware (B2 prerequisite).
  - B2 reconciler start + registry fingerprint log.
  - Route mounts: `telegramPairing`, `telegramWebhook`, `telegramIhs`.
- **package.json** — `apps/backend/package.json` (working tree):
  new `"test"` script: `tsx --test src/**/*.test.ts`.
- **Test files** — untracked:
  - `commandRegistry.test.ts`, `telegramWebhook.test.ts`,
    `telegramPairing.test.ts`, `hermesAuth.test.ts`,
    `verifyIhs.middleware.test.ts`,
    `ihsDelivery.service.test.ts`, `ihsDelivery.attempts.verify.test.ts`,
    `iht.service.test.ts`, `ihtIssuance.integration.test.ts`,
    `issueReconciler.service.test.ts`, `operationLedger.service.test.ts`,
    `operationEvidence.service.test.ts`,
    `operationEvidenceLedger.integration.test.ts`,
    `updateIdUniquenessRace.verify.test.ts`.
  - Integration tests require `MONGO_INTEGRATION_URI` env var
    (default: `mongodb://127.0.0.1:27017/iht_test_r9`).

### Media Relay — Implementation Status
`POST /api/v1/telegram/media` is implemented in the working tree
(`controllers/telegramMedia.controller.ts` + `routes/telegramIhs.routes.ts`).
Fetches a Telegram media file (JPEG/PNG/WebP; ≤ 10 MB cap enforced
during the streaming read; single 10 s deadline shared across
getFile + download; path-traversal rejection; content-type allowlist;
generic error codes that never leak the bot token or URLs) so the
Hermes agent can decode barcode/QR images. The backend re-validates
any decoded value at `/telegram/action`.

Security controls present (verified in code, 2026-12-14 review):
- **IHT validation:** the endpoint requires an IHT; verifies the
  signature (HS256, `TELEGRAM_HANDOFF_SECRET`), issuer/audience, time
  bounds, and claim↔record binding against the `IdentityHandoff`
  registry before any fetch.
- **mediaFileId binding:** the requested `mediaFileId` must exactly
  match the `mediaFileId` authorized in the update log's
  `normalizedContent` — arbitrary file fetches are rejected
  (`media_file_id_mismatch`).
- **Non-consuming:** the endpoint is read-only with respect to the IHT —
  it never consumes or mutates the `IdentityHandoff` record, so the
  same IHT remains usable for its authorized action afterwards.

**Not yet committed. Not deployed.** An independent security review and
full test verification of this endpoint are NOT yet complete — do not
describe it as security-verified.

### Working-Tree Fixes & E2E Verification (2026-12-15, uncommitted)
- **Root-pinning bug fixed:** `routes/telegramIhs.routes.ts` pinned
  `verifyIhs('action', <asset.lookup entry>)`, so ANY zone-1 action
  other than `asset.lookup` failed `ihs_intent_mismatch` at the
  gateway. `verifyIhs.middleware.ts` now resolves the registry entry
  from the handoff record's `allowedAction` (backend-owned, never the
  request body); the route no longer pins an entry.
- **Media relay test bug fixed:** `telegramMedia.controller.test.ts`
  ("Hermes can still use the IHT for asset.lookup after fetching
  media") signed its IHT without the `intentHash` claim while the
  mocked record carried one → 403 `ihs_binding_mismatch`. The IHT now
  carries the matching intentHash claim.
- **E2E verified live** (real mongod at
  `/opt/data/cache/scratch/mongo`, express-mounted routes):
  - `e2e-asset-lookup.probe.ts` — full path
    webhook → IHT → `POST /telegram/action` (200, asset row) → replay
    401 `already_consumed:action`. PASS.
  - `e2e-maintenance-create.probe.ts` — full path
    `/maint create` → 201 ticket + operationEvidence embedded on
    `MaintenanceRecord` + `OperationLedger` `completed` with
    `resultRef` → replay 401, exactly one ticket. PASS.
- **Full unit suite:** 191/192 green (`npx tsx --test src/**/*.test.ts`,
  `MONGO_INTEGRATION_URI=mongodb://127.0.0.1:27017/iht_test_r9`).
  The single "failure" is `telegramMedia.controller.test.ts` being
  OOM-killed by the agent cgroup (1.5 GB limit) when the whole file
  runs; all 14 of its tests pass individually. Environment limit,
  not a code defect.

### Zone-1 Action Extension (Design Only)
`docs/PHASE_1B_B2_ZONE1_ACTIONS_DESIGN.md` (Rev 1.0, design only,
uncommitted): read-only actions `user.profile`, `branch.list`,
`report.mutation` (`/audit`), `report.category`, `stock_opname.list`
(``/so list``), plus deferred write `stock_opname.create`
(`/so create <scope>` with ledger + evidence). Introduces a new
invariant: pre-consume payload re-binding to the canonical args
(`ihs_payload_not_bound`), with a single documented exemption for
media-decoded `asset.lookup` queries. NOT implemented.

### What Is NOT Implemented (Planned / Design Only)
- **Session Assertion — status: PARTIALLY IMPLEMENTED (working tree).**
  Available: issuance (`handleSessionAssert`, 60-second JWT,
  `TelegramSession` registry with unique `assertionJti`, no TTL index).
  NOT available: (a) verification middleware consuming/validating
  issued assertions — no consumer of the `TelegramSession` registry
  exists in src; (b) revocation path — `unlinkTelegram` and user
  deactivation do not revoke existing session assertions (or
  `IdentityHandoff` records in `issued` state); (c) registry sweep.
  The full lifecycle is designed in
  `docs/PHASE_1B_SESSION_ASSERTION_DESIGN.md`. Do NOT claim the session
  assertion feature is complete or verified.
- **B3** — out of scope for current working tree.
- **Natural-language → action mapping** — explicitly out of scope for B2
  (design §9.9). NL interpretation happens on the Hermes side for UX only;
  the backend remains the sole action selector via IHT claims.
- **Production unique index on `IdentityHandoff.updateId`** — R9
  requires the permanent unique index (supersedes R8 partial-unique).
  The schema declares it (`models/identityHandoff.model.ts`); dev/test
  get it via autoIndex. Production (autoIndex off) requires a **manual
  migration run with separate approval** (design §4.5.3). The helper
  `runPermanentUpdateIdIndexMigration` IS available in the working tree
  (`services/updateIdReconciliation.service.ts`, creates
  `{ updateId: 1 }` unique/background after duplicate-inventory
  preconditions) **but has NOT been executed** and does not run
  automatically.
- **Hermes-side persistent dedup on `deliveryId`** — mandatory per design
  §3.1; not verifiable from this repo.

## Source Code Findings (Unfixed)
- `services/iht.service.ts:119-120` — **stale comment:** the doc
  comment still states "the partial-unique index on updateId (filter
  status: 'issued') guarantees at most one outstanding IHT per
  update", which is the withdrawn R8 design. The working-tree schema
  (`models/identityHandoff.model.ts`) implements the R9 permanent
  unique index `{ updateId: 1 }`. The runtime behavior follows the
  model; only the comment is stale. Documented here as a finding —
  source code is intentionally NOT modified by this documentation
  pass.

## Architecture & Security Invariants

### Branch Isolation & RBAC
- `branchId` (ObjectId ref `Branch`) is the authorization boundary.
  Defined on `User`, `Asset`, `Location`, `Vendor`, `Supply`, etc.
- Non-superuser/non-system_admin roles are restricted to their assigned
  branch via `$or` (`{branchId: userBranch} OR {branchId: null}` for
  global records) in controllers.
- `outletId` is **not** supported by any domain model — do not claim
  outlet isolation without model evidence.
- `master_admin` (committed `07bbbe2`): view-only on branches, full access
  on all other resources, branch-scoped.
- RBAC in IHT gateway: backend re-evaluates permissions on the resolved
  user for every `/telegram/action` request — Hermes never supplies
  `userId`, `branchId`, or `role` claims.

### Authentication
- **Web UI:** `protect` middleware (JWT, `JWT_SECRET`, 30-day sessions).
- **Hermes → Backend:** `verifyHermesHMAC` — HMAC-SHA256 with
  `HERMES_HMAC_SECRET`, timestamp (±300 s), nonce (ApiNonce TTL),
  raw-body hash. Fail-closed on missing `rawBody`.
- **Telegram → Backend:** `X-Telegram-Bot-Api-Secret-Token` checked
  against `TELEGRAM_WEBHOOK_SECRET` via timing-safe comparison.
- **IHT:** JWT HS256 signed with `TELEGRAM_HANDOFF_SECRET` (IHT-specific
  secret, distinct from `HERMES_HMAC_SECRET` and `JWT_SECRET`).
  Single consumption authority: `verifyIhs` middleware.
- **Session Assertion:** JWT HS256 signed with `TELEGRAM_HANDOFF_SECRET`
  (60-second TTL), `jti` tracked in `TelegramSession` registry
  (distinct from IHT `jti`).
  **DESIGN DEVIATION (requires architecture decision):**
  `docs/PHASE_1B_SESSION_ASSERTION_DESIGN.md` §3 prescribes a dedicated
  `TELEGRAM_SESSION_SECRET` (secret segregation); the working-tree
  implementation uses `TELEGRAM_HANDOFF_SECRET` instead. This string
  (`TELEGRAM_SESSION_SECRET`) does not exist anywhere in the backend
  source. Do not treat the session-assertion secret scheme as
  design-compliant until the deviation is explicitly decided.

### IHT Invariants (Design + Working Tree)
- One IHT per Telegram `updateId` — the schema **declares** a
  permanent unique index `{ updateId: 1 }` (R9, no partial filter).
  Dev/test: created by autoIndex. Production (autoIndex off per
  `config/db.ts`): the index only exists after a manually executed
  migration — see the "Not Implemented" entry below.
- All validation before consumption; validation failure never spends a
  valid IHT.
- IHT is never sent to Telegram users or exposed in webhook responses.
- Hermes is the sole transport for IHT delivery (authenticated internal
  channel); IHT is never routed through Telegram Bot API.
- OperationLedger distinguishes `jti` / `operationId` / `stepId`;
  ambiguous post-write crash → manual review, never automatic re-execution.

### Testing & Development Workflow
- **Backend tests:** `pnpm test` (new in working tree; runs
  `tsx --test src/**/*.test.ts`).
- **Integration tests:** require `MONGO_INTEGRATION_URI` env var
  (default `mongodb://127.0.0.1:27017/iht_test_r9`). At the time of
  the 2026-12-14 review **no local mongod binary was found in the agent
  environment**, so the integration suites could not be executed
  there.
- **IHT issuance integration suite:**
  `src/services/ihtIssuance.integration.test.ts` (describe `'iht'`).
- **Typecheck:** `pnpm typecheck` (tsc --noEmit).
- **Build:** `pnpm build` (frontend: vite; backend: tsc).
- **Docker production:** `docker compose -f docker-compose.prod.yml
  build --no-cache backend frontend && up -d --force-recreate`.
  Dockerfiles run `npm install -g pnpm` then `pnpm install
  --frozen-lockfile`; `pnpm-workspace.yaml` includes
  `onlyBuiltDependencies: [esbuild]`. Pin pnpm version in Dockerfiles
  to avoid `ERR_PNPM_IGNORED_BUILDS` with latest pnpm.
- **Docker daemon not available** in the agent shell environment;
  container inspection/startup must be performed by the user on their host.

## Important Notes
- Backend/frontend containers must be rebuilt with `docker compose -f docker-compose.prod.yml build --no-cache backend frontend && up -d --force-recreate` after code changes.
- Mongoose connects to database `inventory`.
- `Location.branchId` and `Asset.branchId` stored as ObjectId. Mongoose `find()` auto-converts strings to ObjectId, but `aggregate()` requires explicit `new mongoose.Types.ObjectId()` conversion.
- Vendor data in DB: 2 vendors — 1 with `null` branchId (global), 1 with BNDCC branchId.
- Rental & Event feature is fully functional (models, controllers, routes, pages, components, RBAC) — now visible in sidebar.
- All user-facing text is in English. Currency formatting uses `formatIDR()` from `@/utils/currency`. Import templates support both English and Indonesian column headers for backward compatibility.
- Item Mutation Report captures all asset movements via 5 data sources: SupplyHistory, Assignment, Transfer, AssetHistory, AuditLog.
- **Do not commit, push, reset, clean, or delete files** without explicit user instruction.
- **Do not touch production** (no index creation, no data migration, no
  deployment) without explicit approval.
- Working-tree Telegram integration files are **uncommitted**. Commit
  only when explicitly instructed, and only after verifying all tests pass.
- Git repository identity is configured (repo-local): user.name
  `Kozinul`, user.email `kozinul@gmail.com`. Committing is blocked only
  by the explicit-instruction rule above, not by missing git config.
