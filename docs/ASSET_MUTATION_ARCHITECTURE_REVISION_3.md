# Asset Mutation Coordination Architecture — Revision 3

Status: DESIGN ONLY — TECHNICAL CORRECTNESS REVIEW — NOT IMPLEMENTED
Repository: `/workspace`
Target: MongoDB 6.0 Standalone, Mongoose, Node.js, TypeScript
Reference: `docs/ASSET_MUTATION_ARCHITECTURE_REVISION_2.md`

This document is an implementation blueprint only. It does not authorize source-code changes, schema changes, index creation, migrations, repair scripts, API mutations, deployment changes, or historical-data rewrites.

## 1. Executive Summary

Revision 3 corrects Revision 2 in four important ways:

1. Lease generation checks are not fencing by themselves. A guarded Asset write must include the Asset-local fence and expected Asset version in the same atomic predicate and update.
2. Lease takeover must advance the Asset-local fence before the new owner is allowed to perform business mutations. Because MongoDB Standalone cannot atomically update Lease and Asset, a residual takeover window remains and must be reconciled.
3. CAS applies to every guarded Asset mutation, not only location or status changes. Unguarded `save`, query updates, deletes, bulk writes, imports, template generation, and scripts are outside the protected protocol until migrated or placed in an exclusive maintenance mode.
4. Completion of an AssetOperation does not prove that related documents or history writes succeeded. Every related side effect needs an operation identity, a deterministic recovery lookup, and an explicit ambiguous-outcome policy.

The strongest achievable Standalone design is:

- Asset-local atomic CAS plus Asset-local mutation markers for each Asset write.
- Durable AssetOperation for idempotency and recovery.
- Durable Workflow Claim for business occupancy.
- Temporary AssetLease for serialization, with owner token, generation, heartbeat, and expiry.
- Asset-local fence advancement before takeover is considered usable.
- Per-document idempotent related writes and reconciliation when cross-document ordering is interrupted.
- No claim TTL and no assumption of exactly-once execution across documents.

This design prevents a stale owner from writing after a newer Asset-local fence has been installed. It cannot make Lease, Claim, Asset, history, and business-document changes one atomic unit on a standalone MongoDB deployment.

## 2. Repository Facts and Verification

### 2.1 Verification status

The following facts were verified by read-only inspection during this review. Line references are approximate source anchors and must be rechecked when implementation begins.

| Area | Verified fact | Evidence |
|---|---|---|
| Asset schema | Asset has no mutation fence, operation marker, explicit version field, claim field, or lease field | `apps/backend/src/models/asset.model.ts:4-173` |
| Mongoose versioning | The schema uses Mongoose timestamps but does not configure an explicit optimistic-locking protocol | `asset.model.ts:169-173` |
| Assignment | Active statuses are `assigned` and `maintenance`; `isDeleted:true` is excluded by the shared filter | `assignment.model.ts:4-68`; `utils/assignmentStatus.ts:3-11` |
| Location resolver | `resolveLocationSnapshot` is read-only; existing-reference accepts Active, Inactive, Maintenance; new-placement accepts Active only | `utils/locationSync.ts:15-18,56-59,61-65` |
| Asset create/update | Create saves a new Asset; update uses `findByIdAndUpdate` after a separate read and validation | `inventory.controller.ts:244-405` |
| Asset delete | Single delete uses `findByIdAndDelete`; bulk delete uses `deleteMany` after a separate permission read | `inventory.controller.ts:443-533` |
| Install/dismantle | These paths load an Asset and call `save()` after multi-document validation | `inventory.controller.ts:683-843` |
| Assignment writes | Assignment lifecycle directly calls Asset query updates and saves | `assignment.controller.ts` search results and controller inspection |
| Rental writes | Rental lifecycle directly saves or updates Asset | `rental.controller.ts` search results |
| Event writes | Event lifecycle uses Asset query updates and an unguarded `updateMany` for some changes | `event.controller.ts` search results |
| Maintenance writes | Multiple ticket transitions directly update Asset status | `maintenance.controller.ts` search results |
| Transfer writes | Approval path saves Transfer and then saves Asset | `transfer.controller.ts` search results |
| Disposal writes | Approval path updates Asset status directly | `disposal.controller.ts` search results |
| Stock Opname | Completion can load an Asset and save it; Stock Opname is not currently an occupancy claim | `stockOpname.controller.ts` search results |
| Import | Import creates Asset with `new Asset(...).save()` | `importExport.controller.ts:1101-1102,1324-1325` |
| Templates | Generate uses `Asset.create`; bulk clone uses `Asset.insertMany` | `assetTemplate.controller.ts:155,209,299` |
| Historical models | AssetHistory has action and reference fields but no operation identity; AuditLog has no operation identity | `assetHistory.model.ts:3-64`; `auditLog.model.ts:3-58` |
| Transfer model | Transfer has one Asset reference and status/approval fields, but no operation identity | `transfer.model.ts:4-62` |
| Maintenance model | MaintenanceRecord has unique ticket number, Asset reference, status, and embedded history, but no operation identity | `maintenance.model.ts:19-159` |
| Disposal model | DisposalRecord has a unique Asset reference and approval status, but no operation identity | `disposal.model.ts:3-49` |
| Stock Opname models | StockOpname and StockOpnameItem have no operation identity | `stockOpname.model.ts:3-60`; `stockOpnameItem.model.ts:3-57` |
| Route mount | `assetTemplateRoutes` is mounted directly at `/api/v1/asset-templates` in `index.ts`; no parent `protect` is visible there | `apps/backend/src/index.ts:45,73` |
| Template route file | `assetTemplate.routes.ts` has no local middleware | `assetTemplate.routes.ts:1-25` |
| Other route protection | Inventory, Assignment, Rental, Event, Transfer, Maintenance, Stock Opname, Import/Export, and Database routes show protection in their route files | relevant files under `apps/backend/src/routes` |
| Database destructive route | Database router applies `protect` and `authorize('superuser','system_admin','admin')`, including reset | `database.routes.ts:51-79` |
| Standalone target | The task identifies MongoDB 6.0 Standalone as the target; live topology was not started or queried during this documentation task | Deployment/runtime topology remains a deployment verification prerequisite |

### 2.2 Direct-writer conclusion

The current implementation does not have a shared Asset Mutation Coordinator. Direct Asset writers remain in controllers, imports, template generation, and destructive utilities. Therefore Revision 2 or Revision 3 cannot claim complete concurrency protection until all guarded writers are migrated or explicitly run under controlled exclusive maintenance mode.

### 2.3 Existing state versus proposed state

