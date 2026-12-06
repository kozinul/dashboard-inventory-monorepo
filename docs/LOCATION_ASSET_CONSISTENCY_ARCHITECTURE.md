# Location–Asset Consistency Architecture

Status: READ-ONLY AUDIT + DESIGN ONLY — NOT IMPLEMENTED

Project: Inventory App
Workspace: /workspace
Database target: MongoDB 6.0 Standalone with Mongoose, Node.js, and TypeScript

This document is limited to consistency of Asset location data. It does not propose a locking architecture, fencing, an Asset mutation framework, event sourcing, CQRS, a database redesign, or a general Asset lifecycle refactor.

## 1. Executive Summary

`Asset.locationId` is the authoritative location reference. `Asset.location`, `Asset.locationDetail`, and `Asset.building` are derived snapshots and must always be calculated by the backend from the referenced Location and its parent hierarchy. `Asset.branchId` is a separate ownership/scope field and must not be inferred from a free-form snapshot or from an arbitrary Warehouse.

The repository already contains a read-only resolver in `apps/backend/src/utils/locationSync.ts` and targeted tests for invalid IDs, missing Locations, invalid status, invalid type, missing parents, cycles, maximum depth, hierarchy-derived building, and read-only behavior. Inventory create and update also contain a newer resolver-based path that strips client-provided snapshots and applies the appropriate resolver context.

The audit still finds important gaps:

- Assignment, Rental, Template, and Excel import paths still use the backward-compatible resolver adapter or write location fields directly without a complete placement contract.
- Assignment return changes status but does not deterministically move the Asset to a branch-correct Warehouse.
- Install writes `locationId` and `location` directly and does not derive `locationDetail` or `building`.
- Dismantle has several arbitrary Warehouse fallbacks and may leave stale snapshots.
- Transfer changes `branchId` and department but does not establish a destination Location or re-resolve snapshots.
- Template generation, clone, and import paths accept or copy snapshot fields instead of deriving them from `locationId`.
- Rental update changes the Asset location independently of the Rental write and uses the legacy context.
- Event, Maintenance, Disposal, and Stock Opname status workflows generally do not change Asset location; they should not be made to do so without a business rule.

The minimal safe design is therefore:

1. Keep `locationSync.ts` read-only and authoritative for snapshot calculation.
2. Use explicit `new-placement` or `existing-reference` context at every location-bearing writer.
3. Strip incoming snapshot fields before persistence.
4. Centralize the small operation of applying a resolved snapshot to an Asset, without creating a general mutation coordinator.
5. Make Warehouse selection explicit and deterministic for Assignment return and Dismantle; fail when no unique branch-correct Warehouse exists.
6. Require parent/child location rules to be explicit before allowing a parent change or install operation.
7. Repair only proven legacy snapshots by reference-based correction after preview and approval.

No implementation or database repair was performed for this audit.

## 2. Original Problem and Goal

The Asset document stores both a Location reference and denormalized text:

- `locationId`: ObjectId reference to `Location`.
- `location`: selected Location name.
- `locationDetail`: selected Location description.
- `building`: root Location name derived by walking `parentId`.
- `branchId`: Asset branch scope/ownership reference.

These values can diverge when one writer updates only some fields, trusts a frontend snapshot, copies an old Asset, selects a Warehouse through an unrestricted fallback, or changes branch without resolving the destination location.

The goal is not to redesign Asset mutation generally. The goal is to ensure that each location-bearing Asset write either:

- validates and resolves a Location, then writes the complete derived tuple; or
- does not change location fields at all.

A failed resolution must leave the Asset unchanged. Historical Assignment and other historical records remain immutable; their stored snapshots are not rewritten as part of this design.

## 3. Approved Business Rules

The following are approved rules supplied for this audit and are treated as constraints, not recommendations:

### 3.1 Source of truth

`Asset.locationId` is the only source of truth for the Asset's current location. The three text fields are snapshots. Frontend values for those snapshots are advisory at most and must be ignored by the backend.

### 3.2 Resolver

The resolver validates the selected Location, reads its hierarchy, derives the snapshot tuple, and performs no database writes.

- `existing-reference`: `Active`, `Inactive`, and `Maintenance` are allowed.
- `new-placement`: only `Active` is allowed.
- Existing Location references are not automatically moved when a Location enters Maintenance.
- Existing structured error codes should be retained unless a real defect is found.

### 3.3 Assignment

- `assigned` and `maintenance` are active Assignment statuses.
- An active Assignment blocks ordinary Asset location changes.
- `returned` is inactive.
- `isDeleted: true` is excluded from active Assignment checks.
- A valid return moves the Asset to the correct Warehouse for the Asset's Branch/Outlet.
- On Assignment Return, the Asset must be returned to the uniquely resolved Warehouse belonging to its assigned Department and Branch.
- Cross-branch or cross-department Warehouse selection is prohibited.
- If the correct Warehouse cannot be resolved uniquely, the Return operation must fail without changing the Asset's location.
- Warehouse selection must be deterministic, branch-correct, department-correct, and non-ambiguous.
- A missing or ambiguous Warehouse is a failure, not an invitation to select an arbitrary Warehouse.
- Historical Assignment snapshots are immutable.

### 3.4 Location status

Maintenance and Inactive Locations may remain referenced by existing Assets but cannot be selected for new placement.

### 3.5 Default Warehouse for Asset creation

The Default Warehouse rules for creating a new Asset are approved business rules:

1. The system administrator has previously configured a Warehouse for the user's Department.
2. When the user creates a new Asset, the system automatically selects the Warehouse configured for that user's Department.
3. The user may choose a different destination Warehouse only if that alternative Warehouse remains within the permitted Branch and Department scope.
4. The backend must validate the user's access and the Warehouse's Branch/Department relationship; it must not trust the frontend selection.
5. If the user's Department does not have a valid Warehouse, Asset creation must be rejected with a clear error message.
6. `Asset.locationId` remains the location source of truth, and all location snapshots are calculated by the backend from the resolved Location hierarchy.

