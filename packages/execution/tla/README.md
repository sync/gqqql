# Execution models

These TLA+ models check which results the [executor](../README.md) can publish
when fields finish out of order, work is cancelled or a client asks for
another payload.

To check what happens when a client stops reading while the next item is
on its way, run this from the repository root after [installation](../../../verification/README.md#setup).

```sh
pnpm --filter ./verification run models Cancel
```

Replace `Cancel` with a name below to select another model. The
[model runner](../../../llp/0022-gqqql-verification.guide.md#model-runner)
also checks each mutant, a version with one deliberate fault. The named
property has to catch the fault and the other properties have to pass.

| Filter | Question |
| --- | --- |
| [Breadth](#scheduling-fields) | Which ready fields can run together? |
| [LoaderScope](#sharing-a-loader) | Can two positions share a lookup and still receive different projections? |
| [Cancel](#cancellation) | Who gets an abort signal and who closes the iterator? |
| [AsyncCursor](#async-list-cursors) | Does an async list finish without hanging after item or child non-null failure? |
| [BatchSignals](#batch-resolver-signals) | When do per-row and shared batch resolver signals abort or unregister? |
| [EngineWaveBatch](#engine-wave-and-batch-fallback) | Do overflow-heap waves, object-array fallback, `objectLoaders` and sibling cancellation respect depth order, deduplication and signal lifetimes? |
| [DeliveryDeadline](#delivery-deadlines) | Where does a timeout appear if the deadline passes during a list read? |
| [SubscriptionSource](#subscription-events) | Who owns a source that resolves after abort? |
| [SubscriptionOverlap](#subscription-events) | Can a later event finish first? |
| [Incremental](#incremental-delivery) | Which patches can follow a failed parent? |
| [IncrementalLifecycle](#incremental-lifecycle-and-batch-boundaries) | How do contained failures, cancelled stream reads, lookahead errors, flush windows, timeouts and `maxFieldErrors` interact? |
| [IncrementalPublish](#incremental-lifecycle-and-batch-boundaries) | How do nested `@defer`/`@stream` coalescing, `maxPendingIncremental` dynamic inlining, contained failures and delivery deadline folding interact? |
| [IncrementalOverlap](#overlapping-fragments) | When does a field that several deferred fragments select run, arrive and get cancelled? |
| [StreamBatch](#incremental-lifecycle-and-batch-boundaries) | When a non-null batched stream item fails, which prefix survives and which suffix cancels? |
| [FieldPolicyGrouping](#cost-grouping) | Does grouped field-policy cost evaluation match naive per-type traversal across derived groups, narrowed return types and the derived-group cap? |

## Scheduling fields

[BreadthSchedule](BreadthSchedule.tla) dispatches all ready jobs for one
field plan at the shallowest ready depth. A deeper job can start while a
shallower resolver awaits a result. [Breadth](Breadth.tla) interleaves
dispatches and settlements for two parents with one child each and an
independent sibling.

[BreadthCursor](BreadthCursor.tla) compares the singleton shortcut with
queued child dispatch for three ordered fields. Each field completes a
scalar, yields a distinct child group or requests a lazy scalar. Check
the depth frontier, loader flush and child order separately. The
[execution tests](../src/__tests__/operation-recipe.test.ts) run the same
27 combinations on fresh and reused documents.

[BreadthDefault](BreadthDefault.tla) separates reading a property from
publishing its value. A pure synchronous read can happen early. Publication
waits for the field's turn. If the first error nulls the list, later
fields can't write below it or replace that error.

[BreadthConformance](BreadthConformance.tla) runs the scheduler against
the pinned execution fixtures. A plan follows response keys and concrete
types across list indices. List items add a level to the completion path.
Mutation roots wait for earlier roots to complete. Nulling a subtree drops
queued jobs and permits the scheduler to discard running jobs there.

The fixtures vary list lengths up to two items, concrete types, nulls,
errors and, where enabled, malformed outcomes. The model uses symbolic
scalar values. It shares field collection and completion with `Reference.tla`
and checks the response against `GraphQLResponse`, including eventual
publication under weak fairness (a continuously enabled action eventually
runs). This checks scheduling and error accumulation. It leaves JavaScript
microtask timing, record allocation and resolver values to tests.

## Sharing a loader

[LoaderScope](LoaderScope.tla) follows two keys across three response
positions. Two positions request the same key with different projections.
For example, one field might need a user's name and the other their email.
The second can join before dispatch or while the shared lookup is pending.
Cancelling one position leaves the request alive for the other.

The model allows two batches in each of two cache lifetimes. It checks
key deduplication, result order, per-position projection, object expansion
and delivery of individual and whole-batch errors. Only successes can enter
the cache. Cancelled and expired positions can't receive writes. If the last
live position settles while abandoned rows are pending, the shared signal
aborts.

The [eight scenarios](oracle.checks.mjs) reuse one context across lifetimes
to expose accidental sharing across mutation roots, deferred or streamed
deliveries and subscription events. Serial roots wait for descendants.
The next batch waits for pending keys, so overlapping batches at different
depths are outside this model. Missing rows, throwing projections, scalar
conversion, module formats and multiple loaders need separate tests.
See [loader execution](../../../llp/0019-code-first-builder.guide.md).

## Cancellation

[Cancel](cancel.ts) follows one subtree, a sibling and a source iterator.
Abandoning the subtree signals just that subtree. Aborting the request
signals both. Stopping calls `return()` once if the source hasn't ended.
If a pending pull finishes after cancellation, its value is discarded
even when `return()` is still pending.

The model treats the synchronous work after a live pull as one step.
Cancellation can win before that step. The model allows one
pull and excludes pull failures, rejected returns and repeated iteration.

## Async list cursors

[AsyncCursor](AsyncCursor.tla) follows an asynchronous list cursor across up to
four pulls, with direct non-null item failures, synchronous and asynchronous
child-wave non-null failures, active ticket tracking and microtask drain
handoff. Each settled pull deletes its cursor ticket, enqueues any child work,
and requests a drain so queued child waves run instead of pulling unboundedly.

The model checks that cursor `return()` runs at most once (and never on natural
exhaustion), pruned pulls never process late items, dead lists stop issuing
pulls, a failing queued child wave bounds further pulls before pruning the
active cursor ticket, completion occurs only with no open cursor or active
tickets, and every path eventually completes under weak fairness (catching a
pruned ticket that forgets to schedule a drain).

## Batch resolver signals

[BatchSignals](BatchSignals.tla) checks per-row and shared abort signal
lifecycles in `resolveBatch` over three rows across two nullable parents (rows
1 and 2 under parent 1, row 3 under parent 2), with mixed synchronous success,
synchronous non-null failure and pending-promise outcomes.

The model checks that per-row signals stay live while their entry promises are
pending, abort when their nullable parent cancels or the request disconnects,
and unregister cleanly on normal settlement; that the shared batch signal
narrows to remaining pending rows after synchronous siblings finish, aborts as
soon as all remaining pending rows are dead (including synchronously inside the
batch loop or after a live pending sibling settles), stays live while any
pending row is alive, and unregisters without aborting when all rows settle
live.

## Delivery deadlines

[DeliveryDeadline](delivery-deadline.ts) follows one incremental delivery
or subscription event over three clock ticks. It covers expiry before work
starts, after a field completes and before publication.

A list has two entries. Reading the second can succeed, throw or reject,
and time can run out during the read or before the item enters execution.
A failure before expiry remains an iterator error. At expiry, the timeout
belongs to the list. List nullability determines how far the null travels,
regardless of item nullability.

The first item can still have queued children or pending lazy values and
promises. The model checks that the executor discards those descendants
before collecting other timeouts. It preserves previously recorded child
timeouts and unrelated sibling errors even if the list failure reaches
the root. The cases vary ordinary and loadable items and cover the shared
path for abstract types and object iterables. Actual getters, iterator
methods and concrete type resolution are outside the model.

## Subscription events

[SubscriptionSource](subscription-source.ts) starts with one pending split
source and one watcher. Abort can precede or follow success or failure.
Publication and the start of late disposal are atomic. The invariants hold
even while the resolver or cleanup remains pending. Cleanup resolution and
rejection have the same effect. Counts exclude calls made by the host
after handoff. The model assumes an iterable with a callable return method.

[SubscriptionOverlap](subscription-overlap.ts) permits one outstanding
pull and two concurrent events. Either event can finish first. Each has a
distinct result so the comparison can detect mixed data as well as replies
sent out of source order.

Unsubscribing cancels both active executions. A late pull can't start
another event, and buffered or late results can't reach the client.
The model excludes source errors, natural termination and backpressure
beyond two events. [Cancel](#cancellation) covers iterator cleanup.

## Incremental delivery

[IncrementalSchedule](IncrementalSchedule.tla) models batched, coalesced,
concurrent, and dynamically inlined staged execution. Initial delivery waits
for demand before starting subsequent work. Once subsequent delivery starts, multiple queued stages can run and settle
concurrently (including between pulls in the isolated oracle harnesses),
stream stages can buffer contiguous items and combine final items with
completion in one payload, and publication coalesces all currently ready units
into one payload. A nullable item can produce a null and an error. If a whole unit fails, its error travels on `completed`,
unpublished fields for that unit disappear, and earlier data stays intact.

The mixed case has two sibling deferred fragments, a nested fragment and
two streams, one under the initial result and one under a deferred fragment.
Each stream has at most one additional non-null item. A failed parent can
suppress both nested units, while a failed nullable list suppresses only
its own stream. The model checks that child work enters the queue with
its announcement and only for a live parent, that streamed items are never
duplicated, and that independent units can run concurrently and coalesce or
finish in either order.

The pinned comparison kit has no incremental delivery protocol.
[IncrementalDefer](IncrementalDefer.tla) and
[IncrementalStream](IncrementalStream.tla) apply the upstream safety and
temporal properties directly to observations from this scheduler. The
defer case explores both honored and dynamically inlined fragments (including
inlined non-null root failures), concurrent sibling execution, and coalesced
payloads. The stream cases allow one initial and up to two additional items,
multi-item batched patches, combined final-item and completion payloads, both
item nullabilities, cancellation, source cleanup, early exhaustion, initial
null propagation and later errors.

The upstream `Stream` and `Defer` models permit speculative pulls, batched
deliveries, concurrent execution and dynamic inlining, so the comparison
checks observable properties without requiring identical steps. Eventual
completion assumes a client that keeps reading and stages that settle. The
models omit hung sources, cancellation in the mixed case, resolver calls
within a stage and transport encoding. See
[incremental delivery](../../../llp/0010-incremental-delivery.guide.md).

## Incremental lifecycle and batch boundaries

[IncrementalLifecycle](IncrementalLifecycle.tla) checks the cross-unit
lifecycle invariants of `IncrementalDelivery` from the initial stage through a
sibling `@defer` and `@stream` sharing a nullable parent plus an unrelated
`@defer` that keeps the delivery open. It explores between-pulls
lookahead, `flushWindowMs` arming, consumer `return()`, operation deadlines and
termination on `maxFieldErrors`, `maxNestedListExpansion` or
`maxResponseNodes`. The
`fieldErrorLimit` flag represents their common terminal state. The model checks
that a settled `@stream` keeps its outcome beside a failed `@defer`, an
in-flight read settling after cancellation never runs item resolvers, fatal rejections during
between-pulls lookahead are stored and delivered (or cleared on `return()`),
deadline expiry preserves already-completed zero-item or source-errored
streams, unannounced staged children of settled live parents are folded on
timeout while children of a failed stream batch are never folded, flush windows
release immediately on completion, failure, deadline or abort, a
pre-initial limit trip returns without opening a stream, and a
post-initial limit trip cancels flush timers, cursors and in-flight
stages, emits no further patches or child announcements, and completes all
remaining announced pending IDs with `hasNext: false`.

[IncrementalPublish](IncrementalPublish.tla) checks nested `@defer`/`@stream`
coalescing, `maxPendingIncremental` dynamic inlining (`cap` in `{1, 2, 4}` for
bounded and unbounded streams), failures of a parent, sibling or child, alone
or coalesced with the units beside them, and delivery deadline expiry during nested
publication. It checks that reserved and announced pending counts stay within
`maxPendingIncremental`, reservations stay balanced and return to zero on
completion, overflow defers and bounded streams inline while unbounded overflow
streams fail with `OPERATION_LIMIT_EXCEEDED`, staged children remain hidden
until their parent publishes and are never announced after their parent fails,
every unit that settled is delivered whatever fails beside it, deadline expiry folds staged
children of settled parents instead of announcing or dropping them, stream
cursors close on every exit path, and delivery finishes under weak fairness.

[StreamBatch](StreamBatch.tla) checks bounded three-item stream batches in
`Engine.runItems` for both non-null (`[Item!]`) and nullable (`[Item]`) item
types. Each item can run an ordinary resolver or an `objectLoader` that
resolves to `null`. The model checks that a non-null batch treats an
`objectLoader` `null` as a non-null failure, preserves earlier prefix items and
their signals, immediately aborts and cancels all suffix items without waiting
for them to resolve before finishing the batch, and discards staged nested work
when a non-null item failure terminates the batch.

## Overlapping fragments

[IncrementalOverlap](IncrementalOverlap.tla) checks fields that several deferred
fragments select. F and G are siblings and N is nested in F. Each can have fields
of its own, F shares fields with G, and G shares fields with N. Every
combination of absent parts is explored, along with each order of starts,
settlements, failures and completions. The model checks that a shared part runs once and arrives once, a
completed fragment has all its fields, a failure cancels only work that no live
fragment selects, and N stays hidden until F completes. N is never announced if
nothing is left for it to deliver. Under weak fairness every fragment settles.
Parts nested in shared objects, batching, `maxPending` and deadlines are left to
the execution suites.

## Cost grouping

[FieldPolicyGrouping](FieldPolicyGrouping.tla) checks grouped abstract
field-policy cost evaluation against per-type summation over three concrete
types (`T1`, `T2`, `T3`) with variable child signatures, parent multiplier
propagation, narrowed return targets and derived-group cap overflow. It checks
that shared parent sizes propagate through derived child groups, narrowed
return slices keep their concrete targets, cap overflow evaluates per type and
unmerged type slices match per-type summation.

## Engine wave and batch fallback

[EngineWaveBatch](EngineWaveBatch.tla) checks wave and overflow-heap dispatch
ordering (shallow depth 2 vs overflow min-heap depths 34 and 36),
`completeObjectArray` / `completeDirectObjectBatch` fallback from column
batches to ordinary completion on async and non-null failing elements,
`objectLoaders` key deduplication and wave-boundary flushing, sibling non-null
cancellation and request aborts. It checks that shallow waves and pending
loader flushes precede deeper overflow waves, overflow depths pop in min-heap
order, fallback preserves non-null failure bubbling, loader signals abort on
cancellation and unregister cleanly on live settlement, queued child waves do
not write below a nulled parent, independent siblings survive `branchA`
cancellation, and fair execution always finishes.