- Existing verified implementation: current schemas and controllers listed above.
- Proposed architecture: all sections after this fact inventory unless explicitly labelled otherwise.
- Approved requirements: section 3 only; no proposed technical default is treated as user approval.
- Unknown: live index state, exact runtime topology, deployment-level middleware not visible in source, and whether external processes write directly to MongoDB.

## 3. Approved Business Invariants

The following requirements are retained as approved project requirements:

1. `locationId` is canonical.
2. `location`, `locationDetail`, and `building` are derived snapshots regenerated together by a resolver.
3. The resolver is read-only; synchronization writes belong in a separate service/coordinator.
4. Existing-reference context permits Active, Inactive, and Maintenance Locations.
5. New-placement context permits Active Locations only.
6. Missing or ambiguous Branch/Outlet context is not permissive; relations must not be inferred.
7. Historical Assignment snapshots, AssetHistory, audit records, and existing historical data are immutable.
8. Assignment Return resolves a deterministic Warehouse within the Asset's own Branch/Outlet. Missing or ambiguous Warehouse is a clear failure.
9. Assignment statuses `assigned` and `maintenance` are active. `returned` and `isDeleted:true` are not active.
10. Assignment status is not inferred from Asset status.
11. Stock Opname is not an automatic occupancy claim; completion must use CAS and validate active workflows.
12. Workflow Claim and Lease are separate mechanisms.
13. Workflow Claim remains active for the business workflow and is not released by Lease expiry or AssetOperation completion.
14. A Workflow Claim is not automatically released by TTL.
15. MongoDB Standalone must be supported without requiring multi-document transactions.
16. No historical migration or automatic rewrite is authorized by this document.

The conflict policy, pending-request reservation policy, idempotency-key mandate, and recovery authority are not silently added to this list; see section 24.

## 4. Architecture Components and Responsibilities

### 4.1 Asset Mutation Coordinator

The only authorized application-layer entry point for guarded Asset insert, update, delete, and bulk mutation. It owns expected-version predicates, Asset-local fence predicates, mutation markers, location snapshot synchronization, and per-Asset outcomes.

### 4.2 Asset-local CAS

A single-document atomic operation that matches `_id`, expected version, and expected fence, applies the business update, increments the version, and writes `lastMutationOperationId` and `lastMutationFence` together.

### 4.3 AssetWorkflowClaim

A durable business occupancy record. It prevents conflicting workflows from being active on the same Asset. It does not serialize every process step and does not expire merely because a clock passed.

### 4.4 AssetLease

A temporary process lock for multi-step coordination. It has `lockKey`, `ownerToken`, `operationId`, `generation`, `heartbeatAt`, and `expiresAt`. It is not business ownership.

### 4.5 AssetOperation

A durable request and progress record. It provides idempotency, step state, retry/recovery markers, request fingerprint, actor, and per-Asset results. It does not make other writes transactional.

### 4.6 Related-document adapters

Each Assignment, Rental, Event, Maintenance, Transfer, Disposal, AssetHistory, AuditLog, and Stock Opname adapter must provide an operation identity, recovery lookup, deterministic retry behavior, and ambiguous-outcome handling.

### 4.7 Reconciliation service

A read-first process that compares Asset markers, AssetOperation state, claims, leases, related records, and history. It must not silently rewrite history or release claims without an authorized business decision.

## 5. Asset CAS and Mutation Coordinator

### 5.1 Proposed Asset coordination fields

These are proposed fields, not existing fields:

- `assetMutationVersion`: explicit integer CAS version; initial legacy value is logically 0 when absent.
- `assetMutationFence`: monotonically increasing Asset-local fence generation; logical legacy value is 0 when absent.
- `lastMutationOperationId`: latest operation identity applied to the Asset.
- `lastMutationFence`: fence used by the latest guarded mutation.

A separate explicit version is recommended rather than relying on Mongoose `__v`, because Mongoose query updates do not automatically enforce a common optimistic-locking contract across all write methods.

### 5.2 Guarded single-Asset update

For a known expected version `v` and fence `f`, the coordinator must issue one atomic update equivalent to:

```text
filter: {
  _id: assetId,
  assetMutationVersion: v,
  assetMutationFence: f
}
update: {
  business fields,
  $inc: { assetMutationVersion: 1 },
  $set: {
    lastMutationOperationId: operationId,
    lastMutationFence: f,
    updatedAt: now
  }
}
```

The actual implementation must handle absent legacy fields explicitly. A logical absent-value branch may use `$exists:false` or a controlled initialization operation; it must not treat a missing field as an unverified successful mutation.

A zero-match result means `not found`, `version conflict`, `fence conflict`, or a predicate mismatch. The coordinator must return a typed conflict and re-read only for diagnosis, never blindly retrying with a newer version.

### 5.3 All Asset write methods

| Method/path | Policy |
|---|---|
| `save()` | Prohibit direct use for guarded Assets. Coordinator must issue conditional update or a coordinator-owned document save with explicit version/fence validation. |
| `findByIdAndUpdate()` | Prohibit direct use. Replace with coordinator filter containing version and fence. |
| `findOneAndUpdate()` | Prohibit direct use for guarded business mutations; allowed only inside coordinator with a complete predicate. |
| `updateOne()` | Supported only through coordinator with one Asset identity, expected version, expected fence, and explicit version increment. |
| `updateMany()` | Prohibit for guarded workflow transitions. Expand to deterministic per-Asset CAS operations. |
| `deleteOne()` | Supported only as conditional delete with `_id`, expected version, expected fence, claim/recovery checks, and operation identity. |
| `findByIdAndDelete()` | Prohibit direct use. Replace with conditional delete. |
| `deleteMany()` | Prohibit for guarded Assets. Expand to sorted per-Asset conditional deletes or run only in exclusive maintenance mode. |
| `insertMany()` | Allowed for independent creation only through a coordinator-owned bulk create that assigns operation identities and handles duplicate serials per item. |
| `create()` / `new Asset().save()` | Allowed only through coordinator-owned create path; no client-controlled snapshots or untracked operation. |
| `bulkWrite()` | Supported only with one conditional operation per Asset and per-item result collection. An unguarded bulk update is prohibited. |
| scripts/jobs/imports | Must call the coordinator or be declared exclusive maintenance-mode operations. |

### 5.4 Conditional deletion

Deletion requires:

1. authorization;
2. no active conflicting claim, or an explicit delete claim/handoff approved by policy;
3. expected Asset version and Asset-local fence;
4. no active child dependency unless the parent-child policy explicitly permits a coordinated cascade;
5. one conditional delete operation;
6. a durable operation result before reporting success.

A delete that returns zero matches is not success. It is classified as missing, stale, claim-conflict, or recovery-required after re-read.

