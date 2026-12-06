# Asset Mutation Coordination Architecture — Revision 2

Status: DESIGN ONLY — NOT IMPLEMENTED

Repository: `/workspace`
Target deployment: MongoDB standalone 6.0, Mongoose, Node.js, TypeScript

This document is a specification for staged implementation. It does not create collections, indexes, schema changes, migrations, repair jobs, API calls, or source-code changes.

## 1. Executive architecture overview

The Asset mutation protocol has four separate concerns:

1. Asset Document CAS
   - Protects one Asset document from lost updates.
   - Uses `_id + expected version` and an atomic version increment.
   - Produces `APPLIED`, `CONFLICT`, `NOT_FOUND`, or `INVALID_STATE`.

2. Workflow Claim
   - Represents an active business right, reservation, occupation, or exclusive workflow relationship.
   - Remains active after the originating AssetOperation is completed.
   - Is released only by a valid business transition.
   - Does not expire merely because a clock elapsed.

3. Lease Lock
   - Temporary coordination lock for a multi-step or multi-Asset operation.
   - Has owner, operation, heartbeat, expiry, and fencing information.
   - Is released when the operation no longer needs serialization.
   - Expiry never releases a Workflow Claim.

4. AssetOperation
   - Durable record of one requested mutation.
   - Provides idempotency, progress tracking, retry behavior, crash detection, and recovery state.
   - Does not provide cross-document atomicity on MongoDB standalone.

The protocol is:

```text
request
  -> create-or-replay AssetOperation
  -> acquire Workflow Claim when business policy requires it
  -> acquire Lease Lock when multi-step serialization requires it
  -> read Asset and persist expected version
  -> validate workflow conflicts and Location/Branch invariants
  -> perform conditional Asset CAS
  -> apply related-document change idempotently
  -> write new history/audit reference idempotently
  -> complete AssetOperation
  -> release Lease Lock conditionally
  -> retain Workflow Claim until the business workflow ends
```

This architecture prevents new lost updates and new conflicting operations after all writers are migrated. It does not rewrite or repair historical Assignment, AssetHistory, AuditLog, or existing Asset data automatically.

### Verified writer scope

The design covers the writer inventory from the preceding audit, including:

- `apps/backend/src/controllers/inventory.controller.ts`
- `apps/backend/src/controllers/assetTemplate.controller.ts`
- `apps/backend/src/controllers/assignment.controller.ts`
- `apps/backend/src/controllers/transfer.controller.ts`
- `apps/backend/src/controllers/maintenance.controller.ts`
- `apps/backend/src/controllers/rental.controller.ts`
- `apps/backend/src/controllers/event.controller.ts`
- `apps/backend/src/controllers/disposal.controller.ts`
- `apps/backend/src/controllers/stockOpname.controller.ts`
- `apps/backend/src/controllers/importExport.controller.ts`
- `apps/backend/src/migrateBranches.ts`
- `apps/backend/src/seedBranches.ts`
- `apps/backend/scripts/migrate-buildings.ts`
- destructive reset/seed paths, including `apps/backend/src/scripts/seed.ts` and the database controller paths identified by the audit.

Line ranges in the writer matrix are evidence from the read-only audit. Exact lines must be rechecked immediately before implementation because the working tree already contains unrelated local changes.

## 2. Separation of the four mechanisms

### 2.1 Asset CAS

Asset CAS answers:

> Did this writer update the same Asset version that it originally read?

It does not answer:

- whether an Assignment already exists;
- whether a Rental overlaps an Event;
- whether Maintenance is active;
- whether a Transfer is in flight;
- whether Delete is permitted;
- whether a claim belongs to the current workflow.

### 2.2 Workflow Claim

Workflow Claim answers:

> Does this workflow currently own or reserve a business-conflict slot for this Asset?

A successful Assignment Create has this lifecycle:

```text
Assignment claim: active
Assignment operation: completed
Lease: released
Assignment record: active
```

The claim stays active until a valid Assignment Return or equivalent business release operation completes.

A claim is not a mutex and is not a lock timeout. If its related operation crashes, it remains active or enters a recovery-visible state until the related workflow is verified. It must not be TTL-deleted.

### 2.3 Lease Lock

Lease Lock answers:

> Which process currently owns the temporary right to coordinate this multi-step mutation?

A lease is not business ownership. It is acceptable for a completed Assignment operation to release its lease while the Assignment Workflow Claim remains active.

Lease fields must include at least:

```text
assetId or lockKey
operationId
ownerToken
fencingGeneration
acquiredAt
heartbeatAt
expiresAt
releasedAt
```

An expired lease can be taken over by a new operation. The old process must be fenced from performing later writes.

### 2.4 AssetOperation

AssetOperation answers:

> What was requested, which steps are known to have completed, and can a retry safely continue?

It is not a Workflow Claim and must not be used to infer that a business workflow remains active after the operation completes.

## 3. Proposed coordination data models

These are design models only. No schema or collection is being created.

### 3.1 AssetOperation

```text
AssetOperation {
  _id
  operationId                 // immutable unique identifier
  operationType               // Assign, Return, RentalCreate, EventBook, ...
  idempotencyScope            // tenant/branch/user/API policy
  idempotencyKey
  requestFingerprint          // hash of normalized immutable request intent
  parentOperationId           // for bulk operations
  assetIds[]
  relatedType
  relatedId
  state                       // pending, claimed, asset_claimed, asset_applied,
                              // related_applied, completed, failed, recovery_required
  step                        // explicit current step
  expectedAssetVersions[]     // assetId + expected __v/domain version
  ownerToken
  leaseGeneration
  attempts
  resultSummary
  lastErrorCode
  lastErrorMessage
  recoveryReason
  createdAt
  updatedAt
  completedAt
}
```

`requestFingerprint` is required to detect a different request reusing the same idempotency key.

### 3.2 AssetWorkflowClaim

```text
AssetWorkflowClaim {
  _id
  assetId
  conflictGroup
  workflowType
  workflowId
  operationId                 // operation that created or changed this claim
  state                       // claimed, active, releasing, released, recovery_required
  isActive                    // true only for a live business claim
  ownerToken                  // optional operation owner; not lease ownership
  createdAt
  updatedAt
  releasedAt
  releaseOperationId
  recoveryReason
}
```

The fields `state` and `isActive` must have one defined interpretation. The recommended rule is:

- `isActive: true` means this claim participates in conflict checks.
- `state: claimed` means the claim is being established by an unfinished operation.
- `state: active` means the workflow is established.
- `state: releasing` means a release operation has claimed the business transition but has not completed.
- `state: released` means historical claim metadata remains, but it does not participate in conflict checks.
- `state: recovery_required` means it remains blocking until reconciled.

A claim tied to an unfinished operation must remain active. It may not be treated as released merely because the HTTP request ended.

### 3.3 AssetLease

```text
AssetLease {
  _id
  lockKey                    // usually assetId; sorted composite key for multi-resource lock
  assetId                    // optional when lockKey is a composite operation lock
  operationId
  ownerToken
  fencingGeneration          // monotonically increasing ownership epoch
  acquiredAt
  heartbeatAt
  expiresAt
  releasedAt
}
```

A lease has no business meaning after release. Its expiry is a coordination event, not a workflow transition.

### 3.4 Optional Asset mutation metadata

Two approaches are possible:

1. Operation record plus history reference only.
2. Add non-historical mutation metadata to Asset, such as:

```text
lastMutationOperationId
lastMutationAt
```

The second approach makes ambiguous recovery easier because the Asset itself records the operation identity. It is still not a complete substitute for AssetOperation and does not solve related-document ambiguity.

Revision 2 recommends:

- use Operation record and new history references as the minimum design;
- consider `lastMutationOperationId` for long-term implementation if recovery volume justifies the extra Asset fields;
- do not backfill this metadata into historical data automatically.

## 4. MongoDB 6.0 index design

MongoDB 6.0 supports partial indexes with `partialFilterExpression`, including a unique compound index whose partial predicate selects active documents. This must be verified against the exact deployed MongoDB build and index options before implementation; this document does not create the index.

### 4.1 Idempotency index

Recommended conceptual unique index on AssetOperation:

```text
unique(operationType, idempotencyScope, idempotencyKey)
```

A missing or empty idempotency key must not be silently converted to one shared value. For legacy requests without a key, use a generated request identity with weaker retry guarantees, or route them through a compatibility policy described in Section 8.

### 4.2 Active Workflow Claim uniqueness

For the default policy that allows at most one active claim per Asset per conflict group:

```text
unique(assetId, conflictGroup)
partialFilterExpression: { isActive: true }
```

This is implementable as a MongoDB 6.0 partial unique index. Released claims are excluded because `isActive` is false. They remain available for audit and recovery evidence.

This index means:

- one Asset may have multiple active claims if their `conflictGroup` values differ;
- one Asset cannot have two active claims in the same conflict group;
- a duplicate request for the same operation must be handled idempotently before interpreting duplicate-key as a business conflict.

Whether multiple conflict groups may be active simultaneously is a business rule. The recommended default is that all active occupancy groups are mutually exclusive through one shared `asset_occupancy` group. Separate groups should only exist for explicitly approved parallel workflows.

### 4.3 Claim identity index

The active-group index alone does not identify a repeated request. Add a conceptual unique index for claim identity, with a policy that retains released claims:

```text
unique(assetId, conflictGroup, operationId)
```

If one operation can legitimately create multiple claim records for the same Asset/group, use a distinct `claimKey` or one claim per operation and enforce:

```text
unique(operationId, assetId, conflictGroup)
```

The exact choice depends on whether claim handoff creates a new record or updates an existing claim. Recommended default: update the existing claim for a release/handoff and keep one claim identity per business workflow.

### 4.4 Lease indexes

Conceptual indexes:

```text
unique(lockKey)
index(expiresAt)
index(operationId)
```

`unique(lockKey)` prevents two unexpired/current lease documents for one lock key. Expired documents must be reclaimed with a conditional update or deleted only by the current takeover protocol.

### 4.5 Operation lookup indexes

Conceptual indexes:

```text
index(state, updatedAt)
index(parentOperationId)
index(assetIds)
index(recoveryRequired, updatedAt)
```

These support stuck-operation and recovery reports. They are design-only; no index is being created.

### 4.6 Partial unique index caveats

MongoDB partial unique indexes enforce uniqueness only for documents matching the partial predicate. They do not:

- release a claim automatically when a workflow ends;
- resolve a duplicate request;
- provide multi-document atomicity;
- prevent direct writes that bypass the collection policy;
- guarantee that `state` and `isActive` are internally consistent.

The application must update `state`, `isActive`, `releasedAt`, and release metadata in one conditional update on the claim document.

## 5. Conflict groups and business rules

### 5.1 Recommended conflict groups

The recommended initial groups are:

| Conflict group | Claiming workflows | Default rule |
|---|---|---|
| `asset_occupancy` | Assignment, Rental, Event, active Maintenance, Transfer in-transit, Disposal approval, Delete approval, Install, Dismantle | At most one active claim per Asset |
| `asset_parent_structure` | Install, Dismantle, parent reassignment | At most one active structural operation per affected child/parent set |
| `asset_stock_adjustment` | Stock Opname completion | Not an occupancy claim by default; CAS and active-workflow validation required |
| `asset_ownership` | Transfer approval | Included in occupancy by default; may require a separate branch-transfer claim if policy differs |

The default `asset_occupancy` group deliberately makes Assignment, Rental, Event, Maintenance, Transfer, Disposal, Delete, Install, and Dismantle mutually exclusive after their active/claiming phase begins.

A pending request may be non-blocking, but the transition into an active phase must acquire the claim before changing Asset or creating the active related record.

### 5.2 Multiple claims in different groups

The data model permits several active claims in different groups, but the initial business policy should not use that capability for occupancy workflows. For example:

- an open Stock Opname snapshot may coexist with an Assignment claim because Stock Opname is not an occupancy claim;
- Stock Opname completion must still fail or become conflict if the Asset version or active workflow changed after snapshot;
- a parent-structure claim may coexist with a non-mutating read-only snapshot but not with another structural mutation.

Any combination of active claims in different groups requires an explicit business rule and a coordinator validation table. Unique indexes alone cannot express all cross-group conflicts.

### 5.3 Active versus historical records

| Record state | Active claim? | Rule |
|---|---:|---|
| Assignment `assigned` | Yes | Active occupancy |
| Assignment `maintenance` | Yes | Active per existing application rule |
| Assignment `returned` | No | Historical; snapshot immutable |
| Assignment `isDeleted: true` | No | Not active, even if old status remains assigned |
| Rental active | Yes | Occupancy |
| Event scheduled/ongoing | Yes | Occupancy |
| Event completed/cancelled | No | Release only through verified business transition |
| Maintenance pending/request | Decision | Recommended non-blocking until accepted/start |
| Maintenance accepted/in-progress | Yes | Occupancy |
| Transfer pending | Decision | Recommended non-blocking until in-transit |
| Transfer in-transit | Yes | Occupancy and branch transition |
| Disposal request | Decision | Recommended non-blocking until approval processing |
| Disposal approved/processing | Yes | Exclusive terminal workflow |
| Delete pending | Decision | Recommended non-blocking until approval |
| Delete approval processing | Yes | Exclusive destructive workflow |
| Stock Opname open | No | Snapshot only |
| Stock Opname completion | Temporary operation claim | CAS and active-workflow validation |
| Recovery-required operation/claim | Yes/blocking | Manual or approved recovery required |

Business approval is required for all rows marked `Decision`.

## 6. Workflow Claim lifecycle

A claim is created before the workflow creates or commits its active related record. It becomes `active` only after the business workflow is established.

### 6.1 Claim establishment

```mermaid
stateDiagram-v2
    [*] --> claimed: insert claim with isActive=true
    claimed --> active: related workflow and Asset CAS verified
    claimed --> recovery_required: ambiguous failure
    claimed --> released: validated cancellation before activation
    active --> releasing: valid business release starts
    releasing --> released: release CAS succeeds
    releasing --> recovery_required: release side effect ambiguous
    recovery_required --> active: evidence shows workflow still active
    recovery_required --> released: verified business release/reconciliation
    released --> [*]
```

Rules:

- `claimed` remains active and blocks conflicting claims.
- `active` remains active after AssetOperation becomes completed.
- `releasing` remains active until the release operation completes.
- `recovery_required` remains active by default.
- No TTL index may delete active or recovery-required claims.
- Released records remain for audit; the active unique partial index ignores them.

### 6.2 Claim handoff

A claim is not silently moved from one workflow to another. The coordinator must:

1. acquire a Lease on the Asset;
2. verify old workflow state and release authority;
3. conditionally transition old claim to `releasing`;
4. complete the old workflow release;
5. conditionally set old claim `released`;
6. create the new claim;
7. if any step becomes ambiguous, retain blocking state and mark recovery-required.

Because standalone MongoDB cannot atomically update both claim documents, there is a short handoff interval. The old claim should remain active until its release is verified. The new claim must not be created before the unique active index permits it.

## 7. AssetOperation state machine

### 7.1 States

```text
pending
claimed
asset_claimed
asset_applied
related_applied
completed
failed
recovery_required
```

### 7.2 Valid transitions

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> claimed: conditional claim by operation owner
    claimed --> asset_claimed: workflow claim/lease verified
    claimed --> failed: no side effect and definitive validation failure
    asset_claimed --> asset_applied: Asset CAS APPLIED
    asset_claimed --> failed: definitive pre-write failure
    asset_claimed --> recovery_required: Asset write outcome ambiguous
    asset_applied --> related_applied: related write verified
    asset_applied --> recovery_required: related outcome ambiguous
    related_applied --> completed: history/audit and result finalized
    related_applied --> recovery_required: finalization outcome ambiguous
    failed --> claimed: explicit retry only when no side effect exists
    recovery_required --> asset_applied: recovery proves Asset step applied
    recovery_required --> related_applied: recovery proves related step applied
    recovery_required --> completed: all side effects verified
    recovery_required --> failed: recovery proves no side effect
```

### 7.3 Forbidden transitions

The following are forbidden:

- `completed -> pending`;
- `completed -> claimed` for the same operation;
- `failed -> claimed` when any side effect may have succeeded;
- `recovery_required -> pending`;
- changing `expectedAssetVersions` during retry;
- releasing a Workflow Claim because the operation reached `completed`;
- releasing a Lease without owner and fencing verification;
- applying a related write when the operation fingerprint does not match the retry request.

### 7.4 Conditional state updates

Every Operation state update must filter by:

```text
operationId
currentState
ownerToken or owner condition
```

For lease-owned steps, also require:

```text
leaseGeneration == current fencing generation
```

The state transition must update `updatedAt`, `step`, and error/result metadata atomically on the Operation document.

### 7.5 Side-effect identity

Every Asset, related-document, history, and audit mutation must carry or be discoverable by `operationId`.

Before applying a step:

1. inspect Operation state;
2. inspect target document for operation identity/reference;
3. if already applied, advance state without repeating the side effect;
4. if not applied, perform a conditional write;
5. if the outcome is ambiguous, set `recovery_required`.

## 8. Idempotency specification

### 8.1 New endpoints

Idempotency key should be mandatory for new mutation endpoints and required for high-risk existing endpoints during migration:

- Assignment Create/Return/Delete;
- Rental Create/Delete;
- Event booking/release;
- Maintenance transitions;
- Transfer approval;
- Disposal approval;
- Delete approval;
- bulk operations.

A request without a key must not be described as fully idempotent.

### 8.2 Legacy endpoints without a key

Compatibility policy options:

1. Reject missing keys after a client migration period.
2. Generate a server request ID, providing only best-effort duplicate detection.
3. Derive a deterministic key from a safe business command, such as workflow ID plus transition, only where it is guaranteed unique.

Recommended staged policy:

- accept missing keys initially but emit a metric and warning;
- use a generated request ID for tracing, not as a duplicate guarantee;
- require explicit idempotency keys before enabling automatic retry.

### 8.3 Scope

Recommended scope:

```text
(operationType, actor/tenant scope, idempotencyKey)
```

For this single-tenant/branch-aware application, `idempotencyScope` should include the business security boundary that controls whether two users may legitimately use the same key. Do not scope only by endpoint if the same operation type can be reached through aliases.

The exact tenant/branch model is `UNKNOWN / NEEDS VERIFICATION` from the available source. It must be confirmed before finalizing the key scope.

### 8.4 Same key, different request

Store a normalized request fingerprint. If the same scoped key is reused with a different fingerprint:

```text
return IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST
```

Do not overwrite the original operation and do not create a second operation.

### 8.5 Replay behavior

- `completed`: replay stored result or a safe result reference.
- `pending`, `claimed`, `asset_claimed`, `asset_applied`, `related_applied`: return an in-progress response or allow the same owner to resume.
- `failed`: retry only if no side effect exists and the failure is retryable.
- `recovery_required`: return recovery-required; never blind retry.

## 9. Asset CAS specification

### 9.1 Standard

All existing-Asset writers must use one coordinator-level CAS primitive:

```text
filter:
  _id: assetId
  __v: expectedVersion
  optional expected business state

update:
  $set: mutationFields
  $inc: { __v: 1 }
```

The coordinator must classify the result as:

```text
APPLIED
CONFLICT
NOT_FOUND
INVALID_STATE
```

`expectedVersion` is read once for the operation, persisted on AssetOperation, and never silently replaced during retry.

### 9.2 Classification

- `APPLIED`: exactly one matching Asset was changed and version incremented.
- `CONFLICT`: Asset exists but the version predicate no longer matches.
- `NOT_FOUND`: Asset does not exist, or a non-ambiguous lookup proves it absent.
- `INVALID_STATE`: version may match, but business-state predicate is not valid, such as active claim conflict or disposed Asset.

A zero `modifiedCount` must not be interpreted as success.

### 9.3 Mongoose method rules

`save()`:

- Mongoose `save()` may increment `__v`, but default behavior must not be treated as a complete optimistic concurrency guarantee.
- If `optimisticConcurrency: true` is used, its exact behavior must be verified for this schema and all save paths.
- The coordinator standard should still record expected version and classify stale saves explicitly.

`findByIdAndUpdate()` and `findOneAndUpdate()`:

- Do not assume automatic version filtering.
- The filter must explicitly include `_id` and expected `__v`.
- The update must explicitly `$inc` `__v`.
- `runValidators` and `new` do not provide concurrency control.

`updateOne()`:

- This is the preferred single-Asset primitive for explicit CAS.
- The filter must include version and any expected business state.

`updateMany()`:

- Must not be used for guarded Asset state transitions.
- It cannot provide per-Asset expected versions or reliable per-Asset result classification.

`bulkWrite()`:

- May be used for bulk CAS only when each `updateOne` item has its own Asset ID and expected version.
- Per-item outcomes must be mapped to child operations.
- A single aggregate `modifiedCount` is insufficient.

### 9.4 Legacy documents without `__v`

Use lazy bootstrap CAS without migration:

```text
filter: { _id: assetId, __v: { $exists: false } }
update: { $set: mutationFields, __v: 1 }
```

Exactly one writer should bootstrap a legacy Asset. If the update does not match, reread and use normal CAS. The original expected version for the first operation remains the legacy state; it is not silently refreshed.

### 9.5 Legacy writers that bypass CAS

A single direct writer can still overwrite a CAS-protected Asset. Therefore:

- all controller writers must be migrated through the coordinator;
- `Asset.updateMany()` on controlled fields is prohibited outside maintenance-only code;
- scripts must use the same coordinator or run under exclusive maintenance mode;
- code review/static checks must flag direct `Asset.findByIdAndUpdate`, `findOneAndUpdate`, `updateOne`, `updateMany`, `bulkWrite`, and `save()` mutations;
- a database user or deployment policy should prevent unreviewed direct writers where operationally possible.

`__v` alone cannot protect against a writer that omits the predicate.

### 9.6 `__v` versus `assetMutationVersion`

Initial standard: use `__v` explicitly because it avoids historical migration and is already part of Mongoose documents.

Long-term option: add a domain-specific `assetMutationVersion` while retaining `__v` for ORM behavior. This is more explicit but requires all writers to update it and requires a lazy bootstrap rule. It is not required for Revision 2 implementation planning.

## 10. Lease fencing and ownership

### 10.1 Why ownerToken alone is insufficient

If process A holds lease generation 4 and stops heartbeating, process B may take over generation 5. Process A may later resume with the old owner token. If writes only check the token stored by process A, stale ownership can be mishandled.

Owner token identifies a process/operation. It does not by itself establish an ordering of ownership epochs.

### 10.2 Fencing design

On every lease acquisition or takeover, atomically increase `fencingGeneration`:

```text
AssetLease:
  lockKey
  ownerToken
  operationId
  fencingGeneration: N
  expiresAt