A default Warehouse is a deterministic create-time placement rule, not a reason to bypass the Location resolver. The selected or automatically configured Warehouse must be resolved with `new-placement` and its complete snapshot tuple must be written from the resolver result.

A Location with no `branchId` is not automatically valid for every Asset. Unknown Branch data is not permission for cross-Branch placement. No Branch/Outlet relationship may be invented where the source code does not prove it.

## 4. Current Implementation Status

### 4.1 Verified model facts

`apps/backend/src/models/asset.model.ts:35-69` defines optional `branchId`, `locationId`, `parentAssetId`, `location`, `locationDetail`, and `building`. There is no schema-level invariant that keeps the snapshot fields synchronized with `locationId`.

`apps/backend/src/models/location.model.ts` defines `name`, `description`, `type`, `status`, `parentId`, optional `branchId`, optional `departmentId`, `isWarehouse`, and capacity-related fields. The Location model does not establish a universal branch fallback rule.

`apps/backend/src/models/assignment.model.ts:24-63` stores its own location snapshot and `branchId`. Its status enum is `assigned`, `returned`, or `maintenance`.

`apps/backend/src/utils/assignmentStatus.ts` defines active statuses as `assigned` and `maintenance`, and excludes deleted assignments through `isDeleted: { $ne: true }`.

### 4.2 Resolver status

`apps/backend/src/utils/locationSync.ts:65-180` implements `resolveLocationSnapshot()` with:

- ObjectId validation.
- Location existence validation.
- Context-sensitive status validation.
- Optional Room type validation.
- Parent traversal.
- Missing-parent detection.
- Cycle detection.
- Maximum depth protection, default 32.
- Derived `location`, `locationDetail`, and root `building`.
- No writes to Location or Asset.

`resolveLocationFields()` at `locationSync.ts:188-207` is a compatibility adapter. It always uses `existing-reference`, optionally requires type Room, and converts structured resolution errors to `null`. This is safe only for legacy callers that intentionally use existing-reference semantics; it is not a sufficient API for new placement.

`apps/backend/src/utils/locationSync.test.ts` covers the resolver behavior described above, including proof that resolution is read-only.

### 4.3 Inventory status

`inventory.controller.ts:244-288` strips `location`, `locationDetail`, and `building` from create input, requires `locationId`, resolves with `new-placement`, checks the selected Location against the effective branch, and writes the complete derived tuple.

`inventory.controller.ts:357-405` strips client snapshots during update, rejects clearing `locationId`, blocks a changed location when an active Assignment exists, chooses `new-placement` for a changed reference and `existing-reference` when unchanged, and applies the resolved tuple.

The existing inventory tests in `inventory.controller.test.ts` cover important create/update behavior using mocked Location, Assignment, and Asset operations. They are tests of the current implementation and are not evidence that every other writer is protected.

### 4.4 Frontend status

`AddInventoryModal.tsx` sends `locationId` and also has a `locationDetail` form field, but the backend create path is the authority and strips snapshot input.

`EditInventoryModal.tsx` loads and submits `locationId`, `locationDetail`, and the other form values. The backend update path must continue to ignore submitted snapshots and recalculate them.

The frontend filters new-location choices to `Active` Locations in the inspected Add/Edit modal code. This is a usability filter, not a security or consistency control; the backend must continue to validate the context.

## 5. Location Source of Truth Contract

The canonical current-location tuple is:

```text
Asset.locationId  ->  Location and parent hierarchy
                         |-- location       = selected Location.name
                         |-- locationDetail = selected Location.description or ''
                         |-- building       = root ancestor.name
Asset.branchId    ->  branch scope validated independently
```

The backend contract is:

1. Accept a location identifier only as the input needed to select a Location.
2. Ignore `location`, `locationDetail`, and `building` from request bodies and imported rows.
3. Resolve the Location before changing the Asset.
4. Apply all four location fields from the one resolver result.
5. Do not write a partial tuple.
6. If resolution or branch validation fails, do not persist the Asset change.
7. When no location change is intended, preserve `locationId`; if a consistency repair is explicitly part of the operation, recompute all snapshots from the existing reference.
8. Do not infer `branchId` from a snapshot string, a Location without branch, or an arbitrary Warehouse.

A small `applyResolvedLocation(asset, resolved)` helper is recommended only as a pure assignment helper. It must not load unrelated documents, select Warehouses, write history, or coordinate workflows. The resolver remains responsible for reading and calculating; the caller remains responsible for business authorization and persistence.

## 6. Location Hierarchy Resolution

The current resolver starts at the selected Location and walks `parentId` until there is no parent. The selected Location's own values produce:

- `location = selected.name`.
- `locationDetail = selected.description || ''`.

The final root reached by the walk produces:

- `building = root.name`.

The hierarchy list preserves the selected Location followed by its ancestors. The resolver does not assume a fixed number of levels or a fixed hierarchy such as Building → Floor → Room.

The following conditions are explicit failures:

| Condition | Current structured code | Required behavior |
|---|---|---|
| Invalid ObjectId | `INVALID_LOCATION_ID` | Reject before database lookup. |
| Missing selected Location | `LOCATION_NOT_FOUND` | Reject; do not write Asset. |
| New placement to Inactive/Maintenance | `LOCATION_STATUS_INVALID` | Reject. |
| Existing reference to Active/Inactive/Maintenance | Allowed | Preserve reference and recalculate snapshots when requested. |
| Required Room but selected type differs | `LOCATION_TYPE_INVALID` | Reject. |
| Missing parent | `LOCATION_PARENT_NOT_FOUND` | Reject; never invent a building. |
| Parent cycle | `LOCATION_HIERARCHY_CYCLE` | Reject; never return partial hierarchy. |
| Exceeds configured depth | `LOCATION_HIERARCHY_TOO_DEEP` | Reject and investigate data/configuration. |
| Branch mismatch | No current resolver code | Caller must reject with a clear branch error. |
| Warehouse absent or ambiguous | No current resolver code | Caller must reject with a clear Warehouse error. |

The resolver does not currently validate a Location's branch. That is appropriate for keeping the resolver's responsibility narrow, but every writer that knows the Asset branch must perform the separate branch compatibility check before persistence.

## 7. Asset Create/Update Contract

### 7.1 Create

For a new Asset:

1. Resolve the user's configured Department Warehouse as the default destination.
2. If the user selects an alternative Warehouse, validate the user's access and the alternative's permitted Branch and Department relationship on the backend.
3. If no valid Warehouse exists for the user's Department, reject Create with a clear error and do not create the Asset.
4. Resolve the selected or default Warehouse with `new-placement`.
5. Ignore all request snapshot fields.
6. Validate the selected Location against the effective Asset branch and Department scope.
7. Set `locationId`, `location`, `locationDetail`, and `building` from the resolver result.
8. Persist only after all validations pass.

The current Inventory create path largely satisfies the resolver/snapshot portion of this contract, but automatic Department Warehouse resolution and alternative-Warehouse authorization remain implementation requirements. Template and import create paths do not yet satisfy the contract consistently.

### 7.2 Update

For an Asset update:

- If `locationId` changes, use `new-placement`.
- If `locationId` remains the same, use `existing-reference` when recalculating snapshots.
- If the request tries to clear `locationId`, reject unless an explicitly approved workflow handles unplacement.
- If the resolver fails, do not update the Asset.
- If snapshots in the request disagree with the resolver, ignore the request values and write the resolver values.
- A non-location update must preserve `locationId` and all existing location semantics.
- A changed location is blocked by active Assignment unless the operation is the approved Assignment/Transfer/other workflow.

The current Inventory update path follows these rules more closely than the other writers, but its branch check remains an application-level check and does not prove that all other writers use the same contract.

### 7.3 Delete

Deleting an Asset does not require changing a Location. Delete operations must not use a stale snapshot to identify the Asset's Location and must not rewrite historical Assignment or Location data. Before a delete policy is changed, callers must preserve the existing authorization and pending-delete behavior. Location consistency scope requires only that delete paths do not create new or partial Location references.

## 8. Location Mutation Matrix