### 5.5 Bulk protocol

A bulk request creates one parent AssetOperation and deterministic child operation identities. Asset IDs are sorted lexicographically before lease acquisition. Each Asset receives its own expected version, expected fence, CAS result, and status. `modifiedCount` is never treated as proof that every Asset succeeded.

Bulk workflow transitions must not use a single unguarded `updateMany`. Partial success is a first-class result and remains recoverable.

### 5.6 Bypass prevention

Recommended safeguards:

- a repository rule forbidding direct `Asset` mutation imports outside coordinator modules;
- static analysis/AST checks for `Asset.update*`, `Asset.delete*`, `Asset.insertMany`, `Asset.bulkWrite`, and direct Asset `.save()` in controllers, jobs, scripts, and imports;
- code review requirement for every new Asset writer;
- tests that monkey-patch or instrument forbidden model methods and fail when a route bypasses the coordinator;
- a coordinator-owned repository module exported to writers instead of exporting the raw Asset model to mutation code;
- an explicit `exclusiveMaintenanceMode` capability with authorization, audit, start/end operation records, and deployment/runbook controls;
- a writer inventory checked at every release.

Static checks do not protect direct database clients or old binaries. Database credentials and deployment access must also be restricted where possible.

## 6. Asset-Local Fencing Design

### 6.1 Why Lease checks alone fail

A process can read a current Lease generation, pause, lose the Lease, and then write Asset. Re-reading the Lease immediately before the write is still a time-of-check/time-of-use race. Lease generation is therefore advisory unless the Asset write itself rejects stale generations.

### 6.2 Required fence rule

Every guarded Asset write must atomically require:

- Asset identity;
- expected `assetMutationVersion`;
- expected `assetMutationFence` equal to the operation's installed fence;
- operation-specific workflow/claim preconditions where applicable.

The same atomic update increments the version and records `lastMutationOperationId` and `lastMutationFence`.

After a newer fence is installed on the Asset, an older owner cannot pass the Asset-local predicate. This is the actual stale-owner protection.

### 6.3 Initial lease acquisition

For an Asset with no active lease:

1. Create or obtain an AssetOperation.
2. Read the Asset and record its version and current logical fence.
3. Create the AssetLease conditionally, or claim an absent/expired lease document according to section 7.
4. Before business mutation, atomically advance the Asset-local fence from the observed value to the new generation using the expected Asset version and the current logical fence.
5. Record the new fence in the operation and lease context.
6. Only after successful fence advancement may the owner perform guarded business mutation.

If fence advancement matches zero documents, the owner does not proceed. It re-reads the Asset and classifies the conflict.

### 6.4 Takeover when Asset fence is lower

Suppose Lease generation is `g` and Asset-local fence is `f < g`:

1. The new owner must not mutate business fields.
2. It must first perform a fence-advance CAS on Asset, requiring the observed version and `assetMutationFence=f`, setting `assetMutationFence=g`, and recording the takeover operation marker.
3. Only after that Asset update succeeds may the owner perform business mutations with fence `g`.
4. If `f > g`, the Lease record is stale or inconsistent; stop and require reconciliation.
5. If `f == g`, no advance is required, but the owner must still verify the Lease owner token and expiry predicate before proceeding.

The fence-advance update itself increments Asset version. This creates a visible recovery boundary even if no business field changes.

### 6.5 Failed or ambiguous fence advancement

- Zero match: do not mutate; re-read and classify as version conflict, already fenced by another operation, deleted, or inconsistent.
- Network timeout: mark the AssetOperation `recovery_required`; do not repeat blindly. Re-read Asset by operation marker and fence before deciding whether advancement applied.
- Asset marker matches operation and generation: advancement likely succeeded; related documents are still unproven.
- Marker does not match and Lease is no longer owned: stop; a new recovery owner must reconcile.

### 6.6 Asset without fence field

A legacy Asset has logical fence 0. The first guarded owner uses a conditional initialization branch that matches `_id` and the expected legacy version condition and sets `assetMutationFence` to the newly assigned generation, `lastMutationFence` to that generation, and the operation marker. This is lazy initialization, not a historical migration.

If the deployment cannot safely distinguish an absent version from a concurrent update, the Asset must be placed in an exclusive maintenance window before initialization. No default field is assumed to exist merely because the Mongoose schema later declares it.

### 6.7 Process crash ordering

| Crash point | Safe interpretation |
|---|---|
| Before Lease ownership | No Asset mutation is authorized; retry acquisition. |
| After Lease ownership, before fence advance | New owner is not usable. Old owner may have a residual window before fencing; reconcile before proceeding. |
| During fence advance | Read Asset marker/version/fence. If marker equals takeover operation and generation, advance succeeded; otherwise retry only under a conditional predicate. |
| After fence advance, before business mutation | Asset has a coordination marker but no business mutation. Operation can resume with the installed fence. |
| During business CAS | Read Asset marker, version, and business fields. A matching marker proves the Asset CAS applied, not related writes. |
| After business CAS, before related write | AssetOperation remains incomplete; resume related adapters idempotently. |
| After related write, before operation update | Recovery must query both Asset marker and related operation identity. Do not duplicate blindly. |
| After operation completion, before Lease release | Lease may expire; claim remains active. A later cleanup can release only the matching lease. |

### 6.8 Guarantee boundary

The Asset-local fence prevents stale guarded writes after the fence is installed. It does not prevent an old owner from writing during the interval after its Lease has expired but before takeover advances the Asset fence. To eliminate that residual window completely would require an atomic Lease-and-Asset transaction or a single-document lock design that makes the Asset itself the authority. MongoDB Standalone cannot provide the former.

The safest Standalone policy is: short leases, renewals, takeover fence-first ordering, no new-owner mutation before fence success, operation recovery for the takeover window, and reconciliation of any Asset CAS that occurred before the new fence was installed.

### 6.9 Parent-child fencing

Install, dismantle, and `parentAssetId` changes affect both child and parent. Acquire leases in sorted Asset ID order, validate both documents, advance both Asset-local fences before business mutation, then perform per-Asset CAS. A partial fence advance blocks stale writes on the advanced document and leaves the operation recoverable; it does not imply the other document was fenced.

## 7. Lease Acquisition, Renewal, and Takeover

### 7.1 Lease document

Proposed fields: `lockKey`, `assetIds`, `ownerToken`, `operationId`, `generation`, `heartbeatAt`, `expiresAt`, `state`, `createdAt`, `updatedAt`, and optional release metadata.

Recommended unique index: `{ lockKey: 1 }` unique. This document remains after expiry; expiry is a state predicate, not permission to insert a second document.

### 7.2 Acquisition predicates

