# LLP 0013: Benchmark harness

**Type:** Guide\
**Status:** Active\
**Systems:** Bench\
**Related:** LLP 0001, LLP 0005, LLP 0009, LLP 0011, LLP 0015, LLP 0016

## Workloads

Set `maxResponseNodes` and both `maxNestedListExpansion` limits to `Infinity` for ordinary
benchmark workloads. Keep policy probes separate. Choose production defaults
independently of benchmark fixture sizes.

Keep a small maintained core in the [benchmark workspace](../bench/package.json):
parser/printer comparisons, synchronous/asynchronous and per-object/batch
execution, and the direct/HTTP GraphQL.js scoreboard. These cover fresh and
repeated text, small/wide operations, deep/flat data, callbacks, custom scalars
and staged delivery. Preserve authored output checks before timing. LLP 0005
sets the measurement requirements. Keep correctness corpora and negative
controls in `bench/differential/` under LLP 0004; workspace-built consumer probes remain
under `bench/compat/` under LLP 0011. Neither is disposable timing scaffolding.

The schema matrix measures construction and extension from prepared SDL, shim introspection
and full or filtered validation over interface implementations with argument and
directive checks. The document validation matrix covers shared fragment tails
with and without variables, wide argument and leaf sets, default, full and
partial configured rule lists, and completed checks on copied or extended shim rule lists. Prepare
schemas and documents outside those clocks. Execution varies abstract type
distribution and sibling counts for nested deferred groups. Compare 192
root aliases with and without a repeated key. Measure list coercion separately
using a prepared literal and 192 supplied variables. The runtime matrix
covers decoded, Fetch and WebSocket operations with repeated or rotating
sources, phase and operation observers, output hooks and additional rules.
Compare a decoded batch of twenty promise-returning fields with a caller
signal and synchronous context creation, with and without operation deadlines.
Assert the transformed custom scalar output before timing its hook. Time registration
of a multi-operation trusted document separately from serving requests.
For eight single-query documents, compare registration alone and registration
plus the first request for each ID with the default FIFO and `parseCache: false`.
The parser/printer matrix includes multiline block values.

The core replaces overlapping tuning matrices, cold-start/stage attribution,
recording wrappers and bespoke profiler drivers. Use the maintained fixtures
for a new investigation rather than restoring a general matrix dispatcher.
Tie-breaker: maintainability after correctness and representative performance
coverage are preserved.

For response-record changes, measure Wide and both Flat 50,000 rows. Defaults
exercise projection; callbacks exercise breadth completion. Check prototypes
and descriptors separately from response hashes. Use `deep-narrow` for a
concrete callback chain and the tree-in-list row for broad/deep completion.

For singleton cursor changes, compare `deep-narrow` with `deep-narrow-observed`
using the [direct driver](../bench/scoreboard-direct.mjs). Both check the same
authored response. The observed row reads each rich callback's full response path
and retains views in a bounded ring. Compare paths against the authored chain
after timing, and check that the retained views are distinct and still yield
the expected paths. The loader core driver includes Deep 18 default and plain
dispatch controls.

For argument binding and shim adaptation changes, run the direct
`mixed-192` and `flat50000-callbacks` fixtures in both `hot` and `cold`
modes. The first uses 192 aliases with shared input objects, per-alias
variables, mixed lists and defaults. The second calls two argumentless
scalar resolvers on each of 50,000 rows. Keep callback metadata and
writable argument records available even if these resolvers ignore them.

Run `pnpm run bench execution.selection` for the native resolver selection
workload. Compare plain, rich and batch dispatch without inspection, then
one and sixteen nested lookups on a single factory result, and iteration
with a nested lookup across two aliases. Separate warm
execution from parsing and executing fresh documents. Exercise unused
selection metadata on variable-controlled child fields and on a list of
eight objects to include ordinary collection and multi-row dispatch.
Check the same authored response before timing each variant.