| Writer / function | Endpoint or workflow | Location read/write evidence | Current status | Risk | Minimal recommendation |
|---|---|---|---|---|---|
| `inventory.controller.ts:createAsset` | Inventory create | Reads `locationId`; writes all derived fields after `resolveLocationSnapshot(new-placement)` | Mostly consistent | Branch relation and Location race are outside the resolver; no source-level invariant | Keep resolver-owned tuple; retain explicit branch validation; add tests for missing/branchless Location. |
| `inventory.controller.ts:updateAsset` | Inventory update | Removes client snapshots; resolves changed/unchanged Location with context | Mostly consistent | Other writers can later overwrite the tuple; branch semantics differ by caller | Preserve this contract and reuse its small application helper. |
| `inventory.controller.ts:installAsset` | Install | Directly writes `locationId` and `location`; parent Asset or Location may be selected | Not consistent | `locationDetail` and `building` can be stale; parent location is not checked | Resolve selected Location with the correct context; if installing into a parent Asset, define whether child inherits parent Location. |
| `inventory.controller.ts:dismantleAsset` | Dismantle | Selects Warehouse through department/branch, then any Warehouse/name fallback; writes only `locationId` and `location` | Not consistent | Cross-branch or arbitrary Warehouse; stale snapshots; no deterministic result | Replace fallbacks with a unique branch-correct Warehouse selection; resolve full snapshot; fail on none or ambiguity. |
| `inventory.controller.ts:requestDeleteAsset` | Delete request | Asset status/request fields; no intended location change | Location-neutral | Must not clear or rewrite location as a side effect | Preserve location untouched. |
| `inventory.controller.ts:approveDeleteAsset` | Delete approval | Deletes Asset | Location-neutral | Historical references and reports must remain as existing policy dictates | Do not add snapshot mutation; keep existing delete policy. |
| `assignment.controller.ts:createAssignment` | Assignment create | `resolveLocationFields(locationId, true)` then writes Assignment and Asset location fields | Partially consistent | Adapter uses `existing-reference`, not `new-placement`; Assignment and Asset writes are separate; no branch comparison | Use explicit context for the chosen assignment Room; validate branch; write complete Asset tuple. |
| `assignment.controller.ts:updateAssignment` | Assignment update | Adapter resolves and updates Assignment and Asset location | Partially consistent | Same adapter and separate writes; active status/authorization needs workflow validation | Use one resolved tuple and reject unauthorized moves. |
| `assignment.controller.ts:bulkUpdateRecipient` | Bulk Assignment location update | Resolves one location through adapter and applies it to multiple Assets | Partially consistent | No per-Asset branch validation; partial failure can leave records split | Validate each Asset branch and resolve once; report per-record failures; do not claim all-or-nothing. |
| `assignment.controller.ts:returnAsset` | Assignment return | Changes Assignment status and Asset status only | Not consistent with approved return rule | Asset remains in assigned Room instead of deterministic Warehouse | Select exactly one branch-correct Warehouse, resolve it, then update Asset location tuple; fail if absent/ambiguous. |
| `assignment.controller.ts:deleteAssignment` and bulk delete | Assignment delete/soft return | Changes Asset status only | Not consistent with return semantics | Soft deletion can end an active assignment without moving Asset to Warehouse | Treat active delete as a return workflow and apply the same Warehouse rule, or explicitly reject it. |
| `rental.controller.ts:createRental` | Rental create | Optional `locationId` uses `resolveLocationFields`; copies result to Asset | Partially consistent | Existing-reference semantics for a new placement; optional location can change Asset location without a documented rule | Rental should not move Asset unless business rule says so; if it does, use explicit placement context and branch validation. |
| `rental.controller.ts:updateRental` | Rental update | Resolves optional new location and directly updates Asset | Not consistent | Rental update may move Asset independent of physical movement workflow | Separate rental metadata from physical Asset relocation; require approved location workflow if movement is intended. |
| `rental.controller.ts:deleteRental` | Rental delete | Resets Asset status only | Location-neutral | Does not restore a physical location, which may be correct, but must be explicit | Do not alter location on delete unless approved return destination exists. |
| `transfer.controller.ts:approveTransfer` | Cross-department/branch transfer | Changes Asset `departmentId`, `branchId`, and department string; no Location resolution | Incomplete | Asset may retain a Location belonging to the old branch | Define a destination Location or approved destination Warehouse before changing branch; otherwise reject completion. |
| `maintenance.controller.ts` lifecycle | Maintenance routes | `locationTarget` belongs to Maintenance record; Asset writes shown are status-only | Location-neutral in inspected writes | A target location may be mistaken for current Asset location | Do not copy `locationTarget` to Asset unless maintenance physically relocates it and a placement rule is approved. |
| `event.controller.ts` lifecycle | Event booking/release/rebook/delete | Asset writes shown are status-only (`event`/`active`) | Location-neutral in inspected writes | Booking status is not physical location | Preserve Asset location; event venue is not an Asset location unless explicitly modeled as such. |
| `disposal.controller.ts` approval | Disposal | Asset writes shown are status-only (`disposed`) | Location-neutral | Disposal may leave historical location, which is acceptable unless a new policy says otherwise | Do not invent a disposal Location mutation. |
| `stockOpname.controller.ts:completeStockOpname` | Stock Opname | Asset status/activity only when missing | Location-neutral | A missing finding must not silently move the Asset or rewrite snapshot | Preserve location reference and record the audit/history already defined. |
| `assetTemplate.controller.ts:generateAssets` | Template generate | Accepts `locationId`, `location`, `branchId`; calls `Asset.create` directly | Not consistent | Client/template snapshot can disagree with Location; no status/context validation | Require locationId, resolve `new-placement`, ignore snapshot input, validate branch, then create. |
| `assetTemplate.controller.ts:cloneAsset` | Clone | Copies `locationId` and `location`, omits other snapshot fields | Not consistent | Copies stale/incomplete snapshot; clone placement rule is undefined | Resolve source location as existing reference or require explicit new placement; write all snapshots. |
| `assetTemplate.controller.ts:bulkCloneAssets` | Bulk clone | `insertMany` copies `locationId` and `location` only | Not consistent | Same stale snapshot and partial-batch concerns | Resolve once from the defined source/target rule; validate every created Asset's branch; produce row-level errors. |
| `importExport.controller.ts` asset import | Excel import | Resolves Location name to ID, then writes imported `location` directly | Not consistent | Imported text is treated as snapshot authority; missing Location can create unplaced/incomplete data | Require resolvable Location, use `new-placement`, ignore imported snapshot text, reject row on failure. |
| `importExport.controller.ts` bulk asset import | Bulk import | Same pattern as Excel import | Not consistent | Same as above, with partial success | Apply the same row-level resolver contract and explicit failure report. |
| `database.controller.ts` restore/reset | Privileged database operations | Can delete/insert raw Asset documents | Outside normal Location writer contract | Restored legacy data may violate current snapshots | Preserve existing privileged controls; document restore validation as a preflight requirement, not an automatic repair. |

The table distinguishes current physical location mutation from status-only workflows. A status mutation is not a reason to recalculate or relocate an Asset.

## 9. Assignment and Warehouse Rules

### 9.1 Assignment placement

Assignment create currently requires a Room-like location through `resolveLocationFields(locationId, true)`. The intended contract should be explicit:

- The selected Assignment Location is a new placement for the Asset and must be Active.
- The selected Location must be compatible with the Asset branch.
- Assignment snapshot fields are derived from the same resolver result as the Asset snapshot.
- The historical Assignment snapshot must remain unchanged after later Location hierarchy edits.
- An active Assignment prevents ordinary Asset Update relocation.

If the business intentionally permits assignment to an existing Inactive or Maintenance Room, that is a user-approval question; it is not implied by the current compatibility adapter.

### 9.2 Assignment return

On Assignment Return, the Asset must be returned to the uniquely resolved Warehouse belonging to its assigned Department and Branch. Cross-branch or cross-department Warehouse selection is prohibited. If the correct Warehouse cannot be resolved uniquely, the Return operation must fail without changing the Asset's location.

Return must not only set `Asset.status = active`. It must determine the destination Warehouse from the Asset's assigned Department and Branch. The minimal deterministic algorithm is:

1. Read the Asset's effective `branchId` and assigned Department.
2. Find Warehouse Locations with `isWarehouse: true`, the same non-null branch, and the assigned Department.
3. Do not select a Warehouse from another Branch or Department, even as a fallback.
4. Require exactly one candidate after these filters.
5. If zero candidates exist, fail with a clear configuration error without changing the Asset's location.
6. If more than one candidate exists and no ordering rule has been approved, fail as ambiguous without changing the Asset's location.
7. Resolve the chosen Warehouse with `new-placement` because the Asset is being placed there.
8. Apply the complete location tuple and set the status according to the existing return policy.