First acquisition may insert only when no document exists. Duplicate-key means another process won; re-read the existing document.

Renewal must match `{lockKey, ownerToken, operationId, generation, expiresAt: {$gt: now}}` and update heartbeat/expiry. A zero-match renewal means ownership is lost.

Takeover must update the existing document, not insert a replacement. The conditional predicate must include `{lockKey, generation: oldGeneration, expiresAt: {$lte: now}}` and, depending on policy, an allowed expired/recoverable state. The update sets a new owner token, operation ID, `generation: oldGeneration + 1`, heartbeat, expiry, and takeover metadata.

A competing takeover receives zero matches and must re-read. It must never overwrite a lease with only `lockKey` as a predicate.

### 7.3 Correct takeover ordering

Because Asset fencing must precede new-owner business mutation but Lease and Asset cannot be atomically updated, use a two-stage protocol:

1. Observe expired Lease and Asset state.
2. Reserve recovery intent in AssetOperation; do not mutate business fields.
3. Advance the Asset-local fence to the candidate generation using Asset CAS.
4. Conditionally replace the expired Lease document with the new owner and generation.
5. Re-read both documents. Proceed only if Lease owner/generation and Asset fence agree.
6. If Lease replacement fails after fence advancement, the next owner must recognize the installed fence and reconcile the abandoned operation.

This ordering blocks the old owner as soon as the fence advance succeeds, but the expired-owner residual window before that advance remains a Standalone limitation.

An alternative Lease-first ordering is simpler but weaker and is not recommended because it permits a new owner to appear before the Asset-local fence is installed.

### 7.4 Release and stale owner rejection

Release matches `lockKey`, `ownerToken`, `operationId`, and generation. A stale owner cannot release a newer lease. Release only changes Lease state; it never releases a Workflow Claim.

## 8. AssetOperation State Machine and Idempotency

### 8.1 States

Required states:

- `pending`: request accepted, no coordination side effect authorized.
- `claimed`: Workflow Claim acquired or existing claim verified.
- `asset_claimed`: Lease and required Asset set reserved.
- `asset_applied`: Asset-local fence/CAS applied for the required Asset set.
- `related_applied`: required related-document side effects verified, subject to declared history/audit policy.
- `completed`: operation's declared steps are verified complete; business claim may remain active.
- `failed`: operation stopped with a definitive failure and no unverified side effect, or with an explicitly documented compensating outcome.
- `recovery_required`: an ambiguous or partial outcome needs reconciliation/manual authority.

Terminal states are `completed` and `failed` only when their entry predicates are verified. `recovery_required` is operationally terminal until a recovery action moves it to a retryable or terminal state.

### 8.2 Allowed transitions

`pending -> claimed -> asset_claimed -> asset_applied -> related_applied -> completed`.

Definitive validation failure may move `pending` or `claimed` to `failed`. A crash, timeout, duplicate ambiguity, or mismatch may move any nonterminal state to `recovery_required`. Recovery may move to the last safely verified state, then continue, or to `failed` after authorized resolution. Illegal backward transitions are rejected by conditional state updates.

### 8.3 Idempotency

Each mutation request should carry an idempotency key scoped to tenant/branch, endpoint or operation type, and caller. The server derives a request fingerprint from canonicalized business input. Same key plus same fingerprint returns or resumes the existing operation. Same key plus different fingerprint is rejected as an idempotency conflict. Concurrent duplicates converge on one operation record through a unique key.

Mandatory-key policy is recommended for Assignment Create/Return, Rental Create/Delete, Event booking/release, Maintenance transitions, Transfer approval, Disposal approval, Install/Dismantle, delete, and bulk operations. Whether lower-risk edits may use deterministic business identity instead requires approval.

A missing key may be accepted only where a deterministic existing identity is provably unique; otherwise the request is rejected or explicitly marked non-idempotent by policy.

A response timeout after success is recovered by querying the idempotency key and Asset-local marker, never by issuing an unkeyed retry.

## 9. Workflow Claim Lifecycle and Conflict Matrix

### 9.1 Claim fields

Proposed `AssetWorkflowClaim` fields: `assetId`, `conflictGroup`, `workflowType`, `workflowId`, `operationId`, `state`, `isActive`, `ownerToken`, `createdAt`, `updatedAt`, `releasedAt`, and `releaseOperationId`.

`state` and `isActive` must be consistent: active states require `isActive:true`; released states require `isActive:false` and release metadata. A reconciliation rule must flag contradictions rather than guessing.

### 9.2 Unique partial index

Proposed index:

```text
{ assetId: 1, conflictGroup: 1 }
unique: true
partialFilterExpression: { isActive: true }
```

MongoDB 6.0 supports partial indexes and unique partial indexes as a MongoDB feature, but the exact index build must still be preflighted against deployment version, existing duplicate data, collation, and actual collection state. Released claims remain in the collection because they do not match the partial predicate. Duplicate request handling must use operation/idempotency identity; it must not create a second active claim.

### 9.3 Proposed default conflict groups

Recommended default: one `exclusive-asset-occupancy` group for active Assignment, Rental, Event, Maintenance, Transfer, Disposal, Delete, Install, and Dismantle. This is a technical default, not an unapproved business decision. A separate non-occupancy group may be used for read/audit observations, but Stock Opname must not automatically reserve occupancy.

One Asset may have multiple active claims only when they are in explicitly different conflict groups with an approved concurrent-use policy. Using multiple groups to bypass an intended exclusive business rule is prohibited.

### 9.4 Conflict matrix

| Pair | Proposed default | Approval status |
|---|---|---|
| Assignment vs Rental/Event/Maintenance/Transfer/Disposal/Delete/Install/Dismantle | Mutually exclusive when active | Confirm exact pending behavior |
| Rental vs Event/Maintenance/Transfer/Disposal/Delete/Install/Dismantle | Mutually exclusive when active | Requires business confirmation |
| Event vs Maintenance/Transfer/Disposal/Delete/Install/Dismantle | Mutually exclusive when active | Requires business confirmation |
| Maintenance vs Transfer/Disposal/Delete/Install/Dismantle | Mutually exclusive when active | Requires business confirmation |
| Transfer vs Disposal/Delete/Install/Dismantle | Mutually exclusive; explicit handoff may be allowed | Requires approval |
| Disposal vs Delete | Mutually exclusive; disposal approval may supersede delete request only by policy | Requires approval |
| Install vs Dismantle | Mutually exclusive | Proposed technical default |
| Stock Opname vs any workflow | Concurrent observation allowed; completion requires CAS and active-workflow validation | Approved non-occupancy rule |
| Assignment Return vs new occupancy | Return requires matching claim/ownership and CAS; new claim waits for verified release or approved handoff | Requires recovery policy |

