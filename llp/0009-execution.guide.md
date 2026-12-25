# LLP 0009: Values and execution

**Type:** Guide\
**Status:** Active\
**Systems:** Values, Execution, Response\
**Related:** LLP 0003, LLP 0004, LLP 0005, LLP 0010, LLP 0012, LLP 0019


## Scope

`@gqqql/values` owns variable, argument and scalar coercion. The
[executor](../packages/execution/src/execute.ts) owns query, mutation and
subscription execution and returns native result records. Incremental
delivery uses LLP 0010. The response encoders belong to LLP 0016.
Admit the schema once at each standalone execution or coercion entry (LLP 0007).
Use the same graph for validation, planning, variable and argument coercion
and all deliveries.
The native runner passes opt-in schema field policies into input
preparation. Standalone `execute` leaves pagination and bulk-ID policies
to the runner. Reuse prepared policy arguments for collected root fields and
apply declared policies on demand for deeper fields during execution (LLP 0018). Runner
deadlines default to `Infinity` (disabled across `createRunner`, HTTP, decoded
`run` and WebSocket, including subscription events; LLP 0018). When a
finite deadline is configured, observe it at depth-wave, serial-mutation,
argument-coercion, loader-batch, async settlement and publication boundaries
(plus every 1,024 items on synchronous iterables), with synchronous overrun
bounded by the widest active level, and retain an independent deadline for each
subscription event. Apply null propagation to unfinished work without
discarding completed siblings (LLP 0018). Accept optional `maxFieldErrors`
(positive safe integer or `Infinity`, defaulting to `Infinity` for standalone
execution and `security.limits.maxFieldErrors` on runners) to abort execution
immediately with `{ data: null, errors: [OPERATION_LIMIT_EXCEEDED] }` once
recorded live field errors exceed the ceiling (LLP 0018).

Carry list depth through ordinary positions, column batches and detached stage
paths for runner response accounting (LLP 0018). Standalone execution has no
runner response limits. Charge projection against a local copy of the total
and nested budgets. Commit a
successful projection or terminate on exhaustion. Discard speculative charges
when ordinary completion takes over.

## Field plans

Build a request-local execution view for each execution or delivery. Compile
fields lazily per concrete type and selection scope when a document plan
supplies no group. Fields hold the response key,
definition, child scope and nullability. Use the same field record constructor
for collection, merging, preparation and input policy checks. When admission
needs a field only for argument coercion, leave its child scope empty.
Reserve the merge and dispatch slots on each field. Only recipe construction
supplies prepared steps and argument layouts. Keep these internal slots
behind the resolver views.
Collection evaluates directives and
merges in first-seen response order. Collect fields once for a reusable
selection scope, concrete object type and set of bindings. Share those
fields across phases of the execution and events of the same subscription;
for fragment-argument subscriptions, share the collected root across events
and keep deeper bound collections event-local (LLP 0017).
For ordinary queries without fragment arguments, apply request-local
indices to child scopes. Keep the root scope on the ordinary path. Intern
single-set child scopes in one lazy index and use the ordered trie for
merged scopes. Store the first concrete child group by scope index and
use the ordinary group map for additional concrete types.
Create a plain children scope with its concrete map only when resolver
metadata exposes it, and retain that view's identity within the request.
Keep the public `plan()` scope layout unchanged.

Use schema membership checks for abstract completion and fragment conditions
so both can use the existing possible-type index (LLP 0007).

Reuse schema-owned return type, coordinate and nullability facts for each
concrete field. Keep the cache weakly tied to schema identity and do not
store AST nodes or request state in it. Materialise those facts as direct
properties of collected field records, just as for prepared field records.
A later execution builds its own local state even when it receives a
shared structural plan.

### Operation recipes

Key recipes by exact native document identity in a private WeakMap.
For host caches, keep that map on the runner so a surviving host entry
cannot keep its recipes alive after runner disposal. Hold the schema key
weakly. Use ordinary execution on a different schema.

For a host cache, give each runner a clock of 256 weak document references.
Claim one slot on the first compilation attempt, including a failed one.
Keep initial sighting counts on weak keys outside the clock so one-off
requests cannot displace recipes. A successful lookup marks the document
for one more turn. When full, start successive searches at triangular
offsets modulo 256 (0, 1, 3, 6, ...). This visits every starting slot in
256 replacements and avoids following a sequential scan just above capacity.
Walk backwards past marked slots, clearing their marks, and replace the
first unmarked or collected slot. Drop all attempts
for that document together. A later request starts counting sightings again.
Leave host documents, validation successes and active executions alone.

Retain up to eight operation attempts per document, including failures.
Recheck the selected operation, slots and budget after validation callbacks can reenter execution.
Give the first operation a direct lookup and allocate the short list of
other attempts only when needed. A failed compilation costs 64 accounting
bytes and suppresses retries for that operation. Other operations may
still qualify within the shared budget. Keep incumbents on a miss. This
bounds work when callers alternate between unpreparable operations.
An omitted name and the exact name select the same operation when it is
the document's only operation, regardless of fragment definitions.

Set the private sighting slot on the first standalone execution without
touching the WeakMap. Attempt admission on repeated execution. For a
caller-constructed readonly native document, require a fresh explicit
standard validation pass on every call that accesses the map. Leave
unchecked calls request-local. Bounded runner parses have their own proof
and cannot enter through either direct route.
A trusted runner using the default FIFO also builds the same bounded recipe during
registration for each single validated query or mutation, including documents with
`@defer` or `@stream` selections (LLP 0015). Bind it to the exact operation and
schema used for that registration.
Apply the same admission rules on incremental-enabled schemas for all
requests, including documents with `@defer` or `@stream` selections. Keep
timed staged requests on IncrementalDelivery even without delivery
directives so every collection scope checks the deadline. Use fixed
groups as immediate partitions when there are no delivery directives.
Keep the stored routing decision independent of the request deadline. Preserve the exact selected operation, delivery
routing and the schema's list semantics on every hit. Route selected operations
with reachable delivery directives through `IncrementalDelivery` on both hits
and misses (LLP 0010).