Do not use `findOne({ isWarehouse: true })`, a name regex, Head Office, the first branch, or any arbitrary fallback. The existing Dismantle implementation contains precisely these unsafe fallback patterns and should not be copied into return.

Assignment return and Asset update are currently separate writes. This design does not introduce a transaction or locking framework. The implementation must therefore order validation and resolver reads before either write, report failures clearly, and add recovery/reconciliation tests for partial failures. Historical Assignment data remains unchanged.

## 10. Transfer and Branch Rules

The inspected Transfer approval path updates `Asset.departmentId`, `Asset.branchId`, and the department display string, but it does not update `Asset.locationId` or snapshots. That is safe only for an intra-branch department transfer where the existing Location remains valid. It is not sufficient for a cross-branch transfer.

Required minimum rule:

- Intra-branch transfer: preserve the current `locationId` and snapshots, but verify the Location remains compatible with the Asset branch.
- Cross-branch transfer: require an explicit destination Location or an approved destination Warehouse. Resolve it as `new-placement`, validate its branch, and apply the complete tuple before or as part of transfer completion. If no destination is supplied, completion must fail rather than leave a new branch with an old-branch Location.
- A branchless Asset or branchless Location is not permission to continue. It requires an explicit legacy-data policy.
- The transfer request's branch fields are not themselves proof that a particular Location belongs to that branch.

The source code includes fallback behavior for an Asset with no branch, including selecting a Head Office or any branch. That is not an acceptable Location consistency rule and should be removed or rejected as a separate business decision; no automatic fallback is proposed here.

## 11. Maintenance, Rental, and Event Rules

### 11.1 Maintenance

The Maintenance controller uses `locationTarget` on the maintenance record and the inspected Asset updates change status. A maintenance ticket status is not a physical Location change. Do not copy `locationTarget` into `Asset.locationId` merely because the field exists. If a future workflow physically moves an Asset to a maintenance facility, it must supply an explicit destination Location, use `new-placement`, validate branch compatibility, and record that movement as a separate approved rule.

Location Maintenance status has a different meaning: an existing Asset reference may remain valid, but the Location must not be offered for new placement.

### 11.2 Rental

Rental creation and update currently accept an optional location and synchronize it to the Asset. This conflates rental metadata with physical Asset placement. The minimal recommendation is:

- If rental Location is merely the customer's/event location, store it on the Rental and do not change the Asset current Location.
- If the product requirement is that rental physically moves the Asset, make that a dedicated approved placement rule, use `new-placement`, and validate branch/return behavior.
- Rental deletion should reset status according to current policy but must not guess a return Location.

### 11.3 Event

Event booking/release/rebook/delete paths inspected update Asset status, not Location. Keep them location-neutral. An event venue must not overwrite the Asset's physical Location without an explicit business decision and destination resolution.

## 12. Install/Dismantle and Parent–Child Rules

### 12.1 Current behavior

`inventory.controller.ts:693-766` supports installing an Asset into either a parent Asset or a Location. For a Location it writes `locationId` and `location` directly. For a parent Asset it sets `parentAssetId` but does not establish a complete location tuple from the parent.

`inventory.controller.ts:769-849` clears `parentAssetId`, sets status to storage, and attempts to find a Warehouse. It has fallback queries for any Warehouse and a type/name regex, then writes only `locationId` and `location`. This can cross branches and can leave `locationDetail` and `building` stale.

### 12.2 Minimal rules

- A child Asset installed into a Location must resolve that Location and receive the complete snapshot tuple.
- A child installed into a parent Asset must not silently retain a different physical Location. The implementation must either:
  1. require the parent to have a valid `locationId` and copy a resolver result for that Location to the child; or
  2. reject the install until a business rule explicitly defines independent child location.
- A parent and child may not have different `locationId` values while the child is physically installed in the parent unless this exception is explicitly approved.
- A parent change must validate the target parent exists, is not the same Asset, does not create an Asset hierarchy cycle, and has a valid current Location if inheritance is required.
- Parent movement must define whether children move with it. No automatic cascade is proposed without that decision.
- Dismantle must choose a unique Warehouse using the Asset's branch. If no unique Warehouse exists, fail without clearing the parent or changing the Asset location.
- Dismantle must resolve the selected Warehouse and write all snapshots.

These rules do not introduce a parent-child coordinator. They constrain the existing install/dismantle operations so they cannot create an unresolvable location tuple.

### 12.3 Open parent-child questions

- Does an installed child always inherit the parent's Location?
- Can a parent move while children remain installed?
- Is a child allowed to be installed in a parent whose branch differs from the child?
- Does dismantle always mean return to Warehouse, or can it mean an explicitly selected Active Location?

Until answered, the safest behavior is reject ambiguous parent/location operations rather than inventing a cascade.

## 13. Import and Template Rules

### 13.1 Template generation

Template generation currently accepts `locationId`, `location`, and `branchId` and calls `Asset.create` directly. The recommended minimal change is to resolve the supplied `locationId` once per request using `new-placement`, validate it against the effective branch, and use the resulting tuple for each created Asset. Request `location` is ignored.

If a template is intended to create Assets without a physical placement, that requires an explicit product rule; this document does not create one.

### 13.2 Clone

A clone must not copy only `locationId` and one snapshot field. The clone policy must be selected:

- Same physical placement: resolve the source `locationId` with `existing-reference`, then write all snapshots.
- New physical placement: require a target `locationId`, resolve with `new-placement`, and validate branch.

The current clone path defaults the new Asset to active and copies the source location without a complete snapshot. This is a consistency gap.

### 13.3 Excel and bulk import