Pending Transfer, Maintenance, Disposal, and Delete do not automatically reserve the Asset in this blueprint. Whether a pending request reserves it is an explicit business decision. If reservation is approved, it must use a defined claim state and the partial unique-index policy, not an informal status field.

### 9.5 Claim lifecycle

Acquire claim conditionally; activate only after required workflow validation and Asset CAS; retain while the business workflow is active; release only through a valid transition with matching workflow identity and operation; handoff only through an explicit operation that verifies old and new workflow; use `recovery_required` when ownership is ambiguous. Lease expiry never releases a claim.

## 10. Related Document Identity and Recovery Matrix

Existing historical records must not be rewritten solely to add operation identity. New coordination fields/indexes apply to new writes; historical rows are recovered by existing identifiers and read-only reconciliation where possible.

| Model | Operation identity | Idempotency/recovery key | Unique index proposal | Retry and ambiguous outcome |
|---|---|---|---|---|
| Assignment | Proposed `operationId` on new records, or operation-to-assignment mapping | Request key plus `assetId` and active lifecycle identity | Partial unique active Assignment per Asset is a business/index decision | Query operationId or deterministic active assignment; update/resume, never duplicate |
| Rental | Proposed `operationId`; existing rental ID remains business identity | Request key plus Asset and rental period | Deterministic period/Asset uniqueness requires approval | Find by operationId/business identity; resume or reconcile |
| Event | Proposed booking operation identity on event/item or mapping collection | Event ID plus Asset ID plus action | Unique event-asset-action identity recommended if schema permits | Query event membership and Asset marker; add/remove only when state is known |
| MaintenanceRecord/Ticket | Proposed `operationId` on new record or operation mapping | Existing unique ticketNumber plus operation key | Existing unique ticketNumber; operation uniqueness needs proposal | Find ticket by ticketNumber/operation mapping; update/resume; do not regenerate ticket |
| Transfer | Proposed `operationId` | Transfer ID plus approval action | Transfer ID/action identity; no duplicate approval | Query status and Asset marker; resume or `recovery_required` |
| DisposalRecord | Existing unique `asset` prevents two records, but not operation identity | Disposal ID/Asset ID plus approval stage | Existing unique Asset index; retain | Find by Asset/disposal ID; resume stage or reject conflicting approval |
| AssetHistory | Proposed operationId/reference identity for new entries | `(operationId, assetId, action, step)` | Unique idempotency key for new history events recommended | Upsert/verify one event; historical entries remain immutable |
| AuditLog | Proposed operationId for new mutation audit entries | `(operationId, resourceType, resourceId, action)` | Unique only if audit policy accepts deduplication | Verify existing entry; do not duplicate on retry |
| StockOpname | Proposed operation identity on new completion operation | StockOpname ID plus completion action | Unique completion identity per StockOpname | Query status and item results; resume item-by-item |
| StockOpnameItem | Proposed item operation identity or parent operation mapping | StockOpnameItem ID plus action | Unique action identity if repeated verification is possible | Conditional item update; completion revalidates Asset CAS |
| AssetTemplate | Template operation identity for generation/clone | Template ID plus request key/serial | Existing Asset serial uniqueness remains | Retry only missing serials; duplicate serial is deterministic conflict |
| SupplyHistory | Existing reference fields; proposed operationId for new entries | OperationId plus supply/reference/action | Unique event identity recommended for retry-safe deductions | Verify quantity delta before retry; never double-apply |

The exact field additions and index choices require schema review and approval. Related records cannot prove an Asset mutation merely because they contain an Asset ID; they need operation identity or a reliable deterministic business key.

## 11. Maintenance Sequence

A maintenance ticket must not become In Progress before required claim and ownership checks succeed.

Recommended order:

1. Create or obtain idempotent AssetOperation.
2. Validate ticket, Asset identity, branch, authorization, and current workflow state.
3. Acquire or verify the Maintenance Workflow Claim according to approved pending policy.
4. Acquire Lease and install Asset-local fence.
5. CAS Asset into the allowed maintenance-request/maintenance state, with operation markers.
6. Conditionally update MaintenanceRecord/Ticket to the next status only after Asset CAS succeeds.
7. Update Assignment only when the approved maintenance handoff requires it and with its own operation identity.
8. Write idempotent AssetHistory and AuditLog records.
9. Mark related steps verified, then complete AssetOperation.
10. Release Lease. Keep the Maintenance Claim active while maintenance remains active.

If step 5 succeeds and step 6 fails, operation is `recovery_required`; retry must find the Asset marker and update the ticket idempotently. The ticket is never advanced first merely because the Asset update is expected to succeed.

```mermaid
sequenceDiagram
  participant C as Client
  participant O as AssetOperation
  participant Q as Claim
  participant L as Lease
  participant A as Asset
  participant M as Maintenance
  participant H as History/Audit
  C->>O: create/get idempotent operation
  O->>Q: acquire/verify claim
  Q-->>O: active claim
  O->>L: acquire lease
  L-->>O: owner + generation
  O->>A: fence CAS, then maintenance CAS(version,fence)
  A-->>O: applied or conflict
  O->>M: conditional status update(operationId)
  M-->>O: applied or ambiguous
  O->>H: idempotent history/audit
  O->>O: complete only after declared steps verified
  O->>L: release lease
```

## 12. Transfer Sequence

Approval must validate source and destination branch, department, and complete destination Location snapshot before changing Transfer to Completed.

Recommended order:

1. Create/get approval AssetOperation.
2. Read Transfer and Asset; verify status, source branch, destination branch, permissions, and no conflicting active claim.
3. Acquire Transfer claim/handoff policy and Lease.
4. Install Asset-local fence.
5. Resolve destination Location in `new-placement` context and validate branch ownership.
6. CAS Asset with new branch, department, `locationId`, `location`, `locationDetail`, `building`, and status as one coherent snapshot update.
7. Conditionally set Transfer status to Completed only after Asset CAS succeeds.
8. Write idempotent AssetHistory and AuditLog.
9. Complete operation and release Lease.

If Asset CAS succeeds but Transfer status update times out, recovery reads the Asset marker and Transfer status; it must not report Completed until both are verified. If destination resolution fails, Transfer remains non-completed and the claim/lease are released only according to verified state.

```mermaid
sequenceDiagram
  participant O as Operation
  participant T as Transfer
  participant L as Lease
  participant A as Asset
  participant R as Location resolver
  participant H as History/Audit
  O->>T: validate pending approval
  O->>L: acquire + fence Asset
  O->>R: resolve destination snapshot
  R-->>O: branch-consistent tuple or failure
  O->>A: CAS branch + location tuple + version/fence
  A-->>O: applied/conflict
  O->>T: conditional Completed(operationId)
  O->>H: idempotent transfer history/audit
  O->>O: complete after both document states verified
  Note over O,A: No cross-document atomicity; crash requires recovery
```