```

The active Operation record also stores generation N.

Every important lease-owned step must conditionally update the Operation and, where possible, the target document with:

```text
operationId
ownerToken
leaseGeneration: N
```

If the target document does not contain operation ownership metadata, the step must first conditionally update the Operation record with the current generation and then perform the Asset CAS. The coordinator must revalidate the lease immediately before each irreversible step.

### 10.3 Standalone limitation

MongoDB standalone provides atomicity for individual document updates, not a transaction across Lease, Operation, Asset, related document, and history.

Therefore fencing is strongest when:

- all writes pass through the coordinator;
- every step checks current Operation ownership/generation;
- Asset CAS also checks expected version;
- stale processes cannot directly access the write path;
- lease heartbeat and expiry are conservative.

No standalone design can prevent a process that has already issued an unconditional database write outside the protocol. Bypass prevention is therefore a required application and deployment control.

### 10.4 Lease lifecycle

```mermaid
stateDiagram-v2
    [*] --> available
    available --> held: atomic acquire, generation increments
    held --> held: owner heartbeat with same generation
    held --> released: owner conditional release
    held --> expired: expiresAt reached
    expired --> held: takeover increments generation
    held --> recovery_required: ambiguous release or ownership state
    recovery_required --> available: verified cleanup
```

Expired does not mean the workflow claim is released. The new owner must still inspect the Operation and Claim state.

## 11. Sequence diagrams

### 11.1 Assignment Create

```mermaid
sequenceDiagram
    participant C as Client
    participant M as Mutation Coordinator
    participant O as AssetOperation
    participant W as WorkflowClaim
    participant L as Lease
    participant A as Asset
    participant R as Assignment
    participant H as AssetHistory

    C->>M: Create assignment + idempotency key
    M->>O: create-or-get by scoped key + fingerprint
    O-->>M: operationId
    M->>W: insert active asset_occupancy claim
    W-->>M: claimed or duplicate-key conflict
    M->>L: acquire Asset lease, generation N
    M->>A: read Asset and expected __v
    M->>M: validate branch, location, active claims
    M->>A: CAS _id + __v + state, increment __v
    A-->>M: APPLIED
    M->>O: conditional state asset_applied
    M->>R: create Assignment with operationId, idempotent predicate
    M->>H: create ASSIGN history with operationId
    M->>O: conditional state completed
    M->>L: release by owner + generation
    Note over W: Claim remains active until Assignment Return
    M-->>C: success/replayable result
```

### 11.2 Assignment Return

```mermaid
sequenceDiagram
    participant C as Client
    participant M as Coordinator
    participant O as Operation
    participant W as Claim
    participant L as Lease
    participant R as Assignment
    participant A as Asset
    participant H as History

    C->>M: Return assignment + idempotency key
    M->>O: create-or-get operation
    M->>L: acquire lease generation N
    M->>R: verify target assignment is current active assignment
    M->>W: verify no other active occupancy claim
    M->>A: read __v and branch/location
    M->>M: resolve deterministic same-branch warehouse
    M->>A: CAS status/location/snapshot + increment __v
    A-->>M: APPLIED
    M->>R: CAS assignment assigned/maintenance -> returned
    M->>W: conditional active -> releasing/released
    M->>H: create RETURN history
    M->>O: completed
    M->>L: release lease
    M-->>C: success
```

The exact order of Asset and Assignment release must be finalized with recovery policy. The recommended rule is to retain the claim until both sides are verified, so an ambiguous intermediate state remains blocked rather than being released optimistically.

### 11.3 Rental Create

```mermaid
sequenceDiagram
    participant C as Client
    participant M as Coordinator
    participant O as Operation
    participant W as Claim
    participant L as Lease
    participant A as Asset
    participant R as Rental

    C->>M: Create rental + idempotency key
    M->>O: create-or-get
    M->>W: acquire asset_occupancy claim
    M->>L: acquire lease generation N
    M->>A: read __v/current claims
    M->>M: reject Assignment/Event/Maintenance conflicts
    M->>A: CAS rented + canonical location snapshot
    M->>R: create Rental with operationId
    M->>O: completed
    M->>L: release lease
    Note over W: Rental claim remains active until valid rental release
```

### 11.4 Event Booking

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Parent Operation
    participant Ch as Child Operations
    participant W as Claims
    participant L as Leases
    participant A as Assets
    participant E as Event

    C->>P: Book event with Asset list
    P->>Ch: create one child operation per Asset
    Ch->>Ch: deduplicate and sort Asset IDs
    loop each Asset in sorted order
        Ch->>W: acquire active event/occupancy claim
        Ch->>L: acquire lease with fencing generation
        Ch->>A: read expected __v
        Ch->>A: CAS status=event
    end
    Ch->>E: create/update booking idempotently
    Ch->>P: report per-Asset results
    P->>P: completed or partial/recovery-required
    Ch->>L: release leases
    Note over W: Successful Event claims remain until release/completion
```

### 11.5 Maintenance Start

```mermaid
sequenceDiagram
    participant C as Client
    participant M as Coordinator
    participant O as Operation
    participant T as Ticket
    participant W as Claim
    participant L as Lease
    participant A as Asset
    participant R as Assignments

    C->>M: Start maintenance
    M->>O: create-or-get
    M->>T: conditional ticket transition to In Progress
    M->>W: acquire maintenance/occupancy claim
    M->>L: acquire lease generation N
    M->>A: read __v and active claims
    M->>A: CAS status=maintenance
    M->>R: release affected assignments only through conditional transitions
    M->>O: completed
    M->>L: release lease
    Note over W: Maintenance claim remains active until terminal release
```

If ticket transition occurs before claim acquisition and the claim fails, the ticket must enter an explicit conflict/recovery state; it must not silently remain In Progress without a claim.

### 11.6 Transfer Approval

```mermaid
sequenceDiagram
    participant C as Client
    participant M as Coordinator
    participant O as Operation
    participant T as Transfer
    participant W as Claim
    participant L as Lease
    participant A as Asset
    participant Loc as Location

    C->>M: Approve transfer
    M->>O: create-or-get
    M->>W: acquire transfer/occupancy claim
    M->>L: acquire lease generation N
    M->>T: CAS InTransit -> approval-processing/completed step
    M->>A: read current __v, branch, location, claims
    M->>Loc: validate destination Location branch/state
    M->>A: CAS branchId + complete location snapshot + __v
    M->>O: mark asset_applied/related_applied
    M->>T: finalize transfer idempotently
    M->>O: completed
    M->>L: release lease
    Note over W: Release transfer claim only after branch ownership is verified
```