The import controllers resolve a Location name to an ID but also write the spreadsheet's Location text directly. They do not currently show the same full snapshot resolver contract as Inventory create. The minimal safe import rule is:

1. Resolve the row's Location name to exactly one Location.
2. Reject the row if no Location is found or if the name is ambiguous.
3. Resolve that Location with `new-placement`.
4. Validate its branch against the imported/effective Asset branch.
5. Ignore imported `location`, `locationDetail`, and `building` values.
6. Create the Asset with the resolver tuple.
7. Return row-level failure details without pretending the whole batch was atomic.

Do not silently create an Asset with an undefined `locationId` when the Location cannot be resolved.

## 14. Existing Data Anomalies

The baseline from the previous read-only audit is:

- 71 Assets examined.
- 3 Assets with a mismatch between stored `location` and the Location referenced by `locationId`.
- 5 NVR Assets with a mismatch between stored `building` and the Location hierarchy.
- 8 unique Assets across the two anomaly groups.
- Examples included:
  - Lenovo IdeaCentre 5, serial `YLT0LBGB`.
  - Lenovo IdeaCentre 5, serial `GM0169YR`.
  - Aspire M3920, serial `PTSFD0201210405C163000`.
  - Five Hikvision NVR Assets with incorrect `building` snapshots.

These are a baseline from an earlier audit, not a new database query in this task. They have not been repaired here and must be reverified before any repair plan is executed. No container was started and no mutation API or database repair was run.

### Reference-based correction plan

1. Read each Asset's current `locationId`.
2. Resolve that reference with `existing-reference`, including hierarchy validation.
3. Compare only the stored snapshots with the resolver result.
4. Produce a preview containing Asset ID/serial, old values, resolved values, and resolver errors.
5. Obtain explicit approval for the preview.
6. Update only proven-wrong snapshot fields, leaving `locationId` unchanged.
7. Do not move Assets, change `branchId`, or alter historical Assignment/AssetHistory records.
8. Re-run a read-only comparison and retain a report of unresolved references.

If the referenced Location is missing, cyclic, or otherwise invalid, do not guess a new Location. Escalate the row for business review.

## 15. Recommended Minimal Architecture

The design has four small layers, not a general mutation framework.

### Layer A: Resolver

Retain `resolveLocationSnapshot()` as the only hierarchy reader and snapshot calculator. Keep it read-only and preserve structured errors.

### Layer B: Context-specific validation

Callers select `new-placement` or `existing-reference` based on the business operation. The resolver should not infer this from status or endpoint name.

### Layer C: Snapshot application helper

Add, if implementation is approved, a narrowly scoped helper that assigns all four fields from `ResolvedLocation` to an Asset-like document. It must not perform I/O or select a Warehouse.

### Layer D: Writer-specific rules

Each writer performs only its own necessary checks:

- Inventory: branch and active-assignment rules.
- Assignment: Room/placement rule and deterministic return Warehouse.
- Transfer: destination Location for cross-branch movement.
- Install/dismantle: parent/child and Warehouse rules.
- Import/template: resolver-based creation.
- Status-only workflows: no location mutation.

This design deliberately does not add transactions, distributed locks, fencing, operation records, or a general AssetMutationCoordinator. Separate Asset and related-document writes can still partially fail. That is a reliability concern, but it is not required to define the Location source of truth. The minimal protection is validate first, apply the complete tuple in one Asset write, return an error on failure, and provide an explicit read-only reconciliation report for incomplete operations.

### Mermaid flow

```mermaid
flowchart TD
    A[Request contains locationId] --> B{Location change?}
    B -->|Yes| C[Resolve with new-placement]
    B -->|No, recompute current snapshot| D[Resolve with existing-reference]
    C --> E{Hierarchy and status valid?}
    D --> E
    E -->|No| F[Reject; no Asset write]
    E -->|Yes| G{Branch compatible?}
    G -->|No or unknown policy| F
    G -->|Yes| H[Apply locationId + location + locationDetail + building]
    H --> I[Persist Asset]
```

## 16. Acceptance Test Matrix

These are designed tests, not tests claimed to have been executed in this audit.