## 13. Assignment Create and Return Sequences

### 13.1 Create

Create obtains an idempotent operation, validates no active Assignment (`assigned` or `maintenance`, excluding `isDeleted:true`), acquires the approved exclusive claim, acquires Lease/fence, performs Asset CAS with the assignment status/location policy, creates Assignment with operation identity, writes history/audit, then completes the operation and releases Lease. Claim remains active until return.

### 13.2 Return

Return requires the matching active Assignment identity, deterministic same-branch Warehouse, and no conflicting handoff. It acquires Lease/fence, resolves the Warehouse in the Asset branch, CAS-updates Asset snapshots/status, conditionally marks Assignment returned and `isDeleted` according to existing business policy, writes history/audit, releases the Assignment claim only after the return is verified, and completes the operation.

If the return Asset CAS succeeds but Assignment update is ambiguous, do not create a second return. Locate by Assignment ID and operation identity, verify Asset marker, and reconcile.

```mermaid
sequenceDiagram
  participant O as Operation
  participant C as Claim
  participant L as Lease
  participant A as Asset
  participant X as Assignment
  participant W as Warehouse resolver
  O->>C: acquire Assignment claim
  O->>L: acquire lease and install fence
  O->>A: CAS assignment placement/status
  O->>X: create/update with operation identity
  O->>W: on return, resolve same-branch Warehouse
  W-->>O: one deterministic Warehouse or failure
  O->>A: CAS return snapshot/status
  O->>X: conditional returned
  O->>C: release only after verified return
```

## 14. Rental and Event Sequences

Rental Create and Event Booking use the same coordination layers: idempotent operation, approved occupancy claim, Lease/fence, Asset CAS, related-document update, history/audit, completion, Lease release. The business claim remains active while the rental/event remains active.

Event multi-Asset booking sorts Asset IDs before lease acquisition. Each Asset is fenced and CASed independently. If one Asset fails, the operation reports partial success and enters recovery according to the approved all-or-partial policy; it must not claim atomic booking across all Assets.

Event release and Rental delete must verify that no other active claim requires the Asset before setting it available. A single relationship ending is not proof that the Asset can become active.

## 15. Disposal, Delete, Install, and Dismantle

### Disposal

Pending disposal may be a request or a reservation; this is unresolved business policy. Approval must acquire the approved claim, fence Asset, CAS status to disposed, then conditionally mark disposal approved and write history/audit. Disposal cannot complete before the Asset CAS is verified.

### Delete

Delete is a destructive operation. It requires authorization, no active claim or approved handoff, expected version/fence, child dependency handling, and conditional delete. A delete request is not a delete. Hard deletion must produce an operation and audit outcome; historical history may retain the Asset ID as an immutable reference.

### Install and Dismantle

Both affect parent and child. They require parent-child leases in sorted order, fences on all affected Assets, validation of slot occupancy and current claims, then per-Asset CAS. A parent update without a child update is partial and recoverable, not complete. `parentAssetId`, `locationId`, snapshots, slot, and status must be changed as one coherent per-Asset mutation.

## 16. Bulk and Parent-Child Coordination

- Sort Asset IDs deterministically before acquiring any lease.
- Use one parent operation and child operation identity per Asset.
- Fence every affected Asset before business mutations.
- Execute per-Asset CAS with its own expected version/fence.
- Return `succeeded`, `conflict`, `skipped`, `failed`, and `recovery_required` per item.
- Do not retain leases indefinitely; renew with bounded retry and move uncertain items to recovery.
- Duplicate bulk requests return the existing parent operation and per-item results.
- Bulk import creates independent create operations per serial; one duplicate serial must not invalidate or silently duplicate unrelated successes.
- Bulk delete expands to conditional per-Asset deletes; unguarded `deleteMany` is maintenance-only.
- Parent-child operations must validate cycles, slot ownership, and branch/location consistency before any mutation.

MongoDB Standalone does not make this batch atomic. Partial completion is expected and must be observable.

## 17. Location and Branch Consistency

The approved rules in section 3 remain unchanged.

For every new placement or relocation, the coordinator calls the read-only resolver and writes the complete tuple `locationId`, `location`, `locationDetail`, and `building` in the same Asset CAS. Client snapshots are not authoritative.

- Install: parent and child must resolve to compatible branch/location context; no inferred cross-branch relation.
- Dismantle: resulting child/parent location state is explicitly resolved; no stale partial snapshot.
- Assignment Return: warehouse selection is deterministic within the Asset's own Branch/Outlet; zero or multiple valid candidates is a clear failure.
- Transfer: destination branch and location must be validated before Asset CAS; all branch and snapshot fields change together.
- Existing-reference reads may retain an Inactive or Maintenance Location; new placement may not select them.

## 18. Route Authorization and Bypass Prevention

### 18.1 Verified route findings

`index.ts` mounts `/api/v1/asset-templates` directly without visible parent `protect`. `assetTemplate.routes.ts` also has no local middleware. Therefore the source inspected does not show authentication for Asset Template routes. This is a verified absence of visible middleware, not proof of production exposure; reverse proxy or uninspected mount behavior remains unknown. It must be treated as a security defect requiring explicit verification before implementation.

Inventory, Assignment, Rental, Event, Transfer, Maintenance, Stock Opname, Import/Export, and Database route files show protection, with varying authorization checks. Database routes explicitly authorize high-privilege roles. Some route paths rely on controller permission checks and must be reviewed together with coordinator authorization.

### 18.2 Required coverage policy

| Path family | Current mutation style | Future requirement |
|---|---|---|
| Inventory create/update/delete/install/dismantle | Direct Asset writes | Coordinator + CAS; claims for workflow actions; conditional delete |
| Assignment | Direct Asset and Assignment writes | Assignment adapter + claim + Lease/fence + CAS |
| Rental/Event | Direct Asset and related writes, including bulk event updates | Per-Asset coordinator; no unguarded bulk workflow update |
| Maintenance | Direct status updates and record saves | Claim/fence before status transition; idempotent record adapter |
| Transfer | Transfer then Asset saves | Asset CAS before Completed; recovery identity |
| Disposal | Direct Asset status update | Approval operation + claim/fence/CAS |
| Stock Opname | Asset save during completion | No occupancy claim; CAS and active-workflow validation |
| Import/export | Direct Asset create/save | Coordinator bulk create or exclusive maintenance mode |
| Asset templates | `create` and `insertMany` | Authenticated/authorized route plus coordinator create; serial idempotency |
| Database reset/restore/seed | Destructive direct operations | Exclusive maintenance mode, explicit authorization, audited operation; never ordinary workflow path |
| Scripts/migrations/jobs | May bypass HTTP | Coordinator library or controlled maintenance capability |