Direct execution borrows readonly documents by identity (LLP 0003).
Replace a changed document with a new identity. Require complete standard
validation and exact operation selection before admitting a direct plan.
Native and shim calls share direct admission and the recipe lifecycle
for parser-owned documents (LLP 0011).
Runner execution uses its own selected operation entry even when reuse
is disabled. When the request already ran the same standard validation,
use its completed success result. A zero error
budget or replacement rules cannot supply this evidence. Run requested
checks even on a recipe hit and bind the recipe without rebuilding a plan. Treat completed static checks
separately from plan eligibility. Keep request-dependent input checks,
literal coercion and operation selection live. For runner-owned or host-cached documents,
require an eligible runner reuse proof before looking up a recipe (a standard-validation stamp hit for open requests or parser proof
matching the registered source and runner policy for trusted requests).

Choose shared or ordinary planning at operation entry. On a miss, use
the ordinary collector and executor without plan-specific dispatch
checks. Both routes use the same field completion.

Retain only fixed projection instructions, fixed-inclusion field groups by selection scope and concrete
type, schema field metadata, input policy coverage,
[structural cost estimates](0018-runner-security.guide.md#before-execution),
cursor eligibility and its concrete root target, and one readonly
descriptor per prepared field. Build descriptors with the same layout for
argumentless, argument-bearing and merged selections. Preserve every
merged node and the suppression of streaming on merged fields. Only
argumentless fields can carry a direct dispatch step. Bind callbacks from the
current request's resolver registries once for each grouped field dispatch,
before walking its parents. Do not retain functions supplied by a request or assume that
the same schema supplies the same registries.
Follow prepared child links directly. Build a selection-set index only for
dynamic collection or incremental partitioning, once the
recipe fits. Share readonly selection-set lists and merge arrays with resolver views.
Create child scope views and their concrete maps lazily per request.
Keep execution caches private. Recompute variables, arguments, conditional inclusion,
abstract-type resolution, deadlines, cancellation and response state.
For incremental documents, recipes may additionally retain fixed
incremental field partitions and deferred scopes (when neither inclusion
nor any `@defer` argument literal depends on variables) within the same per-document
byte budget. Partition [overlapping fragments](0010-incremental-delivery.guide.md#overlapping-fragments)
per delivery. Collect scopes that cross a parameterized spread per request,
including omitted arguments with defaults. Keep fixed parents and bind
locals anew. For ordinary queries without fragment bindings, a flat root
of distinct field keys with at least one unconditional field can retain
descriptors in source order. Filter them against current variables before
dispatch. In non-incremental descendants without fragment bindings, retain
a separate candidate group per concrete type when only fields have variable
inclusion and every merged field is unconditional. Expand fixed spreads
in encounter order. Filter candidates against current variables and reuse
their fixed child groups. Collect other variable-dependent scopes normally. Never cache
a selected group for a particular input or treat a conditional group as fixed
for projection. A cost branch tests the current coerced variable independently
of field collection. Charge each test and total 64 accounting bytes from
the same remaining document budget as other optional instructions.

For a fixed field whose built-in scalar arguments all bind directly to
variables, a recipe can retain the argument names, variable names,
required flags and pure schema defaults as data. Read the current
coerced variables to build a fresh readonly argument record. Use a
schema default only when its variable is absent. Keep the ordinary
binder for literal or omitted arguments, other input types and missing
bindings. Check deadlines at the same coercion boundaries (LLP 0018).
During recipe compilation, scan at most eight supplied arguments per
definition. For wider lists, use a temporary first-occurrence index and
emit slots in definition order. Keep the index out of the stored recipe.

Give each fixed field descriptor one instruction. Argumentless fields
can use it for output dispatch. Prepare an argument layout when definition
names are unique and either neighbour in the same concrete group shares
the field definition. Keep literals on the document and read variables
at binding time.

With at most eight declared and eight supplied arguments, pack four bits
per definition into one word. Zero means omitted and other values give
the last matching argument's one-based position. With at most five
definitions, use two more bits per definition above the low twenty bits
to select ordinary coercion, a variable, a String or Boolean literal,
or a single list layer over a built-in scalar. Check String and Boolean
literals with the built-in coercer before using their values directly.
Leave invalid literals to ordinary binding at the field's turn. Classify the list from
its type and outer literal alone. Leave its items for execution.

For wider fields, record a supplied prefix of the definitions directly.
For ordered omissions through 32 definitions, use a presence bit per
definition. The declared width distinguishes presence bits from packed
positions. Use a temporary binding index for every other wide layout.

Bound the retained recipe by both authored size and an absolute limit.
Allow 512 accounting bytes per definition or selection up to 128 KiB per
document across all operations. This limits both the default FIFO and
a runner's host recipe cache to 32 MiB of recipe charges each, independent
of source bytes (LLP 0016). Direct execution has the same per-document
limit without a shared budget.
These charges estimate structural storage, not heap size.
Charge the fragment index, selection inspection, concrete expansion,
field descriptors, coordinates and retained lists. Fit optional argument
and projection instructions within the same remaining budget. Charge a
scope and concrete type once, even when several parents reach it. When
an abstract field selects only fields with fixed inclusion, inspect that
fact once across its possible objects. Still collect and charge separate
descriptors for every concrete type. Fragments require inspection for each type.

If the recipe exceeds its budget after expanding an interface or union
with multiple possible objects, retry once with those groups collected
per request. Limit this retry to ordinary operations without delivery
directives or fragment arguments. For a single fragment on a specific
possible object, optionally alongside `__typename`, prepare that object
alone. Collect other objects normally. Skip direct-schedule lookups on
shared scopes because only request-local scopes can store those schedules.
Charge the retained child scopes, keep
the concrete siblings and conditional candidates, and assume no complete
coverage of input policies or response expansion. If needed, retry without
optional conditional descendants as before. Leave remaining oversize plans
request-local. A valid failed attempt can reserve another 64
bytes for an input summary holder. Charge each retained cost test and leaf
against the same remaining document budget and evict with the attempt.
Recheck current resolver bindings and array
eligibility on each projection. Retain no request data.

Use one field collector for direct selections, directives, fragments and
scoped bindings. Append plans in first-seen response-key order. Scan the
ordered plans for matching keys while the group is small. Build an index
only when another distinct key would exceed the scan limit.
Track and merge only the keys selected more than once. Reuse field plans
already compiled for the same concrete type. Look up a single unconditional
root field directly. Dispatch multi-field roots through the ordinary
record path, including roots with repeated keys. Collect them once per
dispatch without constructing a separate direct schedule. Cache direct
child schedules for projection only for directive-free, known fields with
distinct response keys. On a recipe hit use the fixed concrete group
directly, including literal directives, merged fields and fragments.
Require exactly one collected field for the root shortcut.
Reuse the field array on breadth fallback and
materialise selection wrappers only for public scope inspection.
When the input-policy walk collects the ordinary query or mutation root,
reuse that group within the same request and bindings. Keep nested policy
traversal walk-local without populating `operation.scopes` or retaining nested
field plans. Leave prepared roots on their own dispatch path. Charge every selected
occurrence under LLP 0018 before dispatch. Leave strict subscription collection
and incremental partitioning separate and release speculative abstract groups.

Coerce built-in scalar and enum variables directly. Apply the same rules for
omission, defaults, nullability and enum membership as compiled inputs.
Bind direct references to already coerced variables before compiling
raw input coercers. Check the input type and read only own properties.
An omitted value takes the slot default or the list item’s null coercion.
Compile the list item position into its coercer so a missing variable
becomes null there without a separate variable lookup by the list loop.
Compile nested slots only when coercion reaches their object or list.
Keep call-stack use bounded across lists, input objects and omitted defaults,
including chains whose depth comes from the schema. Preserve evaluation
order and never replay a child when resuming its parent.
Scope cycle checks to the current coercion. Track raw inputs by input type
and active defaults by definition. A getter or scalar hook can start an
independent coercion through the same compiled schema.
Omitting an argument must not walk the input type graph.
Use the enclosing input plan for validated argument and default constants
(LLP 0008). Keep separate programs for differing concrete field signatures.
Pass current variables to hook-dependent children of a mixed literal even
when the child itself is constant. Evaluate omitted defaults lazily.
An internal input plan may prepare an equivalent runtime literal for a
schema input definition. Use that occurrence for ordinary and deferred
coercion. Preserve this capability through cancellation guards. Preparation
lets adapters distinguish repeated constants without calling user hooks
at bind time. A plan may observe a successfully coerced schema default
container at completion, before caching it. Pass the original literal,
the resulting object or list and the prepared literal to the observer.
The original can identify a programmatic occurrence while the prepared
one can distinguish definitions that share an SDL literal. Check the
declared input type to exclude opaque object results of scalar hooks.
Exclude request values, variable definitions, failures and cache hits. This lets an adapter share
a public default across readers without replacing the native value used
by the compiler. The plan may also mark a legacy default as already internal.
Return that value on omission without coercing its members a second time.
An adapter that skipped schema validation can also retain a preparation
error. Fail through the ordinary input error path only when that default
is needed, preserving the selected field's response path.
Keep variable definitions, explicit request input and the shared native AST
outside this preparation step. Pass a distinct empty variable scope through
nested and deferred steps for adapter-prepared defaults. It lets the shim
preserve a null scalar result from a non-null default input as described
in [LLP 0011](0011-graphql-js-shim.guide.md#variable-and-argument-adaptation).
Native defaults, raw null checks and OneOf checks retain their usual rules.
A variable plan may additionally reject a selected OneOf member whose
application mapping produces null. Check this while completing the input
object, including deferred completion and nested defaults, before returning
request variables. Keep public enum names in the native record. Leave
field argument projection and ordinary native compilers independent of
the request's mapping check.
Share schema-derived coercion programs only with their existing schema or
plan owner. Bind custom scalar hooks to the current execution or delivery.
Read the last supplied occurrence on unchecked documents, apply defaults
and errors in definition order and return a fresh record per alias.
Compile request-local input slots at the first eligible alias when
the prepared layout proves adjacent reuse. Otherwise wait for the same
definition to recur and limit reuse to eight declared and supplied
arguments. Reset the slots on a change of eligible definition. Always
bind at the field's turn. Use ordinary binding for wider unprepared
fields, hook-dependent inputs or fragment arguments. Without a supplied
input plan, a prepared alias whose argument types all unwrap to built-in
scalars may use default slots even with a scalar registry. Preserve the
current plan for previously checked inputs and mapped enums.

Read prepared positions or prefixes directly. Consume supplied arguments
in order for set presence bits. Discard any temporary name index after
the binding. Use ordinary slots for null or absent variable bindings,
defaults, enum mappings and nested lists. Coerce prepared scalar list
items in one pass into a fresh list. Preserve nullability, missing
variable semantics and the failing item index.
Treat a null for the condition of `@skip` or `@include` as an argument
coercion failure (Spec §5.8.5 note). Like an invalid `@defer` condition, it
fails the selection set that holds it before any of its fields run. Read
`@skip` first and ignore the condition of `@include` on an excluded selection. Lookahead
never throws and reports such a selection as absent. It keeps that result out of
the caches it shares with execution, which must still fail. `CollectFields` alone would run a
field whose `@skip` condition is null.
Resolve fragment variables in their lexical scope (LLP 0017). Materialize
the visible null-prototype record only for a custom scalar literal hook.
Reuse that record within the binding.
Argumentless native calls share the readonly empty map. Pass arguments as
read-only values. `Arguments<T>` applies the deep readonly `ValueMap<T>`
type, including nested input objects and lists. Repeated field dispatch can
share coerced values. Treat opaque scalar results as immutable and pass
them through unchanged. Never cache a failed coercion as a success.

In development, freeze native argument records, coerced variable maps and
their input objects and lists as each owned container is completed. Include
defaults and fragment bindings. Freeze each container shallowly so diagnostics
never traverse caller inputs or opaque scalar results. Keep sharing and
identity unchanged in every mode. See LLP 0011 for shim adaptation.
Hosts that promise resolvers their own arguments set the `ownedArguments`
integration option. Each call then receives a new argument record whose
literal lists, input objects and custom scalars are also new. Values that come
from variables and defaults stay shared, as in GraphQL.js 17.1. Coerce a
custom scalar literal again, keep other values and leave the copies
unfrozen. A field that declares no arguments gets a new empty record without
compiling a copy. Without the option no copy is made.
Preserve input error extensions when adding `inputPath`.
Link input error segments during propagation. Materialize the path only
when a consumer reads it.

Select accessor specialisation from general field-plan facts. Use fixed,
handwritten accessors and price the work of choosing them on fresh requests
(LLP 0005).

## String enum mappings

Accept optional `enumValues` on native coercion plans and execution requests,
including subscriptions and incremental delivery. Accept a
`ReadonlyMap<string, ReadonlyMap<string, string>>` or a compiled snapshot.
The outer Map names application enum types. Each inner Map associates
public members with resolver strings. Omitted entries keep their public
name. Reject unknown types or members, non-Map registries,
non-string values and duplicate internal strings with `TypeError` at setup.
Check uniqueness after filling omitted members so swaps are valid and a
collision with an unchanged member fails. A standalone leaf plan has only its
supplied type and checks only that entry.

For raw maps, snapshot both directions once per compiled plan, standalone
execution or runner (LLP 0016). For repeated standalone execution,
`compileEnumValues(schema, values)` in values and on the runtime facade
returns a host-owned snapshot. Validate it at construction and require
the same schema type index on reuse, or the same type definition for a
leaf plan. Never memoize caller maps by identity. Drop identity-only
tables. Keep mapped defaults and input programs within that configuration.
Shared schema compilers and
document recipes carry no host mappings. Keep SDL, introspection,
printed defaults and validation in public names. The shim retains its own
live value adaptation (LLP 0011).

Translate public literals, raw variables and defaults at enum input slots,
including nested lists and objects. Variable references already carry
internal strings. Bind them unchanged, including through fragment arguments.
Read internal results at enum completion and emit public names. Use the
same reverse lookup for ordinary and projected leaves, including default
property reads. Preserve inline membership checks on projected properties
when mappings are absent. A failed projection resumes ordinary error handling.
Keep scalar values opaque and avoid extra input or response walks.
Exercise these boundaries with the [plan](../packages/values/src/__tests__/index.enum-values.test.ts),
[execution](../packages/execution/src/__tests__/execute.enum-values.test.ts)
and [runner](../packages/runtime/src/__tests__/runner.enum-values.test.ts) suites.

## Executor

Take the shallowest ready wave. Below the fixed shallow depth table, index
waves by depth directly; above it, keep active overflow depths in a binary
min-heap alongside the depth map so deep chains select the next ready depth
without scanning all active depths. At that depth, group work by selection scope
and concrete type and preserve insertion order. As with response keys,
scan a short array of groups to avoid allocating maps for small waves.
Index larger waves by scope and then type to bound repeated searches.
Construct root, cursor and queued work with the same slots in the same
order. Only cursor work carries a prepared field list. Queued work binds
the fields at dispatch. Keep the batch slot when converting to records.
Give list and child columns the same slots for indices and positions.
Allocate the arrays only when needed. A list column increases list depth
and a child field column preserves it. Both advance the response depth.
Dispatch fields across their ready parents, with one batch call for the
group. The mutation root advances serially. Loaders drain at the current
boundary before the next ready depth.
Initialize each position with slots for owned signals and the loaded object
type. Leave both empty until a resolver requests a signal or a loader runs.
Pending results settle independently. Null propagation follows the nearest
nullable ancestor and invalidates its descendants immediately.

Track signals only when requested. Scope registrations to the executing
engine. Index single-position signals by nullable ancestor and track
shared signals separately. Remove registrations when their work completes
or is cancelled. When a batch resolver requests per-row or shared signals and
returns an array containing pending entries, keep each requested signal live
until its pending entries settle (narrowing a shared batch signal to the still
pending rows), while keeping the no-signal batch path free of per-entry signal
tracking. A field failure visits the nulled boundary's signal and
list cursor entries and removes each from its ancestor sets. Shared
signals and unindexed pending tickets still require scans. Resume each liveness check at its last live slot,
wrapping to include swapped or appended loader destinations. Before the
pending index exists, cancellation can scan all active tickets.

For columns with at least eight rows, group consecutive pending fields from
the second promise onward. Keep the first 63 registrations in their original
order relative to other pending work. End a group before synchronous completion
can register nested work. On partial cancellation, prune these groups in place,
then expand the survivors in the same order when building the pending index.
Keep the existing tail from the 64th promise separate. Its survivors move to
the end on the first cancellation scan. This distinction preserves timeout
error order and the first failure to reach a shared nullable boundary.
Register individual field promises directly, without allocating generic
success and failure callbacks around their settlement handlers. Keep column
settlement separate to claim each slot directly. Each live promise releases
its own signals and schedules a drain. Ignore late rejections and observe
abandoned results after cancellation.

Root cancellation and deadline capture still visit request-wide work. Settle
each pending asynchronous list cursor read through an active cursor ticket
inside `resume` and request a drain after settlement so direct non-null failures
stop pulling immediately and queued child waves drain across async turns to
cancel an in-flight pull and stop further pulls on child-wave non-null failures,
closing the cursor once and finishing without hanging; when a deadline expires
while a cursor ticket is active, invalidate the list before capturing descendant
timeouts and defer cursor cleanup to null propagation so all sibling timeouts
publish first.

On reused query plans, read fixed groups directly from the recipe. Inspect
the readonly concrete-type group array by index. Collect the remaining
groups per request. When building the recipe, mark a fixed
root selection as eligible for the single-ready-group cursor when exactly
one field has a concrete object as its named return type and no field has
an abstract return type. Scalar fields do not create ready groups. Choose
the cursor or the prepared-column dispatcher on the ordinary depth queue
at query entry. Misses, incremental delivery and serial mutations use
the ordinary scheduler. Use one engine layout across all three modes.
Select the mode on the request and change only cursor mode to column
mode when work moves to the queue. Keep ordinary dispatch independent
of prepared field lookup.

Dispatch the root before entering the cursor. For each descendant group,
dispatch each prepared field in plan order across its parents before advancing.
When the last field of a singleton group completes a concrete object
synchronously and the cursor has no other work, carry its target directly
into the next fixed group. Check the new depth as for a queued group.
Earlier siblings enqueue their children in order, so a later field can
still join the group or force a handoff. The
[cursor model](../packages/execution/tla/BreadthCursor.tla) checks that
a direct continuation respects the depth frontier, earlier child groups
and the loader flush at the end of the current wave.
Transfer queued work to the ordinary depth queue on a competing or
unprepared group, a pending result, a lazy value, ungrouped abstract
resolution or a call to the request’s abstract resolver. Use that queue
for the rest of the request. For queued groups with fixed fields, continue
to use prepared column dispatch at the group's turn. Keep dynamic collection
for unprepared groups. Share completion, positions and deadline
checks across the schedulers. Bind resolvers from the current request.
Retain no scheduler state or callbacks on the recipe.

Choose prepared dispatch per field. An unrelated resolver registration
must leave ordinary property reads eligible. Coerce arguments before
reading callbacks. At the field’s turn, check the batch, rich and plain
registries in order. For an unregistered application field, read the property
by schema name and call methods on the parent. Preserve live registry reads and
the same deadline, error and suspension boundaries as ordinary dispatch.
For prepared record columns, use a known concrete object result to enter
ordinary row completion directly after resolver lookup. This applies to
argumentless object steps and to concrete root objects, including lists.
A root runs once, so bind its arguments at that turn and check the deadline
and binding result before reading any resolver. Keep loader classification
and suspension in ordinary completion.
Complete the synchronous scalar prefix directly to avoid allocating a
position for each simple result. Read built-in introspection fields directly:
write the concrete parent type name for `__typename`, and use scalar prefix
completion for other introspection leaves, relying on the depth-wave and
argument-coercion deadline boundaries (and already-tripped deadline state)
rather than per-row clock checks.
Resume ordinary completion at the first row that needs it, reusing the
value and any position already obtained. Reuse the resolver chosen for this
column when falling back to row dispatch, including list and abstract fields.
Look it up anew for each subsequent field, including aliases.
For object-valued scalar results, check for thenables, field failures, lazy
values and returned errors before applying the column's result coercer.
Recheck liveness and deadline state around observable marker checks.

A response position carries its enclosing write target and ancestry.
Preserve response order across suspension, timeouts and null propagation.
Retained resolver views, pending work and cancellation must refer to
the same position. Use canonical built-in result coercion even when
custom scalar hooks are present.
In plain scalar batches, call the canonical String and ID coercers at
separate sites so their common property results can specialize independently.
Keep Unicode validation and integer ID conversion in those coercers.
For default Int properties, coerce primitive values with the canonical
Int coercer at the field's normal turn. Record a thrown getter or invalid
number on its own row, then check liveness on subsequent rows. Pass the
value already read to ordinary completion for methods, objects, missing
required values or deadline misses.

For both timed and untimed arrays of built-in Int results, copy the leading signed 32-bit
integers directly, preserving negative zero. Check for cancellation and
deadline misses after each indexed read. At the first execution error or
value outside this prefix, resume ordinary completion with the value
already read so accessors run once.

Group list children within their breadth wave by scope and concrete type.
Preserve first-seen group order, iterator order, item paths and per-item
failures. Validate abstract membership before dispatch. Keep grouping
local to the execution and observe pending values on discarded branches.
Group synchronous abstract array results by the concrete type returned
by the request resolver or, in its absence, the implicit discriminator.
Settle pending names independently. Validate the request resolver’s
choice before checking that member’s loader. Confine lookup and key
classification failures to the resolved item. Preserve accepted rows
in their wave even if a later item or iterator failure nulls the list.
Keep group order and size across sibling lists and skip invalidated
rows during dispatch.
Observe the same list admission and synchronous-iterable deadline bounds
during grouping as during ordinary completion. If an iterator pull cancels
the request, discard the yielded value and close the iterator without
calling the abstract resolver.

### Loader scopes and loadable objects

Use createLoader({batch,cacheKey?,cache?}) from execution to create an immutable,
noncallable LoaderHandle. Its load(key,select?) returns a typed lazy token using
the same constructor as lazy(source,key,select?). Neither form fetches, schedules
nor creates a promise. Keep bare Loader functions compatible. Group handles by
handle identity, not their batch callback: two handles can deliberately choose
different canonicalization/cache policies for the same callback. Invoke a handle's
stored batch directly, without a forwarding resolver. Sync batches and cache hits
complete with no mandatory microtask.

Keep the ordinary failure/lazy classifiers as small presence-brand predicates.
Validate the reserved record's true tag, payload and loader/projection shape only
when consuming it, reporting malformed records at their own response positions.
Do not add protocol-shape probes to every ordinary result classification.

Dedupe every flush by Map SameValueZero or the configured cacheKey, including
cache:false and bare functions. Pass first-live representative keys in first-seen
order and require an array of the unique miss count. Fan raw results to every live
destination. Cache successful raw domain values only for configured caching handles;
keep undefined/null distinguishable from absence. Await per-key promises before
selection, never cache lazy tokens or failures, and project separately per
requesting destination before ordinary scalar/nullability completion. Batch throws
and malformed arrays fail their live destinations; fieldFailure is key-local;
projection/cacheKey failures are destination-local and not cached. Preserve field
order when synchronous loader groups produce errors. Independent pending values
retain ordinary settlement semantics.

Keep order and memo state on the existing lazily allocated loader queue,
preserving the loader-free Engine layout. Detach only the pending wave at flush.
Keep fresh destinations in request order as each joins its key, including
duplicates. Subscribers to an earlier pending batch stay with that batch.
Allocate the memo privately on first
configured use in each Engine. Use the existing serial cursor increment as the logical epoch change immediately
before the next mutation root, after the prior root's descendants settle. An
out-of-epoch memo is logically empty; check the queue's cacheEpoch before every
configured cache read and replace the expired physical map on first reuse. This
keeps reset work off loader-free mutation dispatch without exposing stale data.
Fresh deferred/stream Engines and subscription event Engines start empty even
when their context is shared. Store no response positions, field errors, paths or
signals in settled entries. Pending entries own live subscribers; one dead
subscriber cannot cancel another. Do not let completed consumers keep batch
signals live, write to dead positions or reuse an already aborted pending entry.
Recheck outstanding liveness when a destination settles after cancellation; abort
the shared signal if only abandoned rows remain, without scanning ordinary
synchronous batches after every row.
Keep loader state out of shared recipes and contexts. Check the deadline per
loader source before key preparation, after key preparation, immediately
before backend dispatch and on loader settlement, rather than per destination
around key normalization or selection; skip remaining destinations once a
timeout has already tripped. If preparation expires, evict fresh misses
without starting a batch; continue observing promises from work that already
started. Order this flush's timeouts by destination while retaining older
pending timeouts first.

When list admission crosses a deadline, invalidate the list itself before the
first global timeout capture, excluding new pending/lazy descendants below it.
Keep ancestor and unrelated sibling positions live during that capture, then
force the list's own timeout into the captured set and propagate its nullable
boundary. This order preserves unrelated pending timeouts even when a required
list nulls the root. Retain every timeout already captured before the cutoff;
never remove an earlier descendant timeout retroactively. Apply this cutoff
when an already-tripped deadline reaches concrete/abstract arrays, generic
iterables or incremental lists, every 1,024 items while pulling synchronous
iterables, custom-iterator arrays or synchronous list cursors, and on every
settled asynchronous list pull, with and without objectLoaders and independent
of list/item nullability. Observe promises already read at the cutoff and
previously admitted pending work while suppressing late publication. Leave
untimed list loops on their existing path. Apply the same list cutoff when an
iterator read throws or an asynchronous pull rejects after expiry, before
ticket settlement can capture descendant deadlines. Before expiry, preserve
the iterator's ordinary failure.

objectLoaders maps concrete object names to {loader,isKey}. At ordinary concrete
completion classify a key and resume expansion after its loader finishes; use a
private response-position marker to bypass classification of the fetched object
at that named target through nested lazy/promise settlement. Assign the optional
marker only after a configured classifier matches a key; leave ordinary position
construction and completion method arities unchanged. This keeps the loadable
continuation state off ordinary calls and preserves the loader-free allocation
shape. Never mark application objects; child/list positions start unmarked.
Preserve full objects, promises/lazy/failure values and null propagation. Do not
create per-field wrappers. Lists, callable defaults and batch entries use this
same completion. Use prepared columns when the cursor’s concrete root
target has a loader. Require equivalent adaptation at every loadable
concrete target, including nested targets of a projection. Unrelated
registrations must leave cursor and direct completion eligibility intact.
Abstract values must first become actual objects, including callable objects;
read their implicit __typename consistently. A bare key cannot select a concrete
abstract member. Native runtime forwards the registry unchanged.

Inherit resolver extensions only from `Error` instances. Pass argument
coercion extensions directly from the diagnostic record.
Apply the same field recovery before and after suspension. If inspecting
a failure throws, preserve sibling data wherever field completion can
recover. Propagate only exceptions that escape recovery through the
execution call or its promise before a queued drain can publish a result.
Cancel pending work before rejecting execution so late settlements cannot
dispatch descendants or advance a serial mutation.

Production native execution treats a returned `Error` as data. In development
reject it at field completion with a fixed, safe diagnostic directing the
resolver author to `fieldFailure`. Keep the returned error's message private.
An internal integration option completes returned `Error` values as field
failures with the value as cause for the graphql-js shim (LLP 0011).

Export `FieldFailure`, `Arguments`, `ResolverRegistry` and `SelectionScope`.
Order `FieldResolver` and `PlainFieldResolver` parameters as parent, arguments,
context and result. Keep the batch order of context, arguments, parent and
result. Accept coordinate-specific resolver types and typed loader handles
in shared registries while preserving their context type. Inputs remain deeply
readonly, batch args remain already coerced, and result hooks run at each
completion even for cached/projected results. orderResults matches unordered
rows by canonical key, rejects duplicate requested row keys, ignores unsolicited
rows and returns failures for missing keys unless a missing callback is supplied.
Infer the callback result separately so a null fallback makes the output nullable
while keyOf continues to receive only actual rows.
The exact public declarations and builder consumer contract are in
[LLP 0019](0019-code-first-builder.guide.md#context-bound-loader-handles-and-loadable-objects).

### Per-object resolver info

Preserve callback signatures. Use the lazy field-view contract wherever
native execution supplies resolver metadata.
Resolver views expose the active schema and fragment map by reference,
alongside arguments, variables, path and signal access. Stream suppression
is internal to the delivery plan. The view retains its own position when kept by the
resolver. Materialise scalar positions on demand. Use the same position
for metadata, failure and suspension without replaying a callback.
Build paths and per-position signals only when read. Use the receiving
field view for per-object methods. For batch and abstract resolvers, expose stable
path and signal methods that remain callable without a receiver. Plain
resolvers take parent, arguments and context without a field view.
The shim adapts rich views to its compatibility surface (LLP 0011).
Read metadata through the view, including `field.path()`, `field.signal`
and `field.signalAt(index)`. Copying own properties does not copy metadata.

### Resolver selections

Expose a read-only `ResolverSelection` through `getSelection(info)` from
`@gqqql/execution`. Keep `ResolverField` unchanged. A symbol method on each
native resolver view prototype uses the existing request state and field
plan. Share the symbol across ESM and CommonJS. Require the original
metadata object and reject copies without the method.
The view describes requested children under the current response group even if
the resolver will return null. Keep plain resolvers on their three-argument
path. Allocate the index on first use and expand only the levels inspected.
Ordinary execution keeps collected groups on the engine until a resolver
needs metadata. Transfer the existing cache references to that metadata,
then to the selection index on first inspection of a composite field.
Drop the metadata's temporary cache references at completion. Preserve
the event's lexical scopes for late inspection. Create the recipe's
public child scope views only when a resolver reads `children`.
Share views by field plan within a request, incremental delivery or
subscription event. Give subscription source setup its own index. Retaining
a view retains its request field groups and bindings, independent of the
scheduler and its positions. Keep the index off structural recipes.

`has(...path)` tests a nonempty path of schema names. `at(...path)` descends
by those names and returns the current view for an empty path. Missing paths
and leaves give empty views. `names()` lists distinct immediate schema names
in first encounter order. Iteration yields read-only `[name, child]` pairs
in that order. Start collection on the first iterator advance. Yield the
same view as `at(name)` without collecting its children. Empty views have
no entries. Iteration and path lookups share the index and work limit.

Use response-key collection within each scope
(Spec §6.3) before combining aliases by schema name. Keep distinct child
plans and their bindings, deduplicating shared plans by identity. Store
two distinct child plans as an ordered pair. Build a set only on the
third distinct plan, retaining encounter order.
For interfaces and unions, union the possible object groups in schema
order. `forType(name)` filters the current branches by concrete membership
before collection and yields an empty view for impossible types. It never
invokes type resolution. Apply narrowing again at each new abstract result.

Read a recipe's sole prepared group directly when its concrete type matches.
Charge the scope's selection sets and the group without copying the group
into the request cache. Use the execution collector and current request
variables for dynamic groups. Include all selected delivery stages without
partitioning or scheduling work. When inspection
encounters no active defer at this level, share the collected groups with
incremental execution for the same scope and concrete type (LLP 0010).
Leave child arguments, type resolution and completion to execution.
For fragment arguments, seed a separate collection with the parent
scope's lexical entries. Resolve only directive inputs from literals,
variable references and Boolean defaults. Preserve shadowing and omission
through forwarded spreads (LLP 0017).
Keep these scopes out of execution's prepared bindings and group cache.
Only execution can run scalar coercion hooks or fail spread coercion at
a live parent.

Limit inspection to 65,536 work units shared across lookups and resolver
positions on the same index. Charge branch filtering, concrete alternatives,
recipe group scans, visited sets and selections, directives and their
condition arguments, spread inputs and declarations, and indexed field
plans. Reserve work before scanning each collection, including possible
types with no matching selections. Reuse completed levels and narrowed
views without recharging expansion. Cached paths cost one lookup per
segment. Throw `SelectionLimitError` on exhaustion before publishing a
partial level. Keep completed levels readable and leave execution's
response limits independent. Correctness takes precedence over guessing
that a field is absent when inspection runs out of work.

### Subscription source failures

Select the subscription source before opening its iterator. Admit one
source pull per consumer read and serialize pulls. Requested events may
execute concurrently. Borrow the same readonly request across events.
Give each event its own response state and, when a finite event deadline is
configured, its own absolute deadline independent of setup. Share a delivery's deadline across its stages. Arm timers only
for suspended work. Deliver results and failures in source order.
Listen for subscription cancellation on a private dependent of the caller's
signal so a source listener cannot prevent cleanup of a blocked pull.
Allow cancellation between deliveries, including when the next event
has already settled. Release outstanding reads and cancel active events
on unsubscribe. Close the source at most once and leave an exhausted
iterator alone. Keep internal cancellation callbacks
non-throwing so each pending operation receives cancellation. Scope ordinary
event resolver signals to their work. Only incremental deliveries extend
resolver signal lifetimes across detached stages (LLP 0010).

Separate preparation, source opening and event execution internally. Prepare
the operation, coerced variables and single root group once. Opening binds
the source arguments and invokes the source resolver. Event execution can
start independently of opening. Reuse the same field collection, fragment
binding lifetime and ordinary or inline delivery path in both modes.
The native stream borrows its original request throughout. Only the
[shim’s split calls](0011-graphql-js-shim.guide.md#subscription-boundary)
supply a separate resolver request for each event. Never replace context
on the shared request. Keep compatibility metadata and event factories off
the native stream path. Native loader caches already belong to each Engine.

The shim alone can opt a subscription into local non-null errors through
the internal execution integration. Keep non-null checks and error paths.
Null only the failing position and cancel its descendants. Required positions
are absent from the ordinary nullable boundary indexes, so on such a failure
scan live signals and pending work for dead positions. Preserve unrelated
siblings, limit termination and whole-operation cancellation. Native execution
does not interpret application directives as this option. The existing
[oracle fixture](0023-model-pairing.guide.md#scenarios) covers
disabled propagation. The [shim gate](0022-gqqql-verification.guide.md#report-coverage)
checks event results against it. Shim tests also exercise pending siblings,
repeated failures and async list cancellation.

A source-open failure is a request error without data. Give it, and a failure
to coerce the field's arguments, the path of the subscription field. An
abort settles an opening subscription at once. Close a source that opens later,
or that opened while its resolver aborted the request. No stream is left to
report that close, so give a host that sets the `sourceCleanup` integration
option its promise, rejected with the original error. Call the hook at most once
per opening, also for a close that succeeds, and never for a source that became a
stream. A hook that throws changes neither the result nor the close. There
is no such report for the late list sources of `execute()`
([discarded values](#discarded-resolver-values)).
A stream's `return()` settles after the source's cleanup and reports its
failure, including when an abort closed the source first.
A rejected pull surfaces the original cause, even if iterator cleanup fails.
The runner maps that failure to its transport representation (LLP 0016).

### Discarded resolver values

Observe cancellation from the first synchronous resolver, including serial
mutations. A caller can stop abort event propagation on its own signal.
Listen on a private dependent signal or take over the timed context watcher
before dispatch. Keep the watcher local to the operation and never expose
it to an application callback. After a callback aborts execution, discard
its result before invoking
result coercion or registering pending work. On event timeout, release any
overlapping source pull while delivering the timeout in order.

When abort, deadline, failed thenable inspection or null propagation discards a resolver result,
observe rejections on same-realm native promises already supplied. Ordinary cleanup scans
one level of an array's own indexed data properties; speculative list projection scans up
to the GraphQL list nesting depth on bailouts or thrown list probes, deduplicating shared
nested arrays and promises per cleanup pass (including across promise fulfillment) so repeated
references cannot multiply work after response limits trip. Up to 1024 non-empty elements with
a valid own array `length` descriptor (checking `Array.isArray` before any prototype probe), probe
indices `0..length-1` by descriptor directly in one pass without allocating property-name arrays so
short proxies hiding indices from `ownKeys` and ordinary arrays stay fast and observed; for empty
arrays, arrays beyond 1024 elements, or when the own `length` descriptor is unavailable, enumerate
own canonical array-index property names so sparse lists scale with populated entries and
spoofed-zero-length proxies are still covered (falling back to scanning up to `min(length, 1024)`
entries by descriptor if key enumeration throws and a valid own `length` descriptor is available,
or a bounded 1024-entry prefix when no usable `length` descriptor exists).
Proxies hiding configurable indices from `ownKeys` beyond that threshold own those hidden
promises. Apply the same scan to an array delivered by a discarded native promise even when
the deadline passed before the resolver returned. For a discarded or
malformed batch or loader array, apply the same rule to each result.
For `ListCursor`, inspect a synchronous or thenable iterator result's `then` and `done`
properties at most once per step (checking captured `then` identity before native
classification so proxy `getPrototypeOf` traps do not reject custom thenables, accepting
same-realm and cross-realm native promise fulfillments into a `CursorStep` before resolving
the engine-owned promise so fulfilled steps are not re-inspected, retaining nested
assimilation candidates for cleanup, and preserving receiver and asynchronous scheduling
for custom thenables), keep `value` lazy until consumed (or once on deadline-abandoned late
stream pulls per LLP 0010), account for terminal synchronous pulls in deadline checks
without reading `value`, and observe any own data-property native promise on `value`
(including callable iterator results and throwing `value` proxy traps) if `then`, `done`,
`value`, or thenable assimilation fails.
When a loader returns, read a row only if it still has a live subscriber.
Retire abandoned slots without caching or projecting their values.
Isolate descriptor failures per entry. Skip accessors, inherited entries,
arbitrary thenables and nesting beyond the active cleanup depth. Resolver code owns promises
hidden behind those boundaries.

When a discarded result of a list field is an async iterable, open it and call
its iterator's `return()`, so a cursor that arrives after an abort is
released. Apply this to promises, batch entries and nested lists that the
engine had not opened. Cover at most 1024 entries of an array. Leave values of other
fields and of loaders alone.

On early list exit observe the item already pulled. Scan stored array
entries from the start because a custom iterator may yield in any order.
Never pull another item for cleanup.
Keep the original promise for ordinary completion so a live rejection
still produces one error at its response path.
The [regression tests](../packages/execution/src/__tests__/engine.discarded-values.test.ts)
watch the process for unhandled rejections in each case. LLP 0010 covers
streamed arrays.

### Result representation

Import `ExecutionResult`, `RequestError`, `GraphQLResult` and incremental
payload types from `@gqqql/execution`. `ExecutionResult` has data and
optional errors. `RequestError` has errors and omits data. Response data
maps use a null prototype. On final drain, the engine puts completed data
into the result and releases its root write target. Error records expose
paths and coordinates where applicable. Mark the fixed execution abort message
safe for masking while keeping the abort reason as a private cause. See LLP 0003
for error causes and the source-location boundary.

Use null-prototype records for response names and scoped input bindings.
Store aliases as ordered own data properties, including `__proto__` and names present on `Object.prototype`.
When completing an object or a concrete array, a single prepared group for
the concrete type can predict the response width. At 20 or more fields,
allocate a bare null-prototype record. The leading empty spread used for
narrow records lets V8 start with fast properties. On Node 22 and 24 these
records switch to a dictionary at the twentieth distinct response key.
Choose once per concrete array and once per nested object column, before
walking the parents. Use the child selection and its concrete type for
a nested column, regardless of the width of its parent. For projected
objects use the number of output instructions, including aliases. Share
the allocation choice and threshold with breadth completion.
Keep the same insertion order and allocate no placeholder keys. This
allocation hint requires no selection traversal or extra recipe state.

### Projector module

Keep projection and operation recipe construction in separate private
runtime chunks in both ESM and CommonJS builds. The projector chunk must
contain only the projector and resolver value checks, be reachable from
an entry point and have no dynamic imports or local runtime imports.

Pass returned-error and asynchronous-list handling as flags so projected
fields carry the enum snapshot without an extra argument per property.
Apply the same scalar, iterator and error semantics to projection and
breadth completion. Fall back to ordinary completion when a projection
cannot preserve them.

## Default-property scheduling contract

Execution assumes side-effect-free, stable resolver and scalar callbacks,
property inspection (including getters, proxy traps and thenable
classification), resolver registries, request options and intrinsics
for the duration of a request (Spec §§6.3.3–6.3.4). A pure inspection
may throw or supply a different value from an underlying object.
Code may omit repeated probes or move independent reads ahead of their
logical breadth wave. Synchronously aborting from an inspection or
using one to mutate a sibling or rebind a resolver is outside the
contract. Callers may change bindings and inputs between requests.
Treat mutation of resolver arguments or shared coerced input during a request
as outside the contract. Pass the same request-local values without
defensive deep copies unless the host sets `ownedArguments`. Use deeply readonly types for structured callback
inputs where the native types describe their shape. Opaque values and
compatibility signatures retain their existing types.

The engine checks cancellation at real dispatch and settlement
boundaries. Omit liveness rechecks and descriptor probes that exist only to
recover from a side-effectful read inside a synchronous wave. Synchronous
failures can still invalidate later rows in
the same wave. Each resolver is invoked once per dispatch, each
thenable is subscribed once, and custom iterators retain their values
and cleanup. Field failures, paths, abort signals, and mutation
sequencing retain their publication and lifetime guarantees.
Use the shared `pending` helper for native thenable classification.

Resolver callbacks, including callable defaults, use the live
breadth frontier and its batch grouping. Scalar hooks, custom
iterators, loaders and pending values use their existing
completion and settlement paths.

Field failures are applied and published in logical wave order. Errors
use the original field and list order within the wave. The first live
failure to bubble to a shared nullable boundary owns the null and its
error path. Later failures under that boundary are suppressed. Sorting
a finished error list cannot recover that choice. Projected completion writes
speculative values into a private result and uses the ordinary breadth
path for the entire island if any part fails or needs a callback.
Failed speculation has no effect on the published value or boundary.

The [schedule model](../packages/execution/tla/BreadthSchedule.tla)
allows hidden preparation of an eligible default job. The bounded
[default-work driver](../packages/execution/tla/BreadthDefault.tla)
can prepare one successful leaf while a shallower resolver is ready.
Its mutants independently admit real-resolver preparation, publish
ahead of the frontier, choose a later error for a shared null, and
write after an earlier row invalidates its list. The existing
[cancellation model](../packages/execution/tla/cancel.ts) observes
resumption before or after cancellation, with a synchronous prefix
as one transition. Its mutants cover both skipping a live resumed
prefix and running one for a cancelled pull. The
[async cursor model](../packages/execution/tla/AsyncCursor.tla) checks
multi-pull cursor ticket pruning, drain handoff, bounded pulls after child
failure, single `return()` and eventual completion under weak fairness. The
[batch signal model](../packages/execution/tla/BatchSignals.tla) checks
per-row signal retention through pending entries, shared-signal narrowing
after synchronous siblings finish, abort when remaining pending rows die, and
clean unregistration when all rows settle live. The same models cover
the retained dispatch and publication boundaries.


### Projected completion

An eligible single query root can complete a closed concrete default-property
subtree into private output storage. Admission uses the selected coordinates
and the request's resolver registries. Custom scalar leaves, conditional
or unsupported child shapes and staged work use ordinary breadth completion.
Resolve selected `__typename` from the concrete parent type without reading
a source property. Fall back to ordinary completion for timed selections
containing `__typename`, fragments, directives or multiple authored root
selections and for timed incremental-profile work. Memoize the structural
position requirement on the selected operation recipe. Preserve the same
per-depth checks and sibling paths for timed meta-fields. Check
the deadline before adopting projected output.
Use canonical built-in scalar coercion
for projected results.
A failed attempt discards private output. Ordinary completion still owns
callback dispatch and error publication.

## Verification and completion

The execution, breadth, cancellation and subscription models cover observable
scheduling and lifetime. Run the strict kit and published examples for
conformance changes. Verify changed models with the spec gate (LLP 0022).