| # | Initial state | Action | Expected result and location assertions |
|---:|---|---|---|
| 1 | Active Location with valid hierarchy and same branch | Create Asset | Success; `locationId` is selected ID; all three snapshots equal resolver output; `branchId` is effective branch. |
| 2 | Maintenance Location | Create Asset there | Rejected with `LOCATION_STATUS_INVALID`; no Asset write. |
| 3 | Inactive Location | Create Asset there | Rejected with `LOCATION_STATUS_INVALID`; no Asset write. |
| 4 | Invalid Location ID | Create Asset | Rejected with `INVALID_LOCATION_ID`; no Asset write. |
| 5 | Asset at Location A, no active Assignment | Update to Location B | Success only if B is Active and branch-compatible; all snapshots equal B resolver output. |
| 6 | Asset at Location A | Update name/value only | `locationId`, `location`, `locationDetail`, `building`, and `branchId` remain unchanged. |
| 7 | Asset at Location A | Submit false frontend snapshots with valid A | False snapshots ignored; backend stores resolver output for A. |
| 8 | Asset with existing Location | Submit empty `locationId` | Rejected; existing location tuple unchanged. |
| 9 | Asset branch X and Location branch Y | Create or move | Rejected with branch mismatch; no Asset write. |
| 10 | Active Assignment status `assigned` | Ordinary Asset location update | Rejected; Asset location tuple unchanged. |
| 11 | Active Assignment status `maintenance` | Ordinary Asset location update | Rejected; Asset location tuple unchanged. |
| 12 | Assignment status `returned` | Ordinary Asset location update | Allowed subject to normal resolver/branch rules. |
| 13 | Assignment status active but `isDeleted: true` | Ordinary Asset location update | Assignment is not counted active; update follows normal rules. |
| 14 | Asset branch X and exactly one branch-X Warehouse | Return Assignment | Success; Asset points to that Warehouse and all snapshots equal resolver output; no historical Assignment rewrite. |
| 15 | Asset branch X and zero branch-X Warehouses | Return Assignment | Rejected with explicit Warehouse-not-found error; no partial location change. |
| 16 | Asset branch X and multiple candidates without approved ordering | Return Assignment | Rejected as ambiguous; no arbitrary Warehouse selection. |
| 17 | Asset branch X, Transfer target branch Y, no destination Location | Approve cross-branch Transfer | Rejected or held pending destination rule; never leave branch Y with old branch Location silently. |
| 18 | Maintenance ticket changes status only | Complete/cancel maintenance | Asset location tuple unchanged. |
| 19 | Rental request includes customer/event location | Create/update rental | Unless physical movement rule is approved, Rental location does not overwrite Asset location. |
| 20 | Event booking/release | Book/release/rebook event | Asset status may change per existing workflow; location tuple unchanged. |
| 21 | Asset installed into Active Location | Install | Location resolved and all four fields updated; parent rule satisfied. |
| 22 | Asset dismantled with one branch-correct Warehouse | Dismantle | Parent cleared only after Warehouse resolution; all snapshots updated from Warehouse. |
| 23 | Parent and child at different Locations | Install or parent change | Rejected unless approved inheritance rule resolves a single consistent physical Location. |
| 24 | Import row with valid Location name and false snapshot text | Import | Location name resolves; false snapshot ignored; all tuple fields come from resolver. |
| 25 | Template with valid Active Location | Generate | Every created Asset receives the same resolver-derived tuple; no request snapshot is trusted. |
| 26 | Clone with source Location | Clone | Either source Location is re-resolved as existing reference or an explicit target is resolved as new placement; no partial copied snapshot. |
| 27 | Stored snapshot differs from resolver | Read-only consistency check | Difference appears in preview; `locationId` is unchanged; no automatic repair. |
| 28 | Location parent cycle | Any resolver-backed writer | Rejected with `LOCATION_HIERARCHY_CYCLE`; no Asset write. |
| 29 | Missing parent | Any resolver-backed writer | Rejected with `LOCATION_PARENT_NOT_FOUND`; no invented building. |
| 30 | Asset with valid Location | Non-location update | `locationId`, all snapshots, and relevant `branchId` are preserved. |

Additional acceptance tests should cover branchless Locations, branchless legacy Assets, duplicate Location names during import, invalid Room type for Assignment, parent Asset cycles, parent Asset from another branch, and partial failure between Assignment/Rental records and Asset writes.

## 17. Implementation Roadmap

### Phase 1 — Audit completion

Status: substantially completed for the inspected source paths; final implementation audit remains required.

- Maintain the writer inventory in this document.
- Inspect every route mount and confirm endpoint-to-controller mapping before implementation.
- Confirm any scripts, seeders, restore paths, and operational jobs that can write Asset documents.
- Separate status-only writers from physical-location writers.

### Phase 2 — Core Location consistency

Status: partially implemented in the repository.

- Retain and use the resolver and structured errors.
- Add a narrow snapshot application helper if duplication remains.
- Complete Inventory create/update regression tests.
- Ensure location clearing is rejected unless an approved unplacement workflow exists.
- Ensure branch validation is explicit and consistent.

### Phase 3 — Workflow integration

Status: not complete.

- Assignment create/update: explicit context and branch validation.
- Assignment return/delete: deterministic Warehouse resolution.
- Transfer: destination Location rule for cross-branch completion.
- Install/dismantle: full tuple and safe Warehouse selection.
- Keep Maintenance, Rental, Event, Disposal, and Stock Opname location-neutral unless a separate physical-movement rule is approved.

### Phase 4 — Import and templates

Status: not complete.

- Template generation and clone resolution.
- Bulk clone row/result behavior.
- Excel and bulk import resolution, branch validation, and false-snapshot rejection.

### Phase 5 — Verification

Status: not complete.

- Run the acceptance matrix after implementation approval.
- Repeat the full writer search.
- Verify branch and Warehouse behavior with fixtures for zero, one, and multiple candidates.
- Run read-only anomaly comparison.

### Phase 6 — Legacy data repair planning

Status: planning only.

- Generate reference-based preview.
- Obtain explicit approval.
- Execute a controlled repair only through an approved operational path.
- Verify snapshots after repair without modifying historical records.

No phase authorizes implementation in this document.

## 18. Legacy Data Repair Plan

The repair plan is intentionally reference-based:

- `locationId` remains unchanged.
- The resolver is the authority for expected snapshots.
- Only proven-wrong `location`, `locationDetail`, or `building` values are candidates for correction.
- No Asset is moved merely because a snapshot is wrong.
- No `branchId` is changed automatically.
- No historical Assignment, AssetHistory, audit, or other historical snapshot is rewritten.
- Missing/cyclic/ambiguous references are escalated rather than guessed.

The previous baseline of eight unique anomalies should be used as the initial preview set, but it must be reverified before repair. This task did not access the database to rerun the audit and did not perform any correction.

## 19. Risks and Open Questions

### 19.1 Risks that affect Location consistency