Partial rollout must be labelled as partial. A protected route does not compensate for an uncoordinated writer.

## 19. MongoDB Standalone Guarantees and Limitations

Single-document MongoDB operations are atomic. Unique indexes prevent duplicate keys at index enforcement time. Conditional Asset CAS can ensure that only one operation matching a given version/fence wins that document update.

Standalone cannot atomically commit changes spanning Asset, Lease, Claim, AssetOperation, Assignment/Rental/Event/Maintenance/Transfer/Disposal, AssetHistory, and AuditLog. It cannot provide exactly-once execution across those documents. Network timeouts can leave the client uncertain even when a write committed. Lease expiry is a clock-based coordination event, not a rollback.

Remaining windows include expired-owner activity before takeover fence installation, Asset success followed by related-document failure, related-document success followed by operation-update failure, claim/Asset ordering gaps, and bulk partial completion. These require idempotent retries, recovery-required states, reconciliation, and sometimes manual authority.

A replica set or sharded deployment with supported transactions could reduce certain cross-document windows, but it would not eliminate the need for CAS, claims, idempotency, or correct fencing. Transactions are not a prerequisite for this blueprint and are not available as a Standalone guarantee.

## 20. Proposed Schemas and Indexes

No schema or index is created by this document.

| Collection | Proposed index | Purpose | Preflight risk |
|---|---|---|---|
| Asset | `{serial:1}` unique, existing/verify | Serial identity | Existing duplicates |
| Asset | `{_id:1, assetMutationVersion:1, assetMutationFence:1}` non-unique/optional | CAS lookup support | Existing field absence; `_id` already unique |
| AssetOperation | `{scope:1, idempotencyKey:1}` unique | Duplicate request convergence | Historical/duplicate requests; fingerprint mismatch policy |
| AssetOperation | `{state:1, updatedAt:1}` non-unique | Recovery scans | Operational volume |
| AssetWorkflowClaim | `{assetId:1, conflictGroup:1}` unique partial `{isActive:true}` | One active claim per group | Existing active duplicates; partial-index deployment verification |
| AssetWorkflowClaim | `{workflowType:1, workflowId:1, isActive:1}` non-unique or unique by policy | Workflow lookup | Multiple claim types/handoffs |
| AssetLease | `{lockKey:1}` unique | One persistent lease document | Existing duplicate lock keys |
| AssetLease | `{expiresAt:1, state:1}` non-unique | Expiry/recovery scan | Clock and cleanup policy |
| New related records | operation identity unique by record/action | Retry-safe side effects | Existing records have no identity; do not rewrite history |
| AssetHistory | new operation/event identity unique for new entries | Prevent duplicate new history | Historical duplicate semantics |
| AuditLog | operation/resource/action identity, only if deduplication approved | Retry-safe audit | Audit append-only policy may reject uniqueness |

Every unique-index proposal requires a read-only duplicate audit before creation. No index build is authorized here.

Legacy Asset metadata is initialized lazily by the first guarded operation with a conditional CAS. Historical documents are not bulk-updated. If the absent-field branch is unsafe, use an exclusive maintenance window rather than a migration.

## 21. Failure and Recovery Matrix

| Failure | Evidence to compare | Recovery action |
|---|---|---|
| CAS conflict | Asset version/fence and operation marker | Reject or re-read; never overwrite |
| Stale owner after fence | Asset-local fence differs from owner fence | Reject write; mark stale owner |
| Expired lease | Lease expiry, owner, generation | Fence-first takeover; reconcile residual window |
| Takeover before fence | Lease/operation state, Asset fence | New owner not usable; install fence or recover |
| Fence timeout | Asset marker/version/fence | `recovery_required`; conditional retry after read |
| Asset CAS succeeded, operation update failed | Asset marker/version/business fields | Resume related steps; do not repeat Asset mutation |
| Related write succeeded, operation update failed | Related operation identity plus Asset marker | Verify and continue; no duplicate create |
| Claim exists but workflow record absent | Claim and operation identity | Recovery authority decides release or reconstructs operation; no TTL release |
| Lease released but claim active | Claim state and business record | Normal; claim remains until business transition |
| Bulk partial success | Per-item results and markers | Resume failed/recovery items only |
| Parent fenced, child not fenced | Both Asset markers/fences | Block completion; reconcile both before retry |
| Delete timeout | Asset existence plus operation marker | Conditional re-read; distinguish committed delete from unknown |
| History/audit timeout | Operation identity query | Verify existing entry; append only if absent and policy allows |
| Location ambiguity | Resolver result and branch context | Fail clearly; never choose arbitrary fallback |

## 22. Acceptance Test Plan

Each test must assert persisted state and invariants, not only HTTP status.

1. Two CAS operations with the same version: exactly one Asset update succeeds; version increments once.
2. Old owner writes after takeover fence: Asset predicate matches zero; business fields unchanged by old owner.
3. Lease expires while old process pauses: takeover requires fence-first protocol; recovery records any residual-window ambiguity.
4. Takeover crashes before fence: new owner cannot mutate; operation is recoverable.
5. Takeover crashes after fence: Asset marker/fence proves coordination advance; Lease replacement and business mutation remain separately verified.
6. Asset CAS succeeds, operation update fails: retry does not duplicate Asset mutation; related steps resume.
7. Related write succeeds, operation update fails: lookup finds operation identity; retry does not duplicate the related record.
8. Duplicate Assignment Create: same operation/result, one active claim and one assignment.
9. Duplicate Return: one return transition; second request converges or reports already returned.
10. Competing workflows: one claim wins; the other receives a conflict, not a second active occupancy.
11. Duplicate lease race: one persistent lease owner wins; duplicate insert is re-read.
12. Expired unique lease takeover: existing expired document is conditionally updated, never replaced by insert.
13. Parent-child Install/Dismantle race: deterministic ordering prevents deadlock; all affected Assets are fenced or operation is recovery-required.
14. Bulk partial success: per-Asset results identify successes and conflicts; retry affects only unresolved items.
15. Direct Mongoose bypass: static/instrumentation test fails the bypass path.
16. Delete with active workflow: conditional delete is rejected; no claim is silently released.
17. New placement at Maintenance Location: resolver rejects it.
18. Existing reference to Maintenance Location: resolver accepts it.
19. Return with no unique same-branch Warehouse: clear failure; Asset and Assignment remain consistent.
20. Transfer with inconsistent branch/location: cannot complete; Transfer status is not Completed.
21. Recovery mismatch: mismatched Asset marker, operation state, related identity, or claim state becomes `recovery_required`, not silently repaired.
22. Legacy Asset without fence/version fields: lazy initialization is conditional; concurrent initialization cannot both win.
23. Stale release: old owner cannot release a newer Lease.
24. Event multi-Asset booking: sorted locks, per-Asset CAS, and partial results are observable.
25. Deletion timeout: recovery distinguishes committed deletion from unknown outcome before retry.

