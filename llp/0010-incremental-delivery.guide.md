# LLP 0010: Incremental delivery

**Type:** Guide\
**Status:** Active\
**Systems:** Execution, Response, Transport\
**Related:** LLP 0004, LLP 0009, LLP 0012

## Intent and status

Enable `incrementalDelivery` when constructing the runtime (LLP 0017).
Keep pending work and source tracking within the active delivery.
Runner-started incremental work shares the originating deadline. Preserve
completed fields and finish expired work with path-bearing errors in the
executor. Encode results and apply masking at the runner boundary
(LLP 0018).
The `executeIncrementally` entry point runs against the resulting schema.
The runner encodes the wire formats clients consume. Incremental delivery stays opt-in under LLP 0000.
The ordinary schema omits the built-in incremental directives. Use the
contract below for the enabled profile. Supporting checks:
[incremental delivery notes](references.md#incremental-delivery),
[proposal index](references.md#implemented-proposals),
[GraphQL over HTTP index](references.md#http-section-index). LLPs cite that
draft as `HTTP §N.N`.

## Scope

- Enable the native directive definitions and incremental validation rules
  with the feature. Apply the shim's own `@defer` and `@stream` checks on
  every schema without enabling delivery or adding directive definitions.
  In both validators, retain fragment violations with their selection
  summaries (LLP 0008). Share walks only when root restrictions and
  guarded descent agree. Skip guarded subtrees below the root for this
  check. Report each offending directive once per operation in traversal
  order, including after an earlier operation fails.
- Execution: deferred fragments and streamed lists as plan units; early or
  late execution; inlining allowed.
- Payloads: decided, the current draft format only (no older `path` +
  `data`/`items` format), behind the flag: initial result, then payloads with `pending`, `incremental`
  (`id`, `subPath`, `data` or `items`, `errors`), `completed` (`id`,
  `errors`), `hasNext`, `extensions`.
- Import single-result serialization and the `multipart/mixed` and
  `text/event-stream` encoders from `@gqqql/runtime/response`. The stream
  encoders emit boundary framing and SSE `data:` events matching what
  urql's `fetchSource.ts` parses. The GraphQL over HTTP draft does not define
  either streaming format and warns that undescribed formats may conflict with
  future versions (HTTP §6.3); their implemented contracts are indexed in
  [the transport notes](references.md#graphql-over-http-and-related).
- Pass the initial execution result to `httpStatus` for the stream's HTTP
  status. The runner passes it after confirming the initial payload has
  data (LLP 0016).
- Cancellation: stopping the stream calls `return()` on source iterators and
  aborts pending work. For subscription sources, follow LLP 0018.

Import `IncrementalPayload`, `InitialIncrementalPayload` and
`SubsequentIncrementalPayload` from `@gqqql/execution`. Its initial
payload combines an `ExecutionResult` with `pending` and `hasNext: true`.
Request errors return before the stream opens.
Subsequent payloads carry `hasNext` and optional `pending`, `incremental`,
`completed`, and `extensions` fields. `encodeMultipart` includes the next
boundary delimiter in each emitted part so clients can decode it immediately,
even while the next payload is pending. `encodeIncrementalEventStream` emits UTF-8
`data:` events for an `AsyncIterable<IncrementalPayload>`. For a subscription's
`AsyncIterable<GraphQLResult>`, use `encodeSubscriptionEventStream` for the named
`next` and `complete` events (LLP 0016).
Hosts set the content type and use the same boundary as the multipart
encoder (default `-`).

## Execution and validation decisions

Expose the incremental directives on the enabled schema and omit them
from the ordinary transport view. Use incremental delivery for selected operations
with reachable `@defer` or `@stream` selections, including conditional directives and
fragment selections. Complete them inline for ordinary execution and for
hosts requesting `{ inline: true }`. Accept optional `maxPending` (non-negative safe integer or `Infinity`,
defaulting to `Infinity` for standalone execution) on `executeIncrementally`
and optional `flushWindowMs` (non-negative finite number, defaulting to
`undefined`) on both `executeIncrementally` and runner `incremental` settings.
Runners configure the pending-delivery ceiling through
`security.limits.maxPendingIncremental` (LLP 0018). Preserve ordinary
execution's validation default. Validate explicit `executeIncrementally`
requests by default and accept `validate: false` for prevalidated requests.

On enabled schemas accept asynchronous lists even without delivery
directives. Prefer the asynchronous iterator when a list offers both,
including nested arrays in projected output. Keep synchronous list
completion synchronous when its items complete synchronously.

Complete each subscription event in one result. Close its list cursors
on completion, failure, deadline or unsubscribe without replacing the
originating error. Preserve source order and per-event deadlines (LLP 0009
and LLP 0018). Keep loader scopes local to the event (LLP 0019).

A label is a string literal and unique within its document. Validation
rejects a variable label. Each `pending` entry repeats the label of its
directive, so the runner bounds label length for client-authored source
(LLP 0018). Standalone validation and execution leave it unbounded.

Root mutation and subscription selections disallow both directives. Nested subscription
directives must be disableable, including via `if: false` or a variable. See the
[delivery checks](references.md#incremental-delivery).

Isolate each deferred group or streamed batch in its own stage `Engine` so
configured loader caches remain scoped to each stage without leaking across
initial, deferred, or subsequent streamed payloads (LLP 0019). Apply ordinary
leaf coercion, null propagation and deadline checks, including the distinction
between item completion and publication. Schedule descendants in breadth
order. Serialize consumer reads. Do not start subsequent stages before the
consumer requests the first subsequent payload. Once subsequent delivery starts,
allow sibling deferred stages and streams to make progress
concurrently up to a bounded concurrency cap. A stream reads beside unsettled
and failed deferred fragments, because neither can invalidate it.

Drain contiguous synchronous stream items (such as arrays and synchronous
iterators) into multi-item `items` patches up to a bounded batch size (64 items
per patch) instead of emitting one item per payload. Attach `completed` to the
same payload when exhaustion, a non-null item failure, or a source failure is
already known, preserving any valid completed prefix items. Coalesce ready
`incremental` patches, newly discovered `pending` notices, and `completed`
entries that settle together into one `SubsequentIncrementalPayload`. Keep
newly discovered child work staged inside its owning stage until that stage
publishes, so child IDs are never announced before their parent data or when
their stage fails. Settle synchronous stages without waiting for
a later event-loop task.

While the consumer is busy between pulls (such as writing an earlier chunk to
an HTTP socket), schedule a cancellable host-turn lookahead via the shared
turn-scheduling primitive (`setImmediate`/`clearImmediate` with
`setTimeout`/`clearTimeout` fallback) so concurrent `@defer` branches and
bounded async `@stream` lookahead (up to the 64-item stream batch cap)
accumulate across event-loop ticks and flush together on the next pull with no
artificial delay. When `flushWindowMs` is configured (`0` for a host-turn yield
or a positive finite millisecond window), coalesce staggered async `@defer` and
`@stream` completions before flushing to the wire. Always flush immediately —
cancelling any open yield or flush timer — when no other pending work remains
unsettled, when a batch reaches its size bound, or on abort or deadline expiry.
Observe the caller's abort through a private dependent signal even when
another listener stops propagation. Cancellation must release blocked reads, cancel open flush and lookahead
timers without dangling handles, and release queued demand. Preserve the
delivery lifetime and abort reason of resolver signals, including signals
first accessed after stage detachment.

Dynamically inline over-budget `@defer` branches (and bounded-array `@stream`
fields) into the enclosing stage when active pending deliveries reach
`maxPending` (defaulting to `Infinity` in standalone execution and
`maxPendingIncremental` on open runners under LLP 0018), preserving non-null
error propagation and valid GraphQL responses. Do not blindly drain unbounded
non-array iterables inline when `maxPending` is exhausted; report an
engine-controlled `OPERATION_LIMIT_EXCEEDED` field error (kept unmasked on
default runners under LLP 0018) and close the cursor. Keep `@stream` directive
coercion and negative `initialCount` failures as engine-controlled input errors
so default masking preserves them alongside their field coordinate and path.
Coerce `@defer` arguments only when incremental delivery is enabled on the plan,
using the active schema's `@defer` definition (including `eventSchema` for
subscriptions, live request scalar/enum coercion inputs, and authored directive defaults
even when no arguments are supplied). Leave authored `@defer` partitions with non-builtin
argument definitions out of static operation recipes so request hooks always run live.
Validate explicit subscription execution requests (such as `createGraphQL().subscribe`
with `validate: true`) against the active `eventSchema` while keeping the stripped schema
for ordinary event execution; HTTP/SSE and WebSocket runners continue to validate
subscriptions against the stripped schema before invoking execution with `validate: false`
per LLP 0016.
Evaluate `@defer` on every applicable spread, including spreads targeting an already
visited fragment, and surface coercion failures at the enclosing execution boundary
rather than converting root `@defer` failures into pre-execution cost-admission errors.
Observe own `value` data-property native promises on parked stream reads as soon as
they settle without invoking accessors or consuming the read needed for the next pull,
while keeping deadline-abandoned late reads observed once when discarded.

Detached items receive the coerced arguments captured at the original field.
Rotate an active stream to the back of the pending queue after publishing a
non-terminal batch. Split fields that several fragments select as described in
[overlapping fragments](#overlapping-fragments). Inline nested mutation work to preserve serial root
completion.

Fixed selection partitions may be reused across requests through
bounded operation recipes (LLP 0009). Within one delivery, cache later-stage
partitions by scope and resolved concrete type. The initial stage checks
that cache before collecting directly. Resolver inspection can supply a
partition when no applicable defer is active at that level. Preserve stream
suppression on merged response keys. Keep inspection's directive-only
fragment bindings and its combined view of active defers out of this cache.
Request variables and arguments belong to that delivery. Reuse coerced arguments
only for the same field plan and binding. Keep positions, scheduled work
and ID announcements local to each stage.

A partition with no deferred groups returns the immediate result. Otherwise,
collect the response keys of the immediate fields in a set. Probe each deferred
group for response keys in selection order using operation bindings on unparameterized
named spreads, resolving built-in fragment and `@defer` guards (using lexical variable
lookup and preserving defaults on known variable omission) without throwing errors or
invoking custom-scalar coercion hooks before a stage starts. Skip a group only when
it has neither response keys nor nested `@defer` or parameterized fragment work whose
arguments fail, depend on custom hooks, or remain unresolved for live coercion inside
its owning stage.
On the first overlap, partition the full selection at that position by the
fragments that select each field ([overlapping fragments](#overlapping-fragments)), reusing
already-coerced non-builtin `@defer` outcomes for the same directive and lexical scope
so custom scalar hooks run at most once. During resolver selection inspection, treat
non-builtin `@defer` directives as potentially active without running scalar hooks.
When `maxPending` overflows a subset of rows in a batch, isolate inline collection
errors to the overflowing rows without nulling rows that already own pending stages.
Later stages reuse that partition within the delivery.

An error contained within a patch travels with that patch. A failure that
crosses a published boundary travels on the `completed` entry of the fragment or
stream it happened in, and drops the work staged beneath that unit. It never
reaches another pending ID: siblings at the same boundary keep running and
deliver their data, streams keep their cursors and published data stays
intact. Stream patches include the item index in
`subPath` so clients can place each patch in the announced list.

Finish each response path before announcing its ID. Share the readonly
path with the pending notice and construct descendant paths separately.
Keep the scheduler's IDs private.
Each stage owns its projected data and error containers. Resolver-owned
opaque scalar values and original causes retain their existing identity.

Each stage drains and detaches its engine before publication. Keep each
stage’s newly discovered work staged locally in registration order until that
stage publishes and check for live entries before announcing `pending` IDs. A
failed unit discards its own staged work and closes the iterators opened there,
without announcing any of it. Units in the same coalesced payload settle
independently, so their order in the batch does not affect the result.

Keep a lone announced defer in a single slot. Its completion releases its
reservation before child announcements, so a chain of synchronous defers
can reuse the slot. When a second item, a stream or the general scheduler
needs the ordered index, transfer the first defer into it before later work.
Keep the index for the rest of the delivery. This preserves the publication, batching,
coalescing, inlining and cancel transitions of
[the incremental schedule model](../packages/execution/tla/IncrementalSchedule.tla).

When a deadline ends staged delivery, complete announced IDs in ledger order.
Publish results that settled before expiry. Complete every other ID with its
own timeout errors, since a timeout stays within its unit like any other
failure. A nullable field that several IDs still wait for reports its timeout
once, with the first of them that delivers it. A non-null one fails each of
them, and each reports it. Fold unannounced children of a settled stage into
its patch. There a timed-out non-null field nulls its nearest nullable
position, and staged work at or below that position is skipped. Index those
positions only during the fold, with separate string and numeric segments, and
process each path in work proportional to its depth. Do not fold the children
of a fragment that owns overlap parts: a part can belong to a sibling too.
Announce them in the terminal payload and complete them there with their own
timeout errors.

Share `maxFieldErrors` across all stages of an incremental delivery, including
initial, deferred, streamed-item and stream-source field errors (LLP 0018).
Share the total field and item count and both nested list counters across these stages.
Restore list ancestry from numeric path segments for detached work. Charge
stream items once, including leaf items completed without an engine.
When any limit trips during the initial stage, abort the
delivery and return `{ data: null, errors: [OPERATION_LIMIT_EXCEEDED] }`
without opening a stream. When any limit trips after the initial
payload has been emitted, abort in-flight stage work, discard unpublished child
work and buffered stream items, close open cursors and complete all remaining
announced pending IDs with the safe `OPERATION_LIMIT_EXCEEDED` error and
`hasNext: false`.

The [differential profile fixtures](../bench/differential/__tests__/profiles.test.ts)
observe that GraphQL.js 17.1 uses implicit append for the contiguous
stream items in those fixtures. Its patches omit `subPath`. The native
and shim cases assert an explicit starting index `subPath: [startIndex]` for
each single- or multi-item stream patch, which urql's `makeFetchSource`
requires to place streamed items into the target list. The comparison
checks placement before joining adjacent items and accepts distinct
payload batching. The indexed delivery contract stays as described
above.

The [seeded delivery comparison](../bench/differential/__tests__/incremental.test.ts)
also verifies pending-ID lifetimes, nested groups, coalesced sibling patches,
multi-item stream patches, terminal errors and their containment, source rejection, and
return before or during a blocked pull. It checks native and shim frame
sequences against each other and applies the same authored data, error path
and completion expectations to the GraphQL.js 17.1 comparison where the
delivery contracts agree. Native and shim wait for consumer demand before
starting subsequent work, coalesce ready synchronous and settled concurrent
work, batch contiguous stream items with explicit starting `subPath` indices,
and combine final items with `completed`. Use the mixed-delivery model
and its defer and stream checks to verify suppressed children, batching, coalescing,
inlining and preservation of published data.

The [overlap comparison](../bench/differential/__tests__/incremental-overlap.test.ts)
runs [authored cases](../bench/differential/overlap-cases.ts) and generated
operations against the native API, the shim and GraphQL.js 17.1. It compares the
initial payload, the data and errors each fragment ends up with, and the order
in which fragments can complete. Authored cases compare exact error paths. A
generated fragment names a field that it selects and that had failed by then,
since either side may name another of several. It also counts resolver calls per response path.

Serialize concurrent pulls in both response encoders. Emit one frame per
payload and include the next multipart boundary with the current part.
Return must wake a blocked read and close its input.

The native stream's `return()` waits for the cleanup of every list source it
closed and then reports the first failure, also after an abort. It does not wait
for a source that has yet to open. Cleanup failures cannot replace the
originating field error. The runner and the end of an encoded response do not wait
for cleanup (LLP 0018). The framing
iterator keeps one active input read.

Check list nullability before opening a cursor.
Iterator callability is still checked on resolver data. Directive activation,
non-negative initial count, stage eligibility, iterator exhaustion and
position liveness govern which items can be published. Cancellation and
boundary invalidation also apply after an asynchronous read.

Tie pending list reads to their response positions. Close the cursor
when a nullable ancestor fails, the operation expires or execution is
cancelled. Transfer ownership to the delivery only when a stream detaches.
Index detached cursors by nullable ancestor within a stage. Remove registrations before closing a source.

Keep the known length of an ordinary array through lazy item adaptation.
A stream reads array entries on demand, so an entry can reject before
its read or after the cursor closes. Creating a cursor over an array
with any iterator attaches a no-op rejection handler to the
same-realm native promises stored in own indexed data properties.
Read accessors only on demand. The read still subscribes through
ordinary completion and reports the rejection as a field error on its
patch. Other thenables are subscribed only when read. An item that
arrives after its list position died, its deadline won or the delivery
closed is a
discarded value under
[LLP 0009](0009-execution.guide.md#discarded-resolver-values).

Close the response encoders’ own iterators with `return()`. Caller-supplied
async iterables may omit that method. Stream completion and cancellation
remain separate states even when the wrapper always has a close method.

## Overlapping fragments

A deferred fragment can select a field that its parent or another fragment
also selects. Follow the incremental delivery draft: deliver each field once,
as early as any of its selections allows, and keep every other field deferred.

At each position, record which fragments select each response key. A field
selected outside every fragment belongs to the current stage. A fragment nested
in another that selects the same field adds nothing, so drop it from the set.
Group the remaining fields by their exact set of fragments. Each group becomes
one part, which runs once in its own stage against the object the parent
already resolved. No resolver runs twice for one response path.

When a named fragment is reached both inside and outside a deferred fragment,
the outer selection already covers its nested `@defer`. Announce that fragment
once, provided both spreads pass equal argument values. GraphQL.js 17.1
announces it for each spread. Compare lists and input objects by content along
their declared types, and every other value with `Object.is`, so custom scalar
values stay opaque (LLP 0017). Reached through two unrelated fragments, it is
announced under each, so that neither parent's failure drops it for the other.
The surviving one keeps all its fields. GraphQL.js 17.1 leaves out those that
it selects through a further named fragment.

Merge the selections of a composite field before running it, and remember which
fragment each of its selection sets came from. The same split then applies to
its children. A subfield that only one fragment selects waits for that
fragment, even beneath a shared object. Parts found beneath a shared object
start after that object settles. A list that a deferred fragment selects too is
merged the same way, so it ignores its `@stream` and arrives whole.

Each announced fragment owns the parts it selects. It completes when all of
them have settled, whatever the state of unrelated slow fields. Its `completed`
entry travels with every one of its parts that no earlier fragment delivered,
using `subPath` for parts below the fragment's own path. A
fragment whose parts were all delivered already is never announced, and its
children take its place. Announce nested fragments once their parent succeeds
and drop them if it fails.

A non-null failure in a part fails every fragment that selects it, and nothing
else. A failed fragment completes at once with the errors of the parts that
failed it. A shared part's other errors travel with the fragment that delivers
it. Cancel one of its parts
only when no other live fragment selects it. Report a failed fragment argument
or directive on the fragment that contains it, and keep that outcome instead of
coercing again. When a shared part reveals a fragment nested in a failed one,
return its reservation at once.

A failed stream drops the work staged beneath it. Keep the fragments that split
an overlap at an item the stream still delivers, because without the split
their fields would have arrived inside that item. Settle which records survive
when their stage finishes. Cancelling a cursor afterwards never removes one.

Each running part counts as one stage against the concurrency cap. Once a
fragment starts, launch its remaining parts, including those found later, as
any stage frees a slot and without waiting for another pull. Count unsettled
parts per fragment instead of rescanning them.

Keep the work proportional to the operation however deep the overlap goes.
Test fragment ancestry through skip links, remember enclosing fragments at each
position and scope that a lookup passes. Give a part's stage a chain of the keys
leading to its position, share that chain between parts beneath the same
positions, and build whole response paths only for what is delivered or read.
Check whether a position is alive only after its engine has recorded an error or
a missed deadline.

Records of one batch share a part when they have the same group and the same
owners, which keeps batch resolvers and loaders batched. A fragment deferred
around a list has one owner for all its rows. One deferred in each row has an
owner per row, as without overlap, so its deferred fields run in a batch of
their own for every row. Within a delivery, reuse one merged scope for equal
selection sets, variables and owning fragments, so that aliases, list items and
concrete types batch their children together, and coerce the custom directive
arguments in such a scope once. Drop a selection set from it that an enclosing
fragment selects too, and use the ordinary scope once no fragment adds anything.
Identify a fragment only by its enclosing fragment and its number among the
fragments found at the position, never by its directive or label. Number those
that share an object first and skip numbers that the position already refers to.
Aliases that defer different fragments can still get different numbers, which
costs them a separate batch.

Reserve a pending ID when a fragment first gets a part, so one that adds nothing
never takes a place from other work. Return an unannounced fragment's
reservation once others delivered its parts or their records are gone. Look for
such records only when a reservation fails, visit only what lies beneath the
nulled positions, and count what the record needs after that. Reserve all IDs
that a record needs together. If they exceed `maxPending`, collect the fragments
that hold none inline at that record, each into its nearest enclosing fragment
that holds one or else into the parent result, and leave the others alone. Also
collect a position inline beyond 64 selecting scopes, counting the enclosing
one, which bounds the partitioning work. An inlined position keeps the merged
field semantics and announces nothing. Collect it once per request for all
records with the same enclosing fragments.

Drop a stage's lookups of fragments and nulled positions when the stage ends,
and a part's records, data, owners and paths once it is published or cancelled.
A part keeps the paths of the stage that revealed it, never its engine, which
still holds the errors it reported. The key chain refers to no engine or
response row either, so a resolver that keeps its path does not keep the
request. A fragment keeps its undelivered parts only and derives its path from
one of them. Once it completes, drop its errors, and drop its links to nested
fragments once they are announced, so an unfinished one does not keep its
finished siblings. Work that is still open must not keep the records or response
rows of finished fragments in memory, beyond the response lists on the way to
its own position. A part's resolver that never settles must not keep any after
cancellation.

Take this path only after probing finds a shared response key. Operations
without overlaps keep the single-stage path and their recipes. Leave
overlapping partitions out of static recipes, since fragment identity belongs
to a delivery (LLP 0009).

A fragment that contains only nested `@defer` fragments, with no overlap, is
announced and completed with empty data. GraphQL.js announces the nested fragments
directly. Both satisfy the draft.

## Verification and completion

- `pnpm --filter ./verification run models` checks the mixed-delivery model and isolated
  mutants for nested and multiple deferred fragments and streams under
  nulled parents. See the [model bounds](../packages/execution/tla/README.md).
- `pnpm --filter ./verification run models Incremental` checks the
  pinned graphql-tla defer and stream properties directly, plus the
  [incremental lifecycle model](../packages/execution/tla/IncrementalLifecycle.tla)
  for contained failures, cancelled in-flight stream reads, lookahead fatal
  propagation, deadline folding, flush-window release and pre-/post-initial
  execution limit termination, and the
  [overlap model](../packages/execution/tla/IncrementalOverlap.tla) for fields
  shared between fragments. The pinned kit has no
  incremental operation protocol.
- `pnpm --filter ./verification run models StreamBatch` checks
  [bounded stream batch boundaries](../packages/execution/tla/StreamBatch.tla)
  for `objectLoaders` non-null enforcement, prefix isolation and immediate
  suffix cancellation.
- `pnpm run test` checks runtime demand, payloads, errors and cancellation,
  and that [urql parses both encoders](../packages/runtime/src/__tests__/response.test.ts).