- Separate writes to Assignment/Rental/Transfer and Asset can leave the related record and Asset out of sync after a process failure. This is a real consistency risk, but the minimal response is validation ordering, complete Asset tuple writes, clear failure reporting, and reconciliation—not a new locking architecture.
- A Location can change status or hierarchy after an Asset snapshot is written. Existing snapshots are historical denormalization; current reads requiring authoritative data should resolve `locationId` again. A read-only reconciliation report is needed for drift.
- Two requests can independently pass read checks and write different locations. CAS or transactions may reduce lost updates, but those are outside this focused design. The immediate Location requirement is to ensure every winning write writes a complete tuple, not a partial tuple.
- A branchless legacy Asset or Location cannot be safely routed by fallback. Such records need explicit review.
- Duplicate Warehouse candidates make `findOne` nondeterministic as a business decision even if MongoDB returns one document.

### 19.2 Open business questions

1. For Assignment create/update, must the selected Room always be Active, or are Maintenance/Inactive Rooms ever valid for an active Assignment?
2. Does an installed child always inherit its parent Asset's `locationId`?
3. Can a parent move while children remain installed?
4. Does a cross-branch Transfer require a destination Warehouse, a user-selected Location, or another approved destination rule?
5. Is `branchId: null` on a Location a global Location, a legacy defect, or an explicitly allowed scope?
6. If multiple branch-correct Warehouses exist, what deterministic business ordering is approved, if any?
7. Should Rental Location represent customer/event location independently from physical Asset location?
8. Should a returned or dismantled Asset be placed in a Warehouse, or may an operator select any Active Location?
9. Are unplaced Assets allowed at creation/import, or must every Asset have a valid `locationId`?
10. Which privileged restore/import scripts are operationally permitted to write raw Asset documents?

## 20. Decision Register

### Approved

- `Asset.locationId` is the sole current-location source of truth.
- `location`, `locationDetail`, and `building` are backend-derived snapshots.
- Frontend snapshots are not authoritative.
- Resolver is read-only and calculates the selected Location plus hierarchy.
- `existing-reference` permits Active, Inactive, and Maintenance.
- `new-placement` permits Active only.
- Active Assignment statuses are `assigned` and `maintenance`.
- Returned Assignments are inactive; deleted Assignments are excluded from the active check.
- Active Assignment blocks ordinary Asset relocation.
- Assignment return must use a deterministic, same-Branch Warehouse and must fail when absent or ambiguous.
- Location Maintenance does not automatically relocate existing Assets.
- Historical Assignment snapshots must not be changed.
- Branchless or unknown data is not an automatic cross-Branch permission.
- No implementation, schema change, database change, migration, or repair is authorized by this document.

### Technical Recommendations

- Keep `resolveLocationSnapshot()` as the sole hierarchy/snapshot calculation path.
- Deprecate direct use of `resolveLocationFields()` for new-placement workflows; retain it only for explicitly reviewed legacy-reference callers.
- Strip snapshot fields from all create/update/import/template inputs.
- Add a pure helper for assigning the complete resolved tuple.
- Make Assignment return and Dismantle require exactly one approved branch-correct Warehouse.
- Require a destination Location for cross-branch Transfer completion.
- Keep status-only Maintenance, Rental, Event, Disposal, and Stock Opname paths location-neutral unless separately approved.
- Add parent-child validation before install, parent change, and dismantle.
- Add row-level resolver and branch validation to import/template paths.
- Add acceptance tests and a read-only legacy snapshot preview.

### Requires User Approval

- Exact Assignment Room status policy if it differs from `new-placement` Active-only behavior.
- Parent-child inheritance and movement semantics.
- Cross-branch Transfer destination semantics.
- Meaning and allowed use of branchless Locations.
- Deterministic tie-breaker for multiple Warehouses, if a tie-breaker is desired.
- Whether Rental location is physical Asset location or separate rental context.
- Whether unplaced Asset creation is allowed.
- Whether a future physical maintenance location is part of the product scope.

## Audit Scope and Verification Notes

Primary files inspected included:

- `apps/backend/src/models/asset.model.ts`
- `apps/backend/src/models/location.model.ts`
- `apps/backend/src/models/assignment.model.ts`
- `apps/backend/src/utils/locationSync.ts`
- `apps/backend/src/utils/locationSync.test.ts`
- `apps/backend/src/utils/assignmentStatus.ts`
- `apps/backend/src/utils/assignmentStatus.test.ts`
- `apps/backend/src/controllers/inventory.controller.ts`
- `apps/backend/src/controllers/inventory.controller.test.ts`
- `apps/backend/src/controllers/assignment.controller.ts`
- `apps/backend/src/controllers/rental.controller.ts`
- `apps/backend/src/controllers/transfer.controller.ts`
- `apps/backend/src/controllers/event.controller.ts`
- `apps/backend/src/controllers/maintenance.controller.ts`
- `apps/backend/src/controllers/disposal.controller.ts`
- `apps/backend/src/controllers/stockOpname.controller.ts`
- `apps/backend/src/controllers/assetTemplate.controller.ts`
- `apps/backend/src/controllers/importExport.controller.ts`
- `apps/backend/src/controllers/database.controller.ts`
- `apps/frontend/src/features/inventory/components/AddInventoryModal.tsx`
- `apps/frontend/src/features/inventory/components/EditInventoryModal.tsx`
- `docs/ASSET_MUTATION_ARCHITECTURE_REVISION_2.md`
- `docs/ASSET_MUTATION_ARCHITECTURE_REVISION_3.md`

Searches found 11 backend controller files containing `locationId` references in the requested controller scope. The focused Asset mutation search found 51 direct Asset mutation matches across 12 controller/test files, including status-only writes. The Location mutation inventory above identifies the relevant writer functions rather than counting every status-only statement as a Location writer.

The working tree was inspected before this document was created. Existing local modifications were preserved. No source code, model, schema, configuration, database, index, container, migration, seeder, repair script, API mutation, formatter, or dependency was changed or run. Tests in this document are designs unless explicitly identified above as existing test coverage; no test suite was executed as part of this documentation-only task.