Run `pnpm run bench reuse.bench.ts` for the reuse matrix. Compare fresh
parse and execution, the first two calls together under each grammar, and repeated execution.
Include equivalent and alternating selectors, sibling-only features,
literal projection, built-in arguments with an unrelated scalar, host
caches and completed versus interrupted visitors. Check shim fallback
bindings, validation modes and zero, sparse and over-budget live scalar
occurrences. Exercise both grammars, alternating inclusion, an eligible
operation after its sibling fails admission, and timed and untimed staged
delivery. Before timing, check both alternating results, callback counts,
scalar order and merged-node identity on each measured runner. Include a
separate repeated ineligible operation to isolate failed admission.

## Shim performance parity gate

Run the short matrix and shim scoreboard before a milestone push (LLP 0001).
For harness changes start with a clean checkout and the default temporary
directory. Require the staged driver and Mercurius to resolve the same
GraphQL entry after each move.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run bench
scoreboard_dir=$(mktemp -d)
pnpm --filter ./bench run parity "$scoreboard_dir/gqqql-scoreboard.json"
```

[The gate](../bench/scoreboard-gate.mjs) compares workspace-built direct and HTTP
execution with GraphQL.js 17.1 in independent, mirrored processes. Every hot/fresh direct and
HTTP row requires parity in both orders. It checks authored responses, equal
hashes and HTTP document-cache activity: 16 direct rows and 14 HTTP rows,
including nested defer in direct execution. Use default timings for the gate
(direct: 250 ms hot / 400 ms cold warmup and three 200 ms laps; HTTP: 1 s warmup
and 2 s measurement with batched per-engine cache audits); smoke timings do not
establish parity.

Compatibility preparation accepts an explicit empty destination through
`--destination`; the gate supplies it directly instead of parsing diagnostic
output. The shared fixture staging helper owns the probe and HTTP driver assets.
Keep both installed arms and the active HTTP path under one temporary
parent. Rename between siblings to preserve relative workspace links.
Remove the parity directory on exit. For manual inspection, prepare a separate
fixture with `compat --destination`. `--prepare-mercurius` installs only the
Mercurius HTTP scoreboard dependencies rather than the full consumer compatibility
set. Install external consumer dependencies with `graphql` linked to the built workspace shim
or the pinned stock package. The native runtime links to its built workspace
package; neither arm packs or installs gqqql tarballs. Build the workspace
first. Shared output serialization, equality and hashing helpers run only in
preflight/reporting; direct and HTTP timed loops stay independent.

Stage each HTTP arm at the same temporary path with default V8 heap settings.
Do not add quiet-host waits, CPU preflights or unrelated-CPU discards around
mirrored measurements or gate confirmations. Report uncertainty directly.

## Timing boundaries

After building, run `node bench/enum-values.mjs disabled`, then repeat with
`identity` and `mapped` in independent processes and reverse the order.
Compare the decoded runner on a plain scalar, property projection with
and without enums, and a mixed literal and variable in a nested filter.
Use one repeated source and a rotation of 512 sources. Append `execute`
to measure synchronous standalone execution on a parsed document and
include `compiled` alongside `mapped` to isolate mapping setup. Each row
reports nanoseconds per call over 50 windows after warmup and throughput
from the total operations and elapsed time across all windows. Profile allocation
and GC separately with `node --expose-gc --trace-gc-nvp` and the same driver.

Run `node bench/linear-scans.mjs` from a built checkout with an optional
row-name regular expression. Use `GQQQL_SCAN_CHECK=1` for untimed assertions.
Set `GQQQL_SCAN_WINDOWS` and `GQQQL_SCAN_MS` identically across revisions.
The samples are nanoseconds per call averaged over each window. Prepare fresh
documents and prime recipe admission outside that window. Measure parsing
and cached reuse separately. Use the `'^defaults/'` filter to compare
explicit inputs and prepared shim defaults over one and 128 parents.
Keep the list length fixed and read the final item in the resolver.
The timeout suite uses the same staged inputs
for empty, disjoint and overlapping invalidations and ordinary completion.

[Direct scoreboard](../bench/scoreboard-direct.mjs) fresh rows charge parsing,
validation and execution for new text; JIT rows also charge compilation. Hot
rows reuse parsed/validated documents; native hot execution may reuse eligible
structural plans, while JIT hot execution reuses compiled operations. Ordinary
direct timing excludes serialization. Nested defer drains and normalizes
patches. Keep fresh and reused phases distinct. Warm fresh rows with new text
throughout the longer warm-up window. For rotating runner benchmarks, warm
each transport through at least two complete source rotations before sampling.
Investigate small differences in alternating process orders (ABBA and BAAB)
before attributing them to the engine. Check warm-up and compare equal work.

[HTTP](../bench/scoreboard-http.mjs) includes encoding and the host
boundary, reporting throughput and p99. Workspace shim/stock use Mercurius's
parsed/validated document cache. Native HTTP uses the bounded FIFO and eligible
validation/plan reuse. Include native cached and uncached controls when
investigating FIFO costs; report the stock Mercurius JIT arm separately.
Use higher-is-better units; label `1000 / latencyMs` as an ops/s equivalent.
The synthetic deep-tree HTTP fixture sets its depth, list-depth and
self-reference limits to 64; ordinary runtime security defaults still apply
to every other fixture.

For runner instrumentation, compare the same decoded requests with and
without an observer. Separate registration, first use, validation hits,
recipe admission and warm execution. Include unique text, disabled caching,
a host cache and trusted IDs. Check that timing observes the selected
operation and does not build a second plan.

For recipe retention changes, compare unique source, a seeded pool larger
than 256 and repeated text warmed through admission; sample retained heap
before/after collection and admission (LLP 0009). Do not infer allocation
savings from constructor counts alone.

## Recording and profiling

Keep Vitest timings together as `bench/<area>.bench.ts`. Add a topic for a
focused suite such as `bench/validation.merge.bench.ts`. Share workloads and
preflight checks through adjacent helper modules. Run `pnpm run bench` from
the root for the short matrix or `pnpm run bench validation.merge` for one
suite. The root Vitest configuration runs timing files serially and keeps
the differential correctness suites in unit mode (LLP 0001).
`GQQQL_BENCH_FULL=1` selects longer samples (250 ms time, 100 ms warmup, 20
minimum iterations, 5 warmup iterations). Execution depth chains sample
representative depths (1, 4, 8, 12 and 18) and keep `graphql-jit` compilation
timing on the synchronous path while timing precompiled `graphql-jit` and both
GraphQL.js baselines in synchronous and asynchronous modes. `direct` exposes the built
scoreboard driver; for example:

```sh
pnpm --filter ./bench run direct hello shim cold
pnpm --filter ./bench run direct hello stock cold
```

Use independent process orders for recorded comparisons. Verify resolved ESM
and CommonJS artifacts and matching inputs/results; keep generated timing,
CPU/heap profiles and charts outside the checkout. Node's built-in CPU/heap
profilers can wrap the direct driver without a separate profiling framework.
Profile the emitted projector chunk rather than Vitest's source transform
when investigating projection or recipe module layout (LLP 0009).

Run `pnpm run bench execution.bench.ts -t "prepared response width"` to
measure the [response record allocation choice](0009-execution.guide.md#result-representation)
at 19 and 20 keys. Compare narrower and wider rows for plain fields, nested
object columns and projected property reads. Preflight ordered results and
check that only the cases with an asynchronous root suspend.

Run `pnpm run bench execution.bench.ts -t "prepared fields after a pending root"`
to measure queued dispatch after the root suspends. Compare one and twenty
records with merged selections, ordinary property reads and a field with a
variable argument. Preflight the result and asynchronous settlement.

Run `pnpm run bench execution.bench.ts -t "pending field columns"` to compare
four asynchronous fields across small lists, the eight-row grouping threshold,
and the 63/64 boundary. Check sparse columns with only the first row pending
alongside dense columns. Use the deadline list tests for partial cancellation
and nested suspension order. Run the same command with `-t "scalar columns"`
for four aliases of an object-valued custom scalar across 64 rows. Preflight
the decoded values and synchronous settlement before timing.

## Security policy comparisons

Run `node bench/operation-cost.mjs` after building to compare a ceiling of
2048 with infinity on the same decoded queries and synchronous plain
resolvers. Keep query deadlines and response limits enabled. Check both
inclusion branches and size bindings before timing. Pass a row name
regular expression followed by `first`, `hit`, `admission` or `warm` to separate
fresh text, first validation hit, fourth request (recipe construction) and
repeated requests.
For example, use `node bench/operation-cost.mjs 'wide|conditional' admission`.
Set `GQQQL_SECURITY_LAYERS=1` and select `'interface|abstractFanout'` to
compare fixed interface selections sharing a concrete child with wide
conditional selections that exceed the budget when expanded across all types.
Keep preparation outside the timed window for admission. Each JSON line
reports elapsed and CPU microseconds per call for one window. Pair by
row and window index, with arm zero unlimited and arm one finite. Set
`GQQQL_COST_WINDOWS` to change the number of alternating pairs. Set
`GQQQL_COST_QUERY_MS=Infinity` to isolate clock overhead. Run separately
with `node --expose-gc --trace-gc-nvp` for allocation between forced
collections. Exclude forced pauses and keep that run out of latency samples.

Set `GQQQL_SECURITY_LAYERS=1` for additional rows. The oversize, nestedPages
and unusedPage rows compare the same cost ceilings. The timedInt, timedMeta
and timedEmpty rows compare unlimited and finite query deadlines with cost
disabled. The mutationTimer row changes only the mutation deadline while
running an untimed query. The introspectionOnly row enables just the
introspection expansion budget with no total or application limit. Keep
the finite arm at the default 30 seconds for deadline comparisons.

Run `GQQQL_BENCH_FULL=1 pnpm run bench runtime.bench.ts -t "operation cost"`
for the decoded connection rows. Use the same two-item page with unsized
edges. Without field policies compare disabled and admitted at four.
With a weighted, argument-sized connection check admission at ten and
rejection at nine on warm, uncached and trusted documents. Keep response limits
enabled in these policy probes. Compare baseline and policy builds using the same schema, inputs, Node runtime,
launch path, heap settings, warmup and timing windows. Measure decoded operations
first, then adapter and WebSocket end-to-end paths; verify rejection shapes on
both decoded and wire boundaries. [LLP 0018](0018-runner-security.guide.md#benchmark-and-release-checks)
owns the security corpus, budget probes and reuse transitions.

Use mirrored paired windows and report ops/s, CPU, allocation per request,
retained heap after GC and rejection latency including p99. Report arm medians,
paired 95% throughput intervals and paired reciprocal-rate latency differences;
apply the release gate per row under the existing measurement boundaries.
Compare policy arms within each block, with one group explicitly disabled per
control, including validator allocation/optimization for static admission.
Attribute costs with independent CPU/allocation profiles. Keep fresh text and
random pools separate. Match fixed-framing/chunked Node uploads: an infinite-body
Fetch control selects the platform reader and changes both reader and ceiling.
Fixed-framing Node POST and infinite-body controls use different framing proofs
even when they share a collector.

Isolate two clock reads, one deadline addition and one comparison when pricing
clock overhead, preserving the same monotonic millisecond domain as async expiry.
Do not remove samples merely because synchronous work never yields to timers.

## Core loader comparisons

Run the built core comparison with
`pnpm --filter ./bench run core-loaders --waves --output <temporary-json-path>`.
The maintained [driver](../bench/loader-core.mjs) checks default/plain/rich/batch,
deep, wide, serial mutation and fresh-document outputs before timing, plus
non-loader promise-returning plain/rich/mutation controls. Expectations are
authored from fixture data rather than inferred from another implementation. Use --root
to select an independently installed/built baseline snapshot and use mirrored
baseline/change/change/baseline process order on the same host and toolchain.
Use --only with an exact non-loader row name for adjacent mirrored process blocks
when a whole-matrix run exposes host drift. Keep every block and report both the
initial matrix and the focused comparison; do not discard slower samples.
Default windows are seven samples of 100 ms per row with adaptive inner batching
and two preflight equality checks before warmup; record the configured window,
CPU, OS, Node and exact commits with results. Timing excludes construction and
serialization except in explicitly fresh-document rows. p99SampleNs describes
per-window amortized cost, not request-level tail latency. Report CPU per operation
and post-GC retained heap deltas separately; deltas are not allocation counts.

The --waves arm requires the new core API. Its synchronous loader asserts inline
completion before timing and uses three depths: eight unique misses at each of
the first two waves, then a cached third wave, over 192 destinations. Expect two
batch calls, 16 unique misses and no third-wave fetch. Compare the authored result
against GraphQL.js plus DataLoader using public APIs; no GraphQL.js source or
expected-output oracle is consulted. The synchronous native arm does not inherit
DataLoader's mandatory promise scheduling. These independent leaf loads let
GraphQL.js visit all known child objects before its first microtask, so its
DataLoader arm intentionally coalesces the 16 misses into one batch; do not claim
equal depth boundaries or fewer backend calls for the native arm. Record actual
counts and compare timing/results, not microtask and depth wave identity. Runtime and model suites independently
cover pending keys, errors, cancellation, serial-root resets and delivery isolation.
Keep external comparison dependencies in bench only, pinned through pnpm.
The unique-512/unique-10000 rows expose accidental quadratic per-key cleanup;
record their scaling separately from cross-wave cache-hit workloads.

The root verify command runs `pnpm --filter ./verification run loaders:built`
after building the workspace; use it separately for a focused built gate.
[The loader consumer probe](../verification/loader-consumers.mjs) imports every
execution/runtime export in both formats, compiles strict NodeNext consumers with
cross-format lazy/failure assignments, executes projected and object loaders in
both producer/consumer directions, and rejects SDL parser resolution in fresh
runner-only processes. Keep this built gate separate from source Vitest runs.

## Builder comparisons

Run `pnpm --filter ./bench run builder-startup` and repeat with `--reverse`
after building the workspace. The [startup driver](../bench/builder-startup.mjs)
gates the medium and large [generated fixtures](../bench/builder-fixtures.mjs):
75 explicit types with 302 fields and 89 arguments, and 525 explicit types with
2,152 fields and 639 arguments. Both contain objects, interfaces, unions, enums,
recursive inputs, arguments, defaults and connection-shaped relationships.
One declarative model produces both the builder calls and SDL text. Prepare that
model, text and sample root data outside construction clocks; construct fresh
builder refs, wrappers, fields, arguments, definitions and schemas inside them.
Allow normal intrinsic builder API and built-in ref caches. Supply no prepared
native AST from the fixture. The generator shares callback source across types;
these rows measure runtime construction of these shapes, not compilation of
hundreds of separately authored modules or TypeScript inference at scale.
The SDL arm reuses a static abstract-resolver registry; the builder assembles its
registry during construction. Keep that application boundary in the comparison.

Gate cold and repeated startup on runnable schemas: builder construction versus
SDL parse, build and full schema validation, for both sizes and both process
orders. Retain unvalidated SDL parse/build rows as reported references. Include
runner startup with schema validation enabled; typed provenance bypasses that
full pass only for builder schemas. Keep the matched-profile SDL control. Built
revisions predating typed provenance pay full validation in their runnable
builder-schema row. Collect seven fresh-process first constructions
per arm and seven repeated-construction windows of 100 ms by default. Module
imports and lazy fixture generation stay outside every cold clock; initial
factory/parse calls and feature resolution stay inside it. Cold-child
correctness checks follow timing so they cannot prewarm its first construction:
the first cold sample runs the full schema, execution and runner check, while
remaining cold samples verify structural identity and provenance. Retain all
wall-clock samples; CPU is supplementary. Use `--root` for the same driver against another built snapshot.

Run `pnpm --filter ./bench run builder-startup --verify-only` for canonical SDL,
schema/document validation, authored execution and decoded/Fetch runner parity,
fresh schema and user-type identities and abstract callback identities. Inspect
runnable records directly and check that builder schemas omit both document
properties. The built
builder consumer gate includes this check for both sizes. Use `--allocation
--operations 100` separately for estimated allocation and GC totals on the
realistic repeated-construction rows. Include collected objects and retain the
fixed operation count with every observation; collect no wall-time result under
the profiler.

Run `pnpm --filter ./bench run builder --output <temporary-json-path>` after
building the workspace. The [builder driver](../bench/builder.mjs) records Node,
CPU, OS, seven 100 ms windows, median/p75/window-p99, CPU per operation and retained
heap deltas. Retained deltas are not allocation estimates. Keep transient results
outside the checkout during comparison and report losing rows alongside gains.
Its tiny startup fixture is a tracked reference, not an acceptance gate. Keep
point-in-time numbers in the hand-back, remove temporary results and profiling
documents when finished, and keep this guide and LLP 0019 free of measurement
snapshots.

Price complete builder invocation against SDL parse plus native schema assembly,
then price both through createRunner with startup schema validation enabled.
The natural SDL baseline leaves the schema unbound until runner construction;
record an additional SDL baseline bound to the same resolved feature profile as
the builder, for an equal-profile construction comparison. Measure canonical
printing separately. Run a second process with --reverse to mirror arm order,
retain both processes and treat small steady-state deltas as measurement noise.
Both startup arms construct fresh schemas; do not reuse validated schema identity.
Keep the original shared-options-helper builder fixture and its losing rows.
Report a separate natural fixture using scalar shorthands and direct field option
literals. Run both fixtures against every source snapshot with the same driver;
do not replace the original fixture or mix the natural result into its history.
In the startup driver only, recognize callable runners from older snapshots
when verifying decoded and Fetch results outside the measured interval.
Also collect one first construction in each of seven fresh Node processes per arm,
including the initial builder factory call and full runner initialization where
requested. Exclude module loading equally from those clocks, and label these
cold-first rows separately from warmed repeated construction.
Keep construction out of steady-state execution clocks. Require identical printed
SDL and authored results before timing. Check that default fields emit no registry
and explicit plain/rich callbacks preserve exact identity in both arms.

The projected loader workload has 192 destinations, 16 unique misses in two
breadth waves and a cached third wave. Assert native calls [1,1,0], synchronous
non-thenable completion and equivalent authored results before timing. Compare
synchronous and promise-returning batches separately. GraphQL.js plus DataLoader
coalesces the known child objects into one batch in this fixture; report that
traversal difference rather than equating microtask and breadth-wave schedules.
Unit/SDL-twin suites cover failures, cancellation and serial mutation invalidation.

Use `--root <built-workspace>` to compare an independently installed/built
snapshot with the same driver, including its cold subprocesses. External stock
dependencies remain the pinned benchmark dependencies. Cold subprocesses retain
wall-clock and process CPU samples separately. CPU deltas include clock overhead
and background threads; they can exceed elapsed time and do not replace startup
latency.
Use `--only <exact-row-name>` for a focused timing or profiling run. Output
checks and loader edge preflights still run; an unknown row name fails.
Run the same fixtures separately with `--allocation --operations 2000` to sample
allocation through Node's built-in inspector. Include objects collected by both
major and minor GC. Warm each fixture, collect before sampling, then record the
estimated bytes per operation and GC event count/pause total for its fixed-count
block. These statistical byte estimates are not exact counts; GC block totals
are not request-tail latency. No timing row is collected under the profiler.
Keep allocation and timing reports separate and retain both process orders.