Transfer must not change `branchId` while retaining a source-branch `locationId` and snapshot.

### 11.7 Bulk operation

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Parent
    participant Ch as Child Operations
    participant W as Claims
    participant L as Leases
    participant A as Assets
    participant R as Related Records

    C->>P: bulk request + parent idempotency key
    P->>Ch: create/replay child operation per Asset
    Ch->>Ch: deduplicate and sort IDs
    loop each child
        Ch->>W: acquire per-Asset claim
        Ch->>L: acquire in deterministic order
        Ch->>A: CAS with child expected version
        Ch->>R: apply related mutation idempotently
        Ch->>P: applied/conflict/failed/recovery-required
    end
    P->>P: completed, partial, failed, or recovery-required
    Ch->>L: conditional release
```

## 12. Crash recovery without transactions

MongoDB standalone does not provide the required cross-document atomicity. Every ambiguous result must be represented explicitly.

| Failure point | Possible state | Detection | Retry safe? | Automatic recovery | Manual review |
|---|---|---|---:|---:|---:|
| Operation created, claim not created | Operation pending; no business claim | Operation has no claim reference | Yes, same operation/fingerprint | Yes, claim acquisition | No unless stuck beyond SLA |
| Claim created, Asset unchanged | Active/claimed claim; operation not asset-applied | Claim `operationId` plus Asset version/state | Yes, resume same operation | Yes if claim and operation ownership are valid | If claim is orphaned or request intent unclear |
| Asset CAS succeeds, Operation not updated | Asset version advanced; operation before asset-applied | Asset operation marker if available; otherwise history/claim and expected mutation inspection | Not blind | Yes only with unambiguous evidence | Required if fields could match another operation |
| Operation asset-applied, related record absent | Asset changed; related missing | Operation step plus related lookup by operationId | Yes, related step only | Yes if Asset step is unambiguous | If related identity cannot be determined |
| Related document succeeds, response timeout | Asset/related may be complete; client did not receive response | Operation and related `operationId` lookup | Yes, replay operation; no duplicate write | Yes | No if evidence is clear |
| History succeeds, Operation not completed | Business mutation/history present; operation stale | History reference and operation lookup | Yes, finalize operation only | Yes | If history is duplicate or incomplete |
| Lease expires while old process still runs | New owner may have generation N+1; old process may resume | Lease generation/owner and Operation state | Only new owner may continue | Yes after old owner is fenced | Required if old direct write may have occurred |
| Same idempotency key, same request | One operation record | Unique operation index and fingerprint | Yes, replay/resume | Yes | No |
| Same idempotency key, different request | Original operation exists with different fingerprint | Fingerprint mismatch | No | No | User/client correction required |
| Claim release succeeds, Operation not completed | Workflow claim released; operation stale | Claim released with releaseOperationId | Only finalize/reconcile; do not re-release | Yes if related release is verified | Required if Asset release is ambiguous |
| Asset CAS outcome timeout | Server cannot know whether update committed | Re-read Asset version/marker/history | No blind retry | Only if operation marker proves outcome | Yes if no marker and state is ambiguous |

### 12.1 Recovery rules

- Never retry an ambiguous database write blindly.
- Re-read by operation identity, expected version, claim reference, related reference, and history reference.
- Automatic recovery may advance an operation when all evidence is unambiguous.
- `recovery_required` blocks conflicting workflow mutation.
- Recovery must not rewrite historical Assignment or AssetHistory records.
- A recovery operation must use a new recovery operation ID while retaining the original operation ID as reference.

### 12.2 Metadata tradeoff

Operation record and history reference alone preserve the no-migration goal but make Asset-step recovery harder when the process crashes immediately after a successful CAS.

`lastMutationOperationId` on Asset improves detection, but:

- it adds a new field to future writes;
- it does not make related-document writes atomic;
- it must be updated in the same CAS operation;
- it still cannot prove a timed-out history write.

Recommendation: start with Operation plus explicit history/reference lookup, then add mutation metadata if operational tests show unacceptable ambiguity.

## 13. Bulk and multi-Asset coordination

### 13.1 Parent and child operations

A bulk request creates:

```text
parent AssetOperation
child AssetOperation per Asset
```

The parent stores requested Asset IDs and policy. Each child stores its own:

- expected version;
- claim identity;
- lease generation;
- result;
- recovery state;
- idempotency identity derived from parent key plus stable Asset identity.

### 13.2 Deterministic order

Before claims or leases:

1. validate IDs;
2. remove duplicates;
3. sort canonical ObjectId strings ascending;
4. acquire in that order;
5. release in reverse or explicitly conditional order.

This reduces deadlock risk when concurrent operations overlap on different Asset sets.

### 13.3 Partial success

Partial success is allowed only when the business API can represent per-Asset outcomes and the related document can contain only successful Assets. Recommended for:

- bulk assignment update;
- bulk assignment delete;
- bulk import;
- some Event booking workflows.

All-or-nothing should be used when a partially applied business document is invalid. On standalone, all-or-nothing requires compensation/recovery, not a claim of true atomicity.

### 13.4 Install/Dismantle

Install/Dismantle requires coordination for:

- child Asset;
- parent Asset when `parentAssetId` is involved;
- target Location and branch;
- slot/capacity semantics.

Acquire child and parent locks in sorted ID order. Validate:

- parent existence;
- same branch;
- no self-reference;
- no cycle;
- parent type/status/capacity;
- no conflicting occupancy claim;
- canonical Location snapshot when placing directly at a Location.

Dismantle must select a Warehouse deterministically within the Asset's own branch/outlet. No cross-branch fallback is permitted.

## 14. Writer coverage matrix

Classification:

- `CAS + CLAIM`: existing Asset mutation plus business conflict coordination.
- `CAS only`: existing Asset mutation where no long-lived business claim is created.
- `VALIDATION`: Asset insert or non-Asset write requiring validation but no existing-Asset CAS.
- `LEASE`: multi-Asset or multi-step serialization in addition to the base classification.
- `MAINTENANCE`: exclusive maintenance window only.
- `READ-ONLY`: no Asset mutation.

| Writer and evidence | Classification | Required protocol |
|---|---|---|
| `createAsset`, `inventory.controller.ts:212-306`; routes `inventory.routes.ts:31-32` | VALIDATION | New Asset only; canonical Location resolver; branch and parent validation; no existing Asset CAS |
| `updateAsset`, `inventory.controller.ts:308-441`; routes `:49-51` | CAS + CLAIM | CAS for all controlled fields; active claim validation; canonical location snapshot; parent/branch checks |
| `deleteAsset`, `inventory.controller.ts:443-480`; routes `:64-65` | CAS + CLAIM | Exclusive delete claim; conditional delete/tombstone; reject active workflows |
| `bulkDeleteAssets`, `inventory.controller.ts:482-548`; route `:61-62` | CAS + CLAIM + LEASE | Child operation per Asset; sorted IDs; no unconditional `deleteMany` |
| `installAsset`, `inventory.controller.ts:692-766`; routes `:41-42` | CAS + CLAIM + LEASE | Child/parent coordination; full snapshot; branch/cycle/capacity checks |
| `dismantleAsset`, `inventory.controller.ts:768-874`; routes `:43-44` | CAS + CLAIM + LEASE | Child/warehouse coordination; deterministic same-branch warehouse |
| `requestDeleteAsset`, `inventory.controller.ts:876-944`; routes `:54-55` | CAS + CLAIM policy | Pending request policy; active claim decision; conditional `pending_delete` transition |
| `approveDeleteAsset`, `inventory.controller.ts:946-992`; routes `:56-57` | CAS + CLAIM | Exclusive destructive claim; no active workflow |
| `rejectDeleteAsset`, around `inventory.controller.ts:994-1029`; routes `:58-59` | CAS + CLAIM | Conditional transition; recompute valid status, do not unconditional `active` |
| `createAssignment`, `assignment.controller.ts:20-84`; route `assignment.routes.ts:21` | CAS + CLAIM + LEASE | Claim before Assignment create; location resolver; Assignment status active |
| `returnAsset`, `assignment.controller.ts:112-146`; route `:27` | CAS + CLAIM + LEASE | Verify current assignment; deterministic same-branch Warehouse; release claim only after verification |
| `deleteAssignment`, `assignment.controller.ts:246-264`; route `:26` | CAS + CLAIM + LEASE | Check other active claims; do not release based on one stale record |
| `updateAssignment`, `assignment.controller.ts:277-306`; route `:25` | CAS + CLAIM | Only active assignment; full location snapshot; historical snapshot immutable |
| `bulkUpdateRecipient`, `assignment.controller.ts:327-363`; route `:22` | CAS + CLAIM + LEASE | Child operations; sorted IDs; per-Asset results |
| `bulkDeleteRecipient`, `assignment.controller.ts:381-403`; route `:23` | CAS + CLAIM + LEASE | Child release operations; no blind `active` reset |
| `approveTransfer`, `transfer.controller.ts:162-226`; route `transfer.routes.ts:22` | CAS + CLAIM + LEASE | Branch/location atomic consistency; transfer claim; source/destination validation |
| `createMaintenanceRecord`, `maintenance.controller.ts:357-393`; routes around `:48-49` | CAS + CLAIM | Policy decides pending versus active claim; Asset status transition conditional |
| `acceptTicket`, `maintenance.controller.ts:395-466`; route around `:59` | CAS + CLAIM + LEASE | Ticket CAS; maintenance claim; Asset CAS; assignment release coordination |
| `startTicket`, `maintenance.controller.ts:468-507`; route around `:60` | CAS + CLAIM + LEASE | Ticket and Asset conditional transitions; no unconditional maintenance write |
| `updateTicketStatus`, around `maintenance.controller.ts:548+` | CAS + CLAIM | State-specific transitions and claim ownership |
| `completeTicket`, around `maintenance.controller.ts:701+` | CAS + CLAIM + LEASE | Release only correct claim/assignment; no arbitrary restore |
| `cancelTicket`, around `maintenance.controller.ts:812+` | CAS + CLAIM | Valid terminal transition and claim release |
| `updateMaintenanceRecord`, `maintenance.controller.ts:946-987`; route `:75` | CAS + CLAIM | Body whitelist; operation coordinator mandatory; terminal query must exclude deleted assignments |
| `updateTicketWork`, `maintenance.controller.ts:1382-1423` | CAS + CLAIM + LEASE | Tie restored Assignment to correct ticket/claim |
| Maintenance record delete, `maintenance.controller.ts:1007-1016` | VALIDATION / REVIEW | Does not currently write Asset; must not silently remove an active claim or leave unresolved recovery |
| `createRental`, `rental.controller.ts:24-46` | CAS + CLAIM + LEASE | Occupancy claim before Rental; canonical location snapshot |
| Rental update, `rental.controller.ts:149-177` | CAS + CLAIM | Owner claim; location CAS; full snapshot |
| Rental delete, `rental.controller.ts:191-207` | CAS + CLAIM + LEASE | Release only owning Rental claim; recompute resulting state |
| Event create/booking, `event.controller.ts:40-89` | CAS + CLAIM + LEASE | Per-Asset claims; schedule validation; parent/child operations |
| Event update/release/rebook, `event.controller.ts:348-418` | CAS + CLAIM + LEASE | Event ownership; no unconditional release; per-Asset CAS |
| Event delete/completion, `event.controller.ts:507-520` | CAS + CLAIM + LEASE | Release only event-owned claims and verify no replacement workflow |
| Disposal approval, `disposal.controller.ts:83-128` | CAS + CLAIM + LEASE | Exclusive disposal claim; expected state; idempotent history |
| Stock Opname completion, `stockOpname.controller.ts:262-306` | CAS + validation; LEASE for bulk | Snapshot version CAS; reject newer active workflow; per-Asset result |
| Stock Opname start/import item, `stockOpname.controller.ts:159-175,424-485` | VALIDATION / READ-ONLY Asset | No Asset write at current audit scope; do not create occupancy claim automatically |
| Asset import/bulk import, `importExport.controller.ts:1049-1102,1271-1325` | VALIDATION | New Asset; canonical resolver; branch/status/serial validation; row idempotency |
| Asset Template generate, `assetTemplate.controller.ts:118-170` | VALIDATION + LEASE for serial counter | New Asset; atomic template counter protocol; canonical Location; unique serial |
| Asset clone, `assetTemplate.controller.ts:172-235` | VALIDATION | New Asset; unique serial; source validation; full snapshot |
| Asset bulk clone, `assetTemplate.controller.ts:237-308` | VALIDATION + LEASE | Child operations; unique serial; file-copy compensation/recovery |
| `migrateBranches.ts:34-64` | MAINTENANCE + CAS/LEASE | Exclusive maintenance mode; no `{}` unconditional update; branch/location reconciliation policy |
| `seedBranches.ts:41-53` | MAINTENANCE + CAS/LEASE | Exclusive maintenance mode; only missing branch IDs; report all conflicts |
| `scripts/migrate-buildings.ts:23-33` | MAINTENANCE + CAS/LEASE | Exclusive mode; per-Asset CAS; no historical rewrite without approval |
| `scripts/seed.ts:166-183` and destructive database controller paths | EXCLUSIVE DESTRUCTIVE | Global maintenance mode; application writers blocked; explicit confirmation; no Asset Guard alone is sufficient |
| Asset Template CRUD, `assetTemplate.controller.ts:53-116` | VALIDATION | Does not directly write Asset; authentication still required |
| Transfer create/send/manager approve/reject/update | VALIDATION / NON-ASSET | No Asset write in audited paths; Transfer state still needs its own CAS |
| Asset reads/export/stats | READ-ONLY | No mutation protocol required |

### 14.1 Asset Template authentication blocker

The audited `apps/backend/src/routes/assetTemplate.routes.ts:11-25` did not show `protect` or role/permission middleware. Because the routes include generation and template CRUD, this is a production security blocker unless authentication is applied at an unseen mount-level middleware.

The mount-level middleware must be verified in `apps/backend/src/index.ts` and route registration before implementation. Until verified, treat Asset Template routes as `UNKNOWN / NEEDS VERIFICATION` and block production deployment of mutation routes.

### 14.2 Preventing direct-writer bypass

Required controls:

1. Export one coordinator API for controlled Asset mutation.
2. Prohibit controllers from calling controlled Asset model writes directly.
3. Add review/static checks for direct writes to controlled fields.
4. Classify scripts as coordinator-compatible or maintenance-only.
5. Deny normal API mutation during exclusive maintenance mode.
6. Add tests that deliberately issue concurrent writes through every migrated route.
7. Preserve a read-only reconciliation report to detect any writer that bypassed the protocol.

## 15. Location and Branch integration

### 15.1 Canonical location tuple

`locationId` is the canonical source of truth. Every write that changes it must regenerate together:

```text
locationId
location
locationDetail
building
```

The resolver is read-only. It may read the Location hierarchy, but it must not mutate Location while resolving an Asset placement.

### 15.2 Placement modes

`existing-reference`:

- Active, Inactive, or Maintenance Location may remain referenced when policy permits;
- branch ownership must remain valid;
- no new placement is created merely by retaining an existing reference.

`new-placement`:

- only Location state Active is allowed;
- Location branch/outlet must match Asset branch;
- full snapshot is generated before CAS.

### 15.3 Writer-specific rules

Inventory Asset Update:

- acquire claim/lease when changing controlled fields;
- resolve target Location through canonical resolver;
- include complete snapshot in one Asset CAS;
- validate parent changes and branch consistency.

Transfer Approval:

- acquire transfer/occupancy claim;
- validate source Asset branch and destination branch;
- require destination Location or prove existing Location belongs to destination branch;
- set `branchId` and complete snapshot in one CAS;
- never leave destination branch paired with source Location.

Install:

- lock child and parent in sorted order;
- if direct Location placement, require new-placement policy and generate full snapshot;
- if parent placement, validate parent branch/type/status/capacity and clear or preserve Location according to one explicit policy;
- prevent self-reference and cycles.

Dismantle:

- lock child and current parent if applicable;
- select Warehouse deterministically in Asset's own branch/outlet;
- reject if no unique valid Warehouse exists;
- generate complete snapshot;
- do not use a cross-branch fallback.

Assignment Return:

- release only the current Assignment's claim;
- verify no other active occupancy claim remains;
- select deterministic same-branch Warehouse when return requires relocation;
- preserve historical Assignment location snapshot; never rewrite returned records.

## 16. Observability and reconciliation

### 16.1 Required operation audit trail

Every new operation should expose/log:

```text
operationId
parentOperationId
requestId
idempotencyScope
operationType
assetId
workflowId
expectedVersion
actualVersion when conflict is known
claimId
leaseGeneration
step
state
result
errorCode
```

Credential secrets and passwords must not be logged.

### 16.2 Metrics

```text
asset_operation_total{type,state,result}
asset_operation_conflict_total{type}
asset_operation_retry_total{type}
asset_operation_recovery_required_total{type}
asset_claim_conflict_total{conflictGroup}
asset_claim_orphan_total
asset_lease_acquire_total{result}
asset_lease_takeover_total
asset_lease_expired_total
asset_lease_fencing_reject_total
asset_cas_total{writer,result}
asset_idempotency_replay_total{type}
asset_idempotency_key_reuse_total
asset_bulk_child_total{result}
asset_location_branch_mismatch_total
```

### 16.3 Read-only reconciliation

The report must detect, without modifying data:

- multiple active claims for one Asset;
- active Assignment with `assigned` or `maintenance` semantics inconsistent with Asset state;
- returned or `isDeleted:true` Assignment counted as active;
- Asset branch and Location branch mismatch;
- stale location snapshot;
- invalid parent, self-reference, cycle, or parent branch mismatch;
- active workflows in incompatible conflict groups;
- expired Lease;
- operation stuck beyond its SLA;
- claim active with no corresponding workflow;
- Asset mutation without operation/history reference where the new protocol should apply;
- duplicate or missing operation-linked history.

The report must not automatically rewrite historical data. Any repair must be a separately approved operation.

## 17. Security, RBAC, and bypass prevention

Concurrency control does not replace authorization.

Each coordinator command must retain the existing RBAC and ownership checks, then perform claim/CAS coordination. Authorization must be checked before acquiring a claim when possible, but the claim owner and operation identity must also be validated at every state-changing step.

Required controls:

- authenticate Asset Template routes; verify mount-level middleware before implementation;
- enforce branch/department ownership for all operations;
- prevent a user from releasing another workflow's claim;
- require operation owner or authorized recovery role for recovery transitions;
- make `releaseOperationId` and `operationId` immutable references;
- do not accept client-provided `ownerToken`, `fencingGeneration`, or expected version without server validation;
- do not expose sensitive error details that permit unauthorized state probing;
- block direct production scripts except through approved maintenance mode.

## 18. Minimal viable architecture

The minimal architecture for MongoDB standalone is:

1. Explicit `__v` CAS helper based on `updateOne`.
2. Lazy bootstrap for Asset documents without `__v`.
3. AssetOperation with scoped idempotency key and fingerprint.
4. AssetWorkflowClaim with active partial unique index by `assetId + conflictGroup`.
5. Lease Lock only for multi-step/multi-Asset workflows.
6. Fencing generation on every lease takeover.
7. Canonical Location/Branch coordinator.
8. Per-Asset child operations for bulk.
9. Manual/reviewed recovery for ambiguous side effects.
10. Read-only reconciliation report.
11. Maintenance mode for scripts and destructive reset.

This requires no historical migration. The first mutation of an old Asset can lazily bootstrap version metadata.

## 19. Long-term architecture

Long-term improvements may include:

- domain-specific `assetMutationVersion` alongside `__v`;
- operation metadata on Asset, such as `lastMutationOperationId`;
- typed command handlers instead of controller-level model access;
- durable outbox/recovery worker;
- dedicated workflow claim service;
- stronger event/rental schedule reservations;
- reconciliation dashboard;
- replica set deployment and MongoDB transactions as an optional future enhancement.

Replica set transactions are not a requirement for this Revision 2 design. Even if introduced later, Workflow Claims, idempotency, and CAS remain valuable because transactions do not replace business conflict modeling.

## 20. Implementation phases

### Phase 0 — Decisions and topology verification

- Confirm MongoDB is truly standalone in all environments.
- Verify Mongoose schema version behavior and `optimisticConcurrency` settings.
- Verify route mount middleware for Asset Template.
- Approve conflict matrix and pending-request policies.
- Decide Event partial versus all-or-nothing.
- Decide hard-delete policy.

### Phase 1 — CAS foundation

- Implement one coordinator CAS primitive.
- Standardize result classification.
- Add legacy `__v` bootstrap.
- Add direct-writer inventory and static checks.

Acceptance:

- concurrent same-version writers yield exactly one `APPLIED`;
- stale writers yield `CONFLICT`;
- not-found and invalid-state are distinguishable;
- query updates do not silently bypass version checks.

### Phase 2 — Operation and idempotency

- Add operation state transitions with conditional filters.
- Add fingerprint and unique scoped key.
- Add response replay for completed operations.
- Add in-progress and recovery-required behavior.

Acceptance:

- duplicate same-key request never creates a second related record;
- same key with different request is rejected;
- timeout replay is safe;
- expected version is never silently refreshed.

### Phase 3 — Workflow Claims

Migrate in priority order:

1. Assignment;
2. Rental/Event;
3. Maintenance;
4. Transfer/Disposal/Delete;
5. Install/Dismantle;
6. Stock Opname completion.

Acceptance:

- all approved conflict pairs are rejected or queued;
- claim remains active after operation completion;
- release requires valid workflow transition;
- returned and soft-deleted Assignment records do not count active;
- recovery-required claims block conflicting work.

### Phase 4 — Leases and fencing

- Add leases only where multi-step serialization is needed.
- Add generation and conditional owner release.
- Test takeover while old process attempts a stale step.

Acceptance:

- old generation cannot complete a later coordinator step;
- expired Lease does not release Workflow Claim;
- wrong owner cannot release or renew.

### Phase 5 — Location/Branch and bulk

- Route all location writes through resolver/coordinator.
- Implement deterministic Warehouse return.
- Implement parent/child lock ordering.
- Add parent/child operations and per-Asset results.

Acceptance:

- every location mutation writes the complete snapshot;
- no cross-branch Warehouse fallback;
- transfer cannot leave branch/location mismatch;
- bulk retry resumes only unresolved children.

### Phase 6 — Scripts and destructive operations

- Require exclusive maintenance mode.
- Block normal API writers during destructive reset/seed.
- Convert mass updates to CAS-aware or controlled downtime procedure.

Acceptance:

- script cannot run concurrently with normal writers;
- crash produces a report rather than silent continuation;
- no historical record is rewritten automatically.

### Phase 7 — Reconciliation and operational readiness

- Publish read-only mismatch reports.
- Add metrics, alerts, and stuck-operation dashboards.
- Conduct chaos tests for process crash and timeout at every step.

## 21. Test acceptance criteria

### Document CAS

- Two concurrent updates with the same expected version: one applied, one conflict.
- `save()` behavior is verified rather than assumed.
- `findByIdAndUpdate`, `findOneAndUpdate`, and `updateOne` require explicit version predicates.
- `updateMany` is rejected for controlled workflow mutation.
- `bulkWrite` reports per-Asset outcomes.
- Legacy Asset without `__v` bootstraps exactly once.

### Workflow Claim

- Duplicate active claim in one conflict group returns conflict.
- Released claim does not block a new claim.
- Active claim remains after AssetOperation completion.
- Claim does not expire through time alone.
- `assigned` and `maintenance` Assignment claims are active.
- returned and `isDeleted:true` Assignment claims are inactive.
- recovery-required claim blocks conflicting mutation.

### Lease fencing

- Same owner can heartbeat.
- Wrong owner cannot heartbeat or release.
- Takeover increments generation.
- Old generation cannot pass a later coordinator step.
- Lease expiry never releases business claim.

### Idempotency

- Same key and same fingerprint replays.
- Same key and different fingerprint rejects.
- Duplicate request during active operation returns in-progress.
- Completed operation does not duplicate Assignment, Rental, Event, or history.
- Ambiguous timeout becomes recovery-required unless evidence is conclusive.

### Crash recovery

Inject process termination after every state transition and after every write. Verify:

- no blind duplicate side effect;
- operation can be resumed or is marked recovery-required;
- active claim remains blocking when required;
- historical Assignment and AssetHistory are not rewritten.

### Business conflicts

Test every approved pair in the conflict matrix, including:

- Assignment versus Rental/Event/Maintenance;
- Rental versus Event/Maintenance;
- Event versus Maintenance;
- Transfer versus all active workflows;
- Disposal/Delete versus all active workflows;
- Stock Opname completion after a newer workflow starts;
- Install/Dismantle versus Assignment, Rental, Event, Maintenance, and parent operations.

### Location/Branch

- Existing reference to Active, Inactive, and Maintenance Location follows policy.
- New placement requires Active Location.
- Return chooses deterministic same-branch Warehouse.
- No cross-branch fallback.
- Transfer changes branch and complete snapshot consistently.
- Parent existence, branch, self, cycle, type, status, and capacity checks work.

## 22. Open decisions requiring user approval

1. Is `__v` acceptable as the initial CAS version, with `assetMutationVersion` deferred?
2. Are pending Rental/Event/Transfer/Maintenance/Delete requests non-blocking until active, or do any reserve the Asset earlier?
3. Is an accepted Maintenance ticket already an active occupancy claim, or only `In Progress`?
4. Is pending Transfer allowed while the Asset is assigned/rented/event-booked?
5. Must Event booking be all-or-nothing, or is partial booking acceptable?
6. May Rental and Event reservations coexist when time ranges do not overlap?
7. May Stock Opname snapshot an Asset with an active workflow? Recommendation: yes, but completion must CAS and conflict on newer workflow.
8. Is hard delete still required, or should approval create a tombstone/soft-delete first?
9. Should a claim be created for delete request, or only delete approval processing?
10. Is a dedicated `asset_occupancy` group sufficient, or are approved parallel groups needed?
11. Should `lastMutationOperationId` be added for improved recovery evidence?
12. What is the exact idempotency scope: branch, tenant, user, or authenticated principal plus operation type?
13. What response should a second request receive while the first operation is still running?
14. Are partial results acceptable for bulk Assignment and Event operations?
15. Which role may resolve `recovery_required` operations?
16. Must all mass scripts run in a maintenance window, or will they be converted into coordinator commands?
17. Does route-level protection exist at the Asset Template mount? This is `UNKNOWN / NEEDS VERIFICATION` and is a production blocker until verified.
18. Is MongoDB standalone guaranteed in production, staging, and local deployment? This must be verified before selecting any future transaction option.

## 23. Assumptions and unknowns

- MongoDB deployment topology outside the stated target is `UNKNOWN / NEEDS VERIFICATION`.
- Exact Mongoose version and schema `optimisticConcurrency` configuration are `UNKNOWN / NEEDS VERIFICATION`.
- Whether `__v` is already present on every persisted Asset is unknown; lazy bootstrap is therefore required.
- Exact Asset Template route mount middleware is unknown; the route file itself did not show protection.
- Pending-workflow reservation policy is a business decision, not a source-code fact.
- Event scheduling overlap rules are not established by this architecture document.
- Whether hard delete can be replaced by tombstone is a product/data-retention decision.

## 24. Revision 2 changes from Revision 1

Revision 2 makes the following corrections and clarifications:

1. Workflow Claim and Lease Lock are separate mechanisms with different lifetimes and semantics.
2. Workflow Claims remain active after AssetOperation completion and are released only by business transition.
3. Lease expiry never releases a Workflow Claim.
4. Lease ownership now includes a fencing generation; ownerToken alone is insufficient.
5. Active claim uniqueness is expressed as a MongoDB 6.0 partial unique index design.
6. Released claim history is retained and excluded from active uniqueness through `isActive: true`.
7. Claim handoff is explicit and cannot be assumed atomic on standalone MongoDB.
8. AssetOperation transitions and forbidden transitions are specified.
9. Ambiguous side effects are explicitly `recovery_required`; blind retry is forbidden.
10. Idempotency scope and request fingerprinting are defined.
11. Writer coverage includes all audited controllers, imports, templates, scripts, reset paths, and authentication concerns.
12. Bulk operations use parent/child operations and per-Asset claim/CAS results.
13. Location and Branch consistency is integrated into Transfer, Install, Dismantle, Assignment Return, and Asset Update.
14. MongoDB standalone limitations are stated as constraints, not hidden behind transaction assumptions.

## 25. Final architecture position

The recommended implementation order is:

```text
explicit __v CAS
  + durable AssetOperation/idempotency
  + active Workflow Claims with partial unique index
  + Lease Lock only for multi-step/multi-Asset work
  + fencing generation
  + canonical Location/Branch coordinator
  + per-Asset bulk recovery
  + read-only reconciliation
  + maintenance mode for scripts/destructive paths
```

This design can be introduced without changing historical Assignment, AssetHistory, or audit data and without a mandatory data migration. It cannot guarantee protection while any direct writer continues to bypass the coordinator. Complete protection begins only after every existing Asset writer is classified and migrated or isolated behind maintenance mode.
