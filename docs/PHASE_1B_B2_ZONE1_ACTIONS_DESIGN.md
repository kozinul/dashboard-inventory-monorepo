# Phase 1B B2 — Zone-1 Action Extension Design (Audit & Read Operations)

**Revision 1.0 — design only. Not implemented, not committed.**
Supersedes nothing; extends `PHASE_1B_B2_IHT_DESIGN.md` (Rev 2.1 / R9).
All invariants of R9 carry over unchanged: one IHT per `updateId`,
permanent unique index, single consumption authority (`verifyIhs`),
pre-write ledger for writes, manual review on ambiguity, backend-owned
identity/RBAC/branch scope, IHT never exposed to Telegram.

## 0. Status & Scope

The B2 working tree currently ships two zone-1 actions:
`asset.lookup` (read-only, e2e-verified 2026-12-15) and
`maintenance.create` (write, ledger + evidence, e2e-verified 2026-12-15).
A gateway bug that pinned `/telegram/action` to the `asset.lookup`
registry entry was found and fixed during the `maintenance.create`
e2e (entry now resolves from the handoff record's `allowedAction`).

This design extends the frozen Command Registry with:
- **Batch 1 (read-only, no ledger):** `user.profile`, `branch.list`,
  `report.mutation`, `report.category`, `stock_opname.list`.
- **Batch 2 (write, deferred — designed, not scheduled):**
  `stock_opname.create` with pre-write ledger + `operationEvidence`,
  mirroring the `maintenance.create` pattern.

Telegram UX commands (`/audit`, `/branch`, …) are a later menu-layer
concern (`setMyCommands`); this design freezes only the backend grammar,
action, RBAC and payload contracts.

## 1. Registry Extensions (Frozen Grammar)

All new entries follow the R9 registry shape:
`registryKey`, `zone: 1`, `action`, `purpose: 'action'`, `rbac`,
`renderCanonical`. `intentHash = sha256("v1|" + registryKey + "|" + canonicalJson)`.

| key | grammar (exact, case-sensitive after trim) | args → canonical | RBAC |
|---|---|---|---|
| `user.profile` | `/profile` | `{}` | none — self-read; any linked active user |
| `branch.list` | `/branch` | `{}` | `branches` : view |
| `report.mutation` | `/audit [asset\|supply\|all] [YYYY-MM-DD] [YYYY-MM-DD]` | `{itemType, from, to}` (defaults applied: `itemType='all'`, `to=today`, `from=max(today-30d, earliest)`) | `item_mutation_report` : view |
| `report.category` | `/category` | `{}` | `item_mutation_report` : view |
| `stock_opname.list` | `/so list` | `{}` | `stock_opname` : view |
| `stock_opname.create` | `/so create [asset\|supply\|all]` (Batch 2) | `{scope}` | `stock_opname` : create |

Grammar rules:
1. Regex-parsed, at most one entry matches; unmatched → zone 3
   (session intent), as today. No new zone-2/zone-3 changes.
2. `report.mutation` regex:
   `^/audit(?:\s+(asset|supply|all))?(?:\s+(\d{4}-\d{2}-\d{2}))?(?:\s+(\d{4}-\d{2}-\d{2}))?$`
   with `from <= to` validation (invalid → no match → zone 3).
3. `stock_opname` regexes are distinct: `^/so\s+list$` and
   `^/so\s+create\s+(asset|supply|all)$` — bare `/so create` does NOT
   match (scope is mandatory).
4. Defaults (30-day window, `all`) are applied at `matchTextToEntry`
   time so the canonical JSON — and therefore the intentHash — always
   carries fully-resolved args. The controller never re-derives
   defaults.

### Intent-binding payload rule (new invariant, §4)

`renderCanonical` output is the ONLY authorized argument shape. The
controller re-validates `req.body.payload` against it:
- typed actions (`user.profile`, `branch.list`, `report.category`,
  `stock_opname.*`): payload must equal the canonical args object
  (extra keys rejected, `ihs_payload_not_bound` 400 without consuming
  the IHT — validation stays pre-consume, per R9 §3.3).
- `report.mutation`: payload `{itemType, from, to}` must equal the
  canonical args (string equality after trimming).
- `asset.lookup` (text grammar): payload `query` must equal the
  canonical `query` (prevents Hermes from substituting a different
  search than the message authorized).
- `asset.lookup` (media grammar, `query: null`): payload `query` is
  the Hermes-decoded value — EXEMPT from equality, by design
  (the media IHT authorizes "decode this media"; the backend still
  re-runs the lookup read-only and re-validates any ObjectId/serial it
  receives). This is the single documented exemption; it is limited to
  IHTs whose canonical query is `null`.

Mismatch → 400 `ihs_payload_not_bound`, IHT state remains `issued`.

## 2. Controller Contract (Batch 1)

New cases in `handleTelegramAction` (`controllers/telegramIht.controller.ts`):

### 2.1 `user.profile`
- RBAC: none beyond linked-active-user resolution (verifyIhs step 6d).
- Returns: `_id, name, username, role, branchId (branch name populated),
  departmentId, telegramId (own), permissions (merged view-level list),
  status`. No secret fields (password hash, customPermissions raw,
  pairing fields).
- Read-only; no ledger; no evidence.

### 2.2 `branch.list`
- RBAC: `userHasRbacPermission(user, 'branches', 'view')`
  (helper at `telegramIht.controller.ts:29`; superuser bypass as today).
- Scope: superuser/system_admin → all branches; others → their branch
  only. Global branches have no branchId on themselves; listing is by
  Branch documents, not by asset branchId.
- Returns: `{code, name}` per branch, capped 50.

### 2.3 `report.mutation`
- RBAC: `item_mutation_report` : view.
- Reuses the existing report aggregation logic
  (`report.controller.ts` `getSupplyMutationReport`) — extract the
  shared query into a helper `buildMutationReport(user, {itemType,
  from, to, limit})` used by BOTH the web route and the IHT controller
  (no duplicated scoping logic; the web route stays behavior-identical).
- Scoping rules (mirror existing controller):
  - non-superuser: `branchId = user.branchId` hard; department filter
    applied when `user.role !== 'system_admin' && user.departmentId`
    (identical to lines 42-51/91-100 of `report.controller.ts`).
  - `itemType`: `'asset'` → asset rows only (Assignments + Transfers +
    AssetHistory + AuditLog); `'supply'` → SupplyHistory rows; `'all'`
    → union (existing behavior).
  - Window: `[from 00:00, to+1d 00:00)` per existing `dateMatch` logic.
  - `limit`: fixed 200 rows (frozen in this design; NOT a payload arg —
    the canonical args carry no limit, so Hermes cannot widen it).
- Returns: the existing row shape (itemName, alias, itemType, action,
  locations, user, notes, referenceType, qty fields) truncated to
  `limit`, newest first. No Excel/attachments over the IHT channel.

### 2.4 `report.category`
- RBAC: `item_mutation_report` : view.
- Reuses `getCategorySummary` aggregation (extract into shared helper
  `buildCategorySummary(user, {branchOverride})`); same group-by-
  category → name/status shape. Capped 100 groups.

### 2.5 `stock_opname.list`
- RBAC: `stock_opname` : view.
- Scope: `{branchId: user.branchId ?? null, $or [{branchId: user.branchId ?? null}, {branchId: null}]}`
  matching the app-wide global-record pattern; superuser unrestricted.
- Returns last 20 sessions: `{_id, title, type (SUPPLY|ASSET|BOTH),
  status, startDate, endDate, createdBy}` (verified against
  `models/stockOpname.model.ts` — no `itemCount` field; count of
  items is a separate `StockOpnameItem`-style collection if present).

### 2.6 Audit trail for Telegram-originated actions
Every successful zone-1 IHT action writes one `AuditLog` entry
(existing model): `{ action: '<registryKey>', userId, ip: 'telegram-iht',
source: 'telegram', referenceType: 'IHT', referenceId: jti }` —
written AFTER the read succeeds, fire-and-forget (`.catch(noop)`);
audit-write failure must not fail the action.
`maintenance.create` (existing) keeps its OperationLedger +
operationEvidence; add the same AuditLog entry for consistency.

## 3. Batch 2 — `stock_opname.create` (deferred write design)

Only if scheduled; design is complete enough to be implemented as-is:
- Grammar + canonical per §1; RBAC `stock_opname` : create.
- Pre-write ledger exactly as `maintenance.create`
  (`preWriteLedger` → business write → `completeLedger`; ambiguous →
  409 `operation_ambiguous`, manual review, never auto re-execute).
- `operationEvidence` array added to the `StockOpname` model
  (same subdocument shape as `MaintenanceRecord`, design R8 §5.3):
  bounded `$push`/`$slice` (8), retention by size not age.
- The create itself only opens an SO session (no stock mutation until
  the existing verify/complete flow, which stays web-driven in this
  phase).

## 4. Security Invariants (carried from R9, restated)

1. Registry is hash-pinned at boot (`registryFingerprint()` in
   `config/commandRegistry.ts`, logged from `index.ts`); adding
   entries changes the fingerprint — log-only, expected, one line in
   release notes. Previously issued IHTs remain valid (intentHash is
   per-registryKey, unchanged for existing keys).
2. All Batch-1 actions are READ-ONLY: no OperationLedger, no
   OperationEvidence, no `ihtManualReview` path.
3. Branch/department scope is computed from the backend-resolved user
   only; `payload` may never carry `branchId` (existing 403
   `branch_scope_violation` check stays for all actions).
4. Payload re-validation (§1 rule) runs PRE-consume (validation
   failure never spends the IHT), consistent with R9 §3.3.
5. Error envelopes: `{success:false, error, reason}` with generic
   reason strings; no bot tokens, no IHTs, no DB ids of other users
   (branch.list returns only branch code/name).
6. Query caps: mutation 200 rows / 30-day default window (explicit
   longer windows allowed up to 365 days — validated in matcher,
   `from` earlier than 365d before `to` → no match → zone 3);
   category 100 groups; branch list 50; SO list 20.

## 5. Test Plan

Per action (unit, DB-mocked, following `telegramIht.controller.test.ts`
patterns):
- RBAC deny (no permission → 403 `permission_denied`),
- branch scope (cross-branch rows excluded; global rows included),
- payload re-binding (substituted payload → 400 pre-consume, IHT
  stays `issued`),
- caps (row/group limits).

Registry (extend `commandRegistry.test.ts`): grammar matches/rejects,
defaults resolution, `from>to` and >365d rejection, `/so` disambiguation.

Integration (extend `ihtIssuance.integration.test.ts`, real Mongo):
IHT issuance for each new action + one W1 deferred-issuance case for
`report.mutation`.

E2E probes (extend `e2e-*.probe.ts` pattern, real Mongo + express):
`report.mutation` happy path + replay; `asset.lookup` payload
equality rule (text IHT + substituted query → 400).

Full-suite note: `telegramMedia.controller.test.ts` is OOM-killed by
the 1.5GB cgroup when the whole file runs alongside other suites in
this environment (all 14 of its tests pass individually; pre-existing
environment limit, not a code defect). CI/host with normal memory is
the verification venue for the full file.

## 6. Acceptance Criteria

- AC-1: Each Batch-1 action callable end-to-end (webhook → IHT →
  `/telegram/action`) with a seeded user, matching the two existing
  e2e probes; replay of the consumed IHT rejected 401.
- AC-2: A payload that deviates from the canonical args is rejected
  pre-consume for every typed action (media exemption only, per §1).
- AC-3: RBAC deny paths return 403 without side effects; AuditLog
  entries appear only for successful actions.
- AC-4: Web report routes behavior-identical after helper extraction
  (existing report tests still green; add one regression test that
  the helper and route return equal rows for the same input).
- AC-5: `tsc --noEmit` clean; full unit suite green in a
  non-memory-constrained environment.

## 7. Rollout

Backend-only change (registry + controller + helper extraction +
tests). No new index; no schema change in Batch 1. Deploy order:
backend image with `TELEGRAM_HANDOFF_SECRET` etc. unchanged; registry
fingerprint log line is expected. The `setMyCommands` menu layer and
role-scoped menus are a separate UX task after this batch ships;
unlisted commands remain typeable and are still gated by RBAC
(scope-limitation is UX, not enforcement).

## 8. Out of Scope

- `/assignment`, `/return`, `/replacement`, `/add_asset` (separate
  design; each needs its own ledger stepId + evidence).
- Hermes-side NL interpretation (design §9.9 invariant unchanged).
- Production `updateId` index migration, Hermes-side `deliveryId`
  dedup (open items from R9, unchanged).