## 23. Phased Implementation Roadmap

### Phase 0 — Evidence and policy freeze

Objective: approve conflict, pending reservation, idempotency, recovery authority, and deployment assumptions. Scope: read-only audits, duplicate preflight, writer inventory. No schema/index change. Tests: policy fixtures and writer inventory checks. Rollback: none. Exit: decisions recorded.

### Phase 1 — Coordinator primitives

Objective: implement operation repository, Asset CAS, Asset-local fence/markers, typed conflicts, and observability behind tests. Likely modules: new coordination service/repository and Asset access boundary. Schema/index changes: proposed fields and operation collection require approval. Rollback: feature flag to read-only shadow mode; no claims of protection for unmigrated writers. Exit: single-Asset CAS/fence tests pass.

### Phase 2 — Lease and Claim

Objective: persistent Lease acquisition/takeover/release and Workflow Claim lifecycle. Tests: races, stale owner, fence-first takeover, duplicate-key handling. Risk: Standalone residual window. Exit: recovery-required paths and metrics operational.

### Phase 3 — One reference workflow

Recommended first workflow: Assignment Create/Return because active statuses and return location rules are explicit. Migrate controller through adapter, preserving historical records. Exit: no direct Asset writes in that workflow and end-to-end recovery tests pass.

### Phase 4 — Transfer, Maintenance, Rental, Event

Migrate one workflow at a time. Fix ordering so business status cannot complete before Asset CAS. Use per-Asset event coordination. Exit: writer matrix shows migrated paths and partial rollout is visible.

### Phase 5 — Disposal, Delete, Install, Dismantle, Stock Opname

Add destructive conditional deletion, parent-child fencing, and Stock Opname CAS without occupancy claim. Exit: deletion and parent-child failure tests pass.

### Phase 6 — Imports, templates, bulk operations, scripts

Replace `create`, `insertMany`, `updateMany`, `deleteMany`, seed/reset, and direct scripts with coordinator calls or explicit maintenance mode. Asset Template route authorization must be verified and corrected before enabling mutation. Exit: static checks report no unapproved writer.

### Phase 7 — Enforcement and reconciliation

Enable CI static checks, runtime instrumentation, recovery dashboards, reconciliation reports, and removal of bypass paths. Exit: every writer is classified and protected or explicitly maintenance-only.

Partial implementation never provides complete concurrency protection. The rollout report must list every remaining uncoordinated writer and its risk.

## 24. Decision Register

### A. Already approved by the user

- Design-only scope; no code, database, schema, index, migration, seed, repair, API mutation, or configuration change.
- Workflow Claim is separate from Lease.
- Claim does not expire automatically and remains through active business workflow.
- Lease has owner/generation/heartbeat/expiry semantics and expiry does not release Claim.
- Asset-local fencing is required; Lease-generation checks alone are insufficient.
- CAS must cover every guarded Asset mutation.
- Historical records remain immutable.
- MongoDB Standalone limitations must be explicit; no cross-document atomicity claim.
- Location, Branch, Warehouse, Assignment status, Stock Opname, and snapshot rules in section 3.

### B. Proposed technical defaults

- Explicit `assetMutationVersion` rather than relying on `__v`.
- Asset-local `assetMutationFence`, `lastMutationOperationId`, and `lastMutationFence`.
- Fence-first takeover ordering.
- One exclusive active occupancy conflict group for active workflows.
- Idempotency keys mandatory for high-risk workflow transitions and bulk operations.
- Per-Asset child operations for bulk requests.
- Static checks plus runtime instrumentation to prevent bypass.
- No direct guarded `updateMany`, `deleteMany`, or raw `save`.

### C. Requires explicit user approval

1. Exact conflict matrix, especially whether Rental/Event/Maintenance/Transfer may coexist in any operational state.
2. Whether pending Transfer, Maintenance, Disposal, and Delete reserve an Asset.
3. Whether an approved pending claim blocks all ordinary movement or only active occupancy.
4. Idempotency-key mandate and scope; behavior when clients omit keys.
5. Recovery authority: automated service, designated admin, or manual operations team.
6. Whether audit/history events may use unique operation identities or must remain append-only even on retries.
7. Exact schema/index additions and preflight duplicate policy.
8. Whether hard delete is allowed with historical references and active child relationships.
9. Partial-success versus all-or-reject policy for bulk Event, Assignment, import, and parent-child operations.
10. Production exposure and authorization policy for Asset Template routes.
11. Lease duration, heartbeat interval, takeover grace period, and clock-skew tolerance.
12. Whether a replica-set deployment is acceptable later to reduce cross-document recovery windows.

## 25. Remaining Risks and Open Questions

- The live MongoDB topology and actual index state were not queried in this design-only review.
- External scripts or direct MongoDB clients may bypass all application safeguards.
- Asset-local fencing cannot close the expired-owner-before-fence residual window on Standalone.
- Existing related records lack operation identities; historical records cannot be retrofitted without violating immutability.
- The exact business semantics of pending workflow records are unresolved.
- Route-level middleware evidence cannot prove reverse-proxy or deployment middleware behavior.
- Mongoose middleware and query behavior must be tested when the coordinator is implemented; schema timestamps are not CAS.
- Unique-index creation may fail on existing duplicates and requires a read-only preflight.
- Clock skew can affect lease expiry; deployment time synchronization is a prerequisite.
- A recovery service can detect inconsistency but cannot infer the user's intended business outcome in every case.

## 26. Final Recommendation

Approve Revision 3 as the technical baseline only after the decision register's business-policy items are resolved. Implement the coordinator primitives and tests before migrating writers. Treat Asset-local fencing as the required stale-owner defense, but do not describe it as cross-document atomicity. Use fence-first takeover, conditional per-Asset CAS, durable operation identities, claims without TTL release, and explicit recovery-required handling.

Until every direct Asset writer is migrated or placed in an exclusive maintenance mode, the system must be described as partially protected. No workflow may report completion solely because a related document or Lease update succeeded. A workflow is complete only when its declared Asset, claim, related-document, and history/audit verification predicates are satisfied; otherwise it remains retryable or `recovery_required`.
