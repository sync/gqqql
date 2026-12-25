# LLP 0004: Conformance and verification

**Type:** Explainer\
**Status:** Active\
**Systems:** Verification, TLA, Tests\
**Related:** LLP 0000, LLP 0001, LLP 0003, LLP 0012, LLP 0021, LLP 0022

## Sources of truth

1. The spec: the working draft, with the September 2026 edition as the
   published-edition reference (LLP 0000).
2. graphql-tla, the shared conformance oracle: its hand-written TLA+
   references for Spec §2–§7, its conformance kit and its scenario models
   ([oracle references](references.md#oracle-references)).
3. gqqql's own TLA+ specs for what graphql-tla does not cover.

The [consultation boundary](0000-boundaries.explainer.md#sources-of-correctness)
allows black-box differential comparisons with independently authored
expectations. Neither reference output nor copied GraphQL.js tests define a
conformance verdict.

## Reuse what graphql-tla covers

Reuse graphql-tla's checks rather than re-deriving them. The NDJSON adapter in
`verification/` claims an area only after its governing package passes. The
conformance table below maps areas to spec sections; LLP 0003 maps packages.
Commit reports under `verification/reports/`. Reject regressions in claimed
areas. When changing a local proof, check its assumptions against the pinned
oracle and retain a mutant that detects the forbidden behaviour.
Pin oracle upgrades deliberately and include report diffs in the same change.

## gqqql's own specs

Rule: write TLA+ alongside the code, except for what graphql-tla already
covers. Where graphql-tla has a model, gqqql builds on it (extends or refines
its modules and reuses its fixtures) and never writes a second one. See the
[local model runner](0022-gqqql-verification.guide.md#model-runner).

gqqql's own TLA+ specs are edited in parallel with the code they model, as in
graphql-tla. They cover only what graphql-tla does not model or what is
specific to gqqql's algorithms:

- the breadth-first schedule, lazy queue and batching, as a model that
  refines graphql-tla's `GraphQLResponse.tla` contract, reusing its
  `Reference.tla` and fixtures rather than restating them;
- cancellation and abort of resolvers and source iterators;
- incremental delivery for more than graphql-tla's single `@defer` and
  `@stream` operations, keeping its properties;
- overlapping subscription event executions and unsubscribe;
- trusted-document registration and readiness checks (LLP 0015);
- SDL-to-schema building (graphql-tla's kit converts SDL with graphql-js and
  states it is not modelled);
- equivalence of composed single-pass validation with independent rules.

## Spec layout and rules

Use the [TLA+ method](0012-tla-verification.guide.md) with the
[gqqql model runner](0022-gqqql-verification.guide.md#model-runner).

Specs live beside the code: `packages/<name>/tla/<name>.ts` (tla-ts input),
the generated `<Name>.tla` and `.cfg` committed next to it, hand-written
modules without the generated header, `<name>.mutants.mjs` beside each spec,
and the installed scenario configs in `verification/tla/`.

- A spec and the code it models change together, in the same change. A
  change that leaves the modelled behaviour untouched, such as a pure
  refactor, needs no spec change.
- Generated `.tla`/`.cfg` files are committed and never hand-edited.
- Configure every local invariant and temporal property, including those
  in bridges that import oracle modules. Each must catch at least one
  mutant when checked alone. Only direct checks of the [installed Mutation
  and Subscription modules](0022-gqqql-verification.guide.md#installed-models)
  are exempt from local mutants.
- Pair each configured property with its rule in the
  [model property index](0023-model-pairing.guide.md). Review new predicates
  for obligations missing from both the index and the implementation.
- A mutant is a plausible bug, not a negation of the property.
- Each spec header lists the source files it models and the spec sections it
  states. In a hand-written model, a comment such as
  `\* @ref LLP 0009#executor` lets the reference checker verify the link.
  For generated models keep the mapping in the editable TypeScript source.

Use the package model notes and [review procedure](0022-gqqql-verification.guide.md#reviewing-model-evidence)
to distinguish modelled effects from those covered only by tests or prose.

The checker is the tla-ts CLI; TLC can stand in through graphql-tla's
`TLA_CHECKER` mechanism. Apalache is not used.

## Gate

- Every change: graphql-tla's vectors for every claimed area
  (`pnpm --filter ./verification run conformance`), and the specs of changed packages.
- For a full model check run `pnpm --filter ./verification run models`
  without a filter. [Automated discovery](#automated-discovery) checks
  selected schedules and runtime helpers in a separate job.

## Tests that are not model checking

- Canonical published spec examples and counter-examples as Vitest cases,
  grouped by spec section, sharing execution/response setup in the runtime
  suite. Default-run grammar/schema
  smoke tests use behavior names and preserve their independent coverage. The
  [published example inventory](../verification/spec-examples/README.md) records
  block identities and hashes, and the fixture generator verifies the pinned
  edition. Spec §A blocks 217 and 218 illustrate non-normative prose markup
  and are checked as such.
- Unit tests written from spec algorithms, per package.
- Type tests (`*.test-d.ts`) for public types and shim type compatibility.
- Property tests over generated documents and schemas to go beyond the
  model checker's bounded fixtures. [Generated execution cases](../verification/__tests__/generated-execution.test.mjs)
  cover schema and executable round trips, coordinates, invalid extensions
  and selections, and independent expected data and null propagation in
  batch and per-object modes. Test names include the deterministic seed.

### Generated bounds

Apply [property-based fuzzing](0021-property-based-fuzzing.guide.md) to the
public contracts below. The `bounds` Vitest project runs [fast-check properties](../verification/bounds/bounds.test.mjs)
against public APIs. [TanStack Oracles](#tanstack-oracles) checks which states
they reach and [which mutations they detect](#mutation-gaps).
[graphql-tla](0022-gqqql-verification.guide.md) checks GraphQL conformance.

Use a current patch of [Node 22 or 24](../.github/workflows/ci.yml) and
the [pinned pnpm version](../package.json). At the repository root run
`pnpm install --frozen-lockfile` for Vitest, V8 coverage and the
[private verification tools](../verification/package.json). Run all
[bounds commands](../verification/bounds/cli.mjs) there against source.
No build or global test tools are needed.

| Command | Purpose |
| --- | --- |
| `pnpm bounds --help` | Show commands and options. |
| `pnpm bounds list` | Find property names, seeds and input ranges. |
| `pnpm bounds` | Run `check` with seed 182461952, as in `pnpm test` and `pnpm run verify`. |
| `pnpm bounds fuzz` | Draw a fresh seed, run outcome-biased exploration and print the repeat command. Add `--uniform` to compare ordinary draws, `--coverage` for V8 totals or `--feedback` for in-process V8 range discovery feedback (combining `--feedback --coverage` replays the saved plan in a second coverage pass). |
| `pnpm bounds --seed 20604 -t batch` | Repeat matching tests. Use `--seed=-1` for a negative seed. |
| `pnpm bounds replay FILE` | Recheck a saved failure without further shrinking. |

`-t` filters Vitest test names in `check`, `fuzz` and `oracles`. On failure,
`check` and `fuzz` print a replay command and save the name, signed 32-bit seed,
shrink path and minimized input in `.scratch/bounds/`. Replay samples one
input at the saved path, checks its identity before invoking the predicate
and executes that input exactly once. A passing replay cannot visit a sibling
in the shrink tree.

The [standalone consumer](../verification/__tests__/portable-guides.test.mjs)
copies [property registration and shrinking](../verification/harness/property.mjs)
and [replay](../verification/harness/replay.mjs) into a temporary directory
with only Node and fast-check. It checks a bounded queue, shrinks a faulty
eviction to the first overflow and replays the saved witness against both
implementations. The [guide example](0021-property-based-fuzzing.guide.md#exercise-the-real-boundary)
runs separately without the harness.

The [verification manifest](../verification/package.json) pins the optional
integrations. Type-derived inputs need TypeScript. Graphs and schedules need
`tla-ts`, which the Vitest adapter also imports through its graph reporter.
The Oracles adapter needs `@tanstack/oracles`. Each consumer supplies its own
contracts, fixtures, seed selection, commands and failure storage.

### Model-derived schedules

Run `pnpm bounds models` or `pnpm bounds models --seed 20604`.
Keep the [shared harness](../verification/harness/) independent of package
imports, repository layout, environment variables and suite selection.
It owns property registration, replay, graph traversal, scheduling and the
[Vitest](../verification/harness/vitest.mjs) and [Oracles](../verification/harness/oracles.mjs)
adapters. Keep model sources, legal actions, API observations, seeds and
mutation ownership in the consuming suite. The harness is private tooling.

Register a [model](../verification/bounds/models.mjs) and a driver under
the same name. Supply `load()` returning the checker inputs, `translate(path)`
returning replayable driver data, and optionally `admit(value)`,
`choices(node, previousEdge)` and `readState(state)`. The defaults admit
all initial states, follow all outgoing edges and use `state.getRecord()`.
The driver declares its checkpoint `states` and implements
`run(suite, plan, delays, observe)`. Register both maps through
[scheduleProperties](../verification/harness/schedules.mjs).

The [graph reader](../verification/harness/graphs.mjs) checks the committed
TLA+ modules with one worker and derives runnable paths at suite collection.
The [drivers](../verification/bounds/drivers.mjs) replay every projected
path as a mandatory fast-check example. Seeded draws sample those same
paths and vary extra host turns before releases. The arbitrary maps between
plans and indices ordered by path length, so even mandatory examples can
shrink toward shorter legal paths. Use the usual replay and trace commands, for example
`pnpm bounds trace "model SubscriptionOverlap" 0`.

- StreamRequired and StreamNullable run [StreamBatch](../packages/execution/tla/StreamBatch.tla)
  with each value of `Required`. The [stream driver](../verification/bounds/stream-schedules.mjs)
  starts all loader keys before returning an ordered vector. Separate field
  gates explore independent releases, including a failure while earlier and
  later items are blocked. Check live resolver signals, prefix data, patch
  and completion error paths, and publication or pruning of the first
  item's deferred child. Mixed loader and field schedules stay outside.
- SubscriptionOverlap issues two reads. Gate source pulls separately from
  event resolvers. Unsubscribe during a blocked pull, with events running
  or in a reader continuation between buffered deliveries. Check the exact
  cancelled event set, single close and settled reads before releasing late
  work. Verify late pulls never start another event. Bound teardown so
  cleanup cannot hide a failure or prevent replay.
- HttpBatch admits valid batches. Let the first worker refill, disconnect
  or finish before the host turn. After the yield, fill available slots
  before each release or disconnect. Check member starts, settlement order,
  active signals and ordered output. Separate batch properties cover
  invalid envelopes.
- [AsyncCursor](../verification/bounds/cursor-schedules.mjs) allows a drain
  between gated pulls and one outstanding asynchronous child. Check direct
  and child failures, pull rejection and natural exhaustion. A pruned
  pull must let execution finish before the late item arrives. Count pulls,
  child dispatches and iterator returns again after releasing it.
- [Registration](../verification/bounds/registration-schedules.mjs) gates
  digest verification after synchronous planning. Check readiness and
  waiting decoded calls on a match and mismatch. Reject unknown IDs and
  query text after publication. Compare the operation seen by the validation
  rule with the served operation for disabled caching and for seeded
  single- and multi-operation documents. Recipe use, eviction and schema
  replacement remain outside this observation.
- [BatchSignals](../verification/bounds/batch-signal-schedules.mjs) runs
  `BatchSignals.tla` over three rows across two nullable parents with mixed
  synchronous outcomes, pending row settlements, parent cancellations and
  disconnects, checking per-row and shared batch signal aborts.
- [DeliveryDeadline](../verification/bounds/deadline-schedules.mjs) runs
  `DeliveryDeadline.tla` across incremental and subscription deliveries,
  checking input timeouts, list-admission expiry with fast arrays, generic
  iterables and loaders, non-null bubbling and disconnects.
- [IncrementalLifecycle](../verification/bounds/incremental-lifecycle-schedules.mjs)
  runs `IncrementalLifecycle.tla` over sibling `@defer` and `@stream` units in
  both selection orders, checking that the stream keeps its outcome beside a
  failed defer, flush window timers, early `return()`, deadline expiry and
  `maxFieldErrors` termination.
- [IncrementalPublish](../verification/bounds/incremental-publish-schedules.mjs)
  replays `IncrementalPublish.tla` one action at a time and compares each
  payload with the model's transition: announced and completed IDs, delivered
  data, contained failures and folded timeouts.
  The projection leaves out schedules the scheduler cannot produce: a failure
  held back while a read waits, separate payloads for units that are ready
  together, and bounded streams that settle between reads. It also leaves out
  a parent that settles with timed-out fields behind an armed flush window.
  Expiry flushes that window before the parent can settle, and the replay
  covers this as `DeadlineExpire` with the parent still pending.

Use the default `traversal: 'paths'` to enumerate complete acyclic schedules.
For cyclic projections, set `traversal: 'pairs'` and provide a driver that
can stop and drain after any prefix. Breadth-first search finds a shortest
path to each edge, then appends each legal successor. An initial edge with
no successor runs alone. This can expose effects visible only on reuse,
such as [a leaked slot](../verification/__tests__/cyclic-schedules.test.mjs).
Longer histories can still hide faults. Per model, `maxSteps` (default
100,000) caps both the number of initial edges plus eligible pairs and
the sum of mandatory path lengths. Exceeding either fails collection.
The checker itself still needs a bounded model.

Both `models` and `discover` write `.scratch/bounds/models-*/coverage.json`.
From admitted initial states, first record each reachable edge and its
legal successors independently of path generation. Keep `choices` pure
and dependent only on the node and incoming edge. Check every projected
path against this graph, require all eligible edges and adjacent pairs,
and match paths one-to-one with plans. Discovery checks every mandatory
example ran. Inspect `missing` and `missingPairs` with their endpoint
states. Counts describe passing API schedules and cannot prove each
internal transition occurred. Review `minPaths`, `minEdges` and named
scenarios when changing projection rules. Counts alone cannot detect
one rule replacing another.

Edges outside the projection, including stuttering, remain visible.
A model supplies legal transitions and expected state. Its driver supplies
the public calls, synchronization points and checks for observable effects.

Both commands also [check two runtime helpers](0022-gqqql-verification.guide.md#checking-runtime-helpers)
and their fault controls directly with `tla-ts`.

### Automated discovery

Run `pnpm bounds discover` locally or use the [discovery workflow](../.github/workflows/bounds.yml).
It runs on pull requests, pushes to main and manual dispatch.
Build the workspace with `pnpm run build` before discovery. Its Node entry
point imports model schedules that resolve workspace packages through their
built exports. The workflow builds after installation and before discovery.
Repeat a run on the same revision with `pnpm bounds discover --seed=12345`,
substituting the seed from the log or Actions summary. Download the
`bounds-<attempt>` workflow artifact within seven days to inspect model
coverage or replay a saved counterexample with `pnpm bounds replay FILE`.
The workflow saves available model coverage, mutation reports and
counterexamples on success and failure. Limit discovery to 25 minutes
inside a 30-minute job so setup and artifact upload have their own time
budget. Cancellation of the whole job can still prevent upload.

1. Run all bounds properties with a fresh seed using [guided exploration](../verification/harness/explore.mjs)
   and [mutational greybox search](../verification/harness/greybox.mjs) with
   [in-process V8 range feedback](../verification/harness/v8-feedback.mjs),
   report model path coverage and check the runtime helpers. Save the selected
   draws and evolved genomes in `.scratch/bounds/models-*/exploration.json`,
   then replay that plan in a separate V8 coverage pass to write `packages.json`.
   Repeat just the properties with `pnpm bounds fuzz --seed=12345 --feedback` or the model
   checks with `pnpm bounds models --seed=12345`.
2. Check the fixed [Oracles histories](#tanstack-oracles) and the guided inputs
   from that exploration plan for checkpoint reach and determinism. Run the
   mutation survey on those same histories via `--guide FILE`. Stop on a failed baseline.
3. Run the [calibration controls](#mutation-gaps) and [select](../verification/gaps/select.mjs)
   one mutation per owned file across all operators. Use the fresh seed even
   on unchanged files. The pinned tool's `--sample` uses a fixed shuffle.

The [command](../verification/bounds/discover.mjs) fails on property, harness
or calibration failures. Sampled outcomes are advisory. Use the summary's
`pnpm bounds gaps --only` commands to investigate them. Extend a shared
property when a public effect goes unchecked, then rerun the mutation and
the original seed. New seeds explore existing generators and assertions.
New contracts and observations require new cases.

### TanStack Oracles

`pnpm bounds oracles` runs a [separate Vitest suite](../verification/gaps/vitest.config.mjs)
on demand. Run one test (history) per distinct input for each property
across mandatory examples and draws from seeds 20604 and 60207. With
`--seed N`, include draws from N. Collapse repeats only when their replay
labels match and their values compare deeply equal. Keep the first seed
and original input index. A trace can still select any occurrence.
Oracles samples histories for determinism and counts how many reach each
checkpoint. Missing required checkpoints and undeclared checkpoints fail
the suite. Reach is aggregated per property. To check that an effect
followed its trigger in the same history, assert that relation inside
the predicate and inspect the trace for that input.

```sh
pnpm bounds oracles --seed 12345 -t bounds-context-caller-settled
pnpm bounds trace "context caller settled" 3
pnpm bounds trace bounds-context-caller-settled 3 --seed 60207
```

Filter by property ID (`bounds-` plus the name with spaces replaced by hyphens)
to include aggregate checks. For one trace, pass the name or ID and zero-based
index, counting mandatory examples first. **Trace defaults to seed 20604.**
Use `--seed` to match the original run. A trace and its verdict always refer
to the selected input. Run `pnpm bounds --seed 20604 -t 'property name'`
with the matching seed and property to shrink the first failing input.

#### Extending the properties

Register each property once in the [shared suite](../verification/bounds/cases.mjs)
with a unique `name`, required `states`, fast-check `arbitrary`, mandatory
`examples`, `predicate` and optional `draws` (default 64), `axes` and `outcome`.
Use `factors` in [the property helper](../verification/harness/property.mjs) for
large multi-axis spaces whose product is too wide for `matrix`. When `axes` is
present, [guided exploration](../verification/harness/explore.mjs) draws a
candidate pool per slot, keeps one in four draws on the ordinary fast-check
lane, and selects the remaining draws to cover unseen axis values, pairs,
triples, distinct combinations, rare observed outcomes and neighbors of
discovery frontier inputs. Pass `--feedback` to `pnpm bounds fuzz` to include
[in-process V8 range discovery](../verification/harness/v8-feedback.mjs) in
candidate scoring; combine `--feedback --coverage` to replay the saved plan
under Vitest V8 coverage without overlapping inspector sessions. For open-ended
AST and schema inputs, attach a `greybox` mutator and shrinker to run
[evolutionary mutational search](../verification/harness/greybox.mjs) over live
documents and schemas, saving replayed genomes in `exploration.json` and
minimized `greybox:<slot>` witnesses on failure. Connect the
[observable rule](0021-property-based-fuzzing.guide.md#choose-a-property)
to its property through a source `@ref` to the governing behaviour.
Use a file reference for a shared contract and a reference by the
property or driver when the contract changes. Link the suite from the
corresponding entry below or from [model-derived schedules](#model-derived-schedules).

Use `observe(checkpoint, value)` for public effects. Reserve `assertions` for the
[adapter](../verification/gaps/bounds.test.mjs). Assert values, counts and
order in the predicate. Propagate unexpected exceptions. The [runner](../verification/harness/property.mjs)
only accepts shrinks that fail at the same last observed checkpoint and
keeps crashes distinct from assertion failures. Use distinct checkpoint
names for effects that must shrink separately.
[Parity tests](../verification/__tests__/bounds-history.test.mjs) check input
identity, order and duplicates.

[Derive domains](../verification/bounds/domains.mjs) from selected runner and
Fetch types. Reject unclassified numeric settings, introspection modes,
resolver registries and zero-argument abort event methods. Check generated
TLA+ action parameters against TypeScript literal domains. Leave dynamic
membership such as the running subscription set to the model checker.

- [Admission](../verification/bounds/admission.mjs) takes minima and infinity
  rules from [security](0018-runner-security.guide.md) and [batching](0016-runner.guide.md#http-batching).
  Check malformed containers and unknown keys for each options group.
  Never infer acceptance from `number` or the constructor. Vary [limits](../verification/helpers/runner-limits.ts)
  and ignored characters on cold and warm runners.
- [Validation](../verification/bounds/validation.mjs) counts distinct
  [root keys](0018-runner-security.guide.md#validation) through inline and
  repeated named fragments before evaluating conditions. Keep unknown spreads
  out of that count. Check [rule completion](0008-validation.guide.md#design-notes)
  and [host cache reuse](0018-runner-security.guide.md#reuse-proof) through
  visits, cache writes and resolver calls. Exercise all [feature profiles](0017-feature-profiles.guide.md#profile-boundaries)
  with parsed and copied roots. On cold and warm calls compare coerced values,
  input error paths and [pagination and cost decisions](0018-runner-security.guide.md#before-execution)
  across changing variables at fixed ceilings.
- [Batching](../verification/bounds/batch.mjs) enumerates the initial choices
  of the [HTTP batch model](0016-runner.guide.md#http-batching). Vary
  completion order, envelope size, holes and throwing accessors.
  Check admission before writes, worker limits and result order.
  On formatter failure inspect sibling signals and queued writes before
  release. Also test cancellation during final formatting.
- [Resolver checks](../verification/bounds/resolver.mjs) observe
  [live registry reads](0009-execution.guide.md#executor) separately from returned data.
- [Execution](../verification/bounds/execution.mjs) changes resolver bindings
  between cold and warm requests. Check [dispatch](0009-execution.guide.md#executor)
  across live parents, aliased paths, per-row and shared signals, and mixed
  synchronous, promised and thenable results. Check all five built-in scalars
  through public result plans and list completion. Distinguish caller abort from
  [expiry during input preparation](0018-runner-security.guide.md#execution-and-delivery).
- [Incremental execution](../verification/bounds/execution-stream.mjs) checks
  [publication](0010-incremental-delivery.guide.md#execution-and-validation-decisions)
  around the 64-item batch limit. Check item and source failures, cursor closure,
  streams that read on beside a failed defer and completion of sibling streams in the payload
  that reports a deferred timeout.
- [Subscription reads](../verification/bounds/subscription.mjs) vary the order of
  event completion. Check [serialized pulls](0009-execution.guide.md#subscription-source-failures),
  one per read, ordered delivery to the corresponding reader, cancellation of
  every active event and terminal reads after return, failure or exhaustion.
- [Cancellation](../verification/bounds/cancellation.mjs) suspends work during
  [registration](0015-trusted-documents.guide.md#runner-admission-policy),
  [execution](0018-runner-security.guide.md#execution-and-delivery) and
  [delivery](0010-incremental-delivery.guide.md#scope). Record each reviewed
  listener action as it runs on the caller, request or context signal.
  Check settlement before release. Test field cancellation, writes and
  iterator closure separately so each failure shrinks independently.

### TypeScript inputs

The [input compiler](../verification/harness/inputs.mjs) takes a strict
TypeScript program and a type or parameter symbol. Pass the symbol for
an optional argument. Reading just its non-nullable type loses omission
and nullability. Keep an omitted argument or field distinct from an own
`undefined` value. Use declared write types for exact optional properties.
Follow nested records, booleans, literal values and each union arm.
Only count choices for fields in the selected record. Different draws for
an absent field represent the same input.

For open or opaque types supply finite representatives with
`samples(path, typeName)`. Use `fresh(label, create)` for live values
such as signals. Use stable labels. Reject samples with identical
trace representations at the same choice point.
Unresolved types and unhandled domains fail collection. Representatives
bound the input space. TypeScript cannot determine which runtime effects
are correct.

The [planner](../verification/harness/combinations.mjs) enumerates up to
64 combinations per input by default. Above that threshold it covers every
choice and compatible pair. The default budget of 50,000 choices plus
pairs fails closed. Seeded draws vary all fields beyond the mandatory
rows. Pair coverage does not guarantee longer interactions.

Set `inputs` on a property and pass the public function directly to
`invoke(target, ...prefix)` in its predicate. The harness appends the
generated argument list. Each mandatory fixture runs against every
planned row. Check registered domains with `checkInputUsage`, verify
the executed examples against the required choices and reject predicates
that skip invocation. The driver still owns which API to call and the
assertions about observable effects. Keep [harness regressions](../verification/__tests__/typescript-inputs.test.mjs)
independent of the product.

The [runner projections](../verification/bounds/inputs.ts) and
[domain definitions](../verification/bounds/domains.mjs) select four domains.

- Cross each [deadline listener](../verification/bounds/cancellation.mjs)
  with the optional host argument, signal and metadata in both context
  creation and resolver execution. Caller cancellation needs a live parent.
  Keep a [control](../verification/gaps/controls/bounds.json) that exposes
  the deadline signal only without a parent.
- Use both [decoded body](../verification/bounds/decoded.mjs) variants.
  Exercise all operation kinds, registration, own query keys, selection
  and variable coercion. Check [operation notifications](0016-runner.guide.md#operation-observation)
  before resolver calls, including on Fetch batches. A rejected selection
  has no notification. An invalid variable fails after notification.
- Exercise nested batching and security options, including the default
  [masking policy](0018-runner-security.guide.md). Retain the separate
  numeric boundary tests for out-of-domain and extreme values.
- Bind Fetch with optional HTTP settings and cross each generated case
  with single and batched POST requests, GET and HEAD. Exercise
  [batch opt-in](0016-runner.guide.md#http-batching), body rejection,
  encoded target byte boundaries, preflight headers and HEAD body removal.

### TypeScript outputs

The [syntax property](../verification/bounds/syntax.mjs) checks the
[fixed records](0003-package-architecture.explainer.md#ast-shape) returned
by the executable, schema and coordinate parsers. Derive tags and fields
from the public [Node union](../packages/ast/src/index.ts). Require a
fixture for every kind, including newly added ones. Check own fields,
nullability and array shape before printing and reparsing. Vary names and
ignored characters. A round trip can preserve an incorrect interpretation,
so retain independent grammar examples. The [language properties](../verification/bounds/language.mjs)
check directive records, literal spelling and decoded strings before printing.
For [queries](0006-query-parser.guide.md#design-notes) and
[SDL](0007-schema.guide.md#sdl-parsing), check syntax offsets, scalar columns,
the first excess opener and recovery on a subsequent parse. [Grammar checks](../verification/bounds/grammar.mjs)
also vary keyword ceilings, definition order, block strings and extensions.
Inspect nested string values through the shim AST before printing. Exercise
comment ceilings with the default parser and a caller-supplied lexer.

Review the [public entry points](../verification/bounds/README.md) when adding
mutation ownership. Keep erased contracts in type tests and exercise runtime
witnesses through supported imports.

- [Builder](../verification/bounds/builder.mjs) checks [resolver routing](0019-code-first-builder.guide.md#fields-scalar-shorthand-overloads-and-policies),
  argument presence and values, nested type SDL and rejection of copied expressions.
  [Composition](../verification/bounds/builder-types.mjs) checks repeated definitions,
  input constraints, loader calls, subscription dispatch and writer completion.
- [Visitor](../verification/bounds/visitor.mjs) checks native guards by position,
  [independent callback control](0006-query-parser.guide.md#design-notes) by path
  and phase, and bottom-up edits with structural sharing.
- [Error records](../verification/bounds/inventory-errors.mjs) check native
  [locations and cause identity](0003-package-architecture.explainer.md#error-records)
  across formatting, copying and serialization. Vary safe marking on scalar failures.

### Native execution and inputs

Check [schema construction and introspection](../verification/bounds/schema-views.mjs)
against declared types, wrappers, ancestor relationships and root requirements.
For [coercion](../verification/bounds/coercion.mjs), compare enum mappings and
argument defaults with independently derived values. Cross sparse, reordered
and wide bindings. Reuse plans after errors and check exact nested input paths.

Compare [validation schedules](../verification/bounds/validation-shapes.mjs)
with and without an observing rule. Check diagnostic order, first supplied
values, unordered object fields and ordered lists. Exercise [cost ceilings](../verification/bounds/operation-limits.mjs)
across abstract alternatives and fragment bindings. Reject nested violations
before any mutation write.

Retain [resolver metadata](../verification/bounds/resolver-views.mjs) across
loader waves and changing mappings. Contrast bare loader functions with
cached and uncached handles. Use shared object keys for identity comparisons
and fresh equivalents for configured key normalization. Check [execution paths](../verification/bounds/execution-paths.mjs)
for alias identity, serial cutoff, list expiry and warm admission with
changing directives. Follow [incremental results](../verification/bounds/incremental.mjs)
by pending ID and list index through nested delivery, deadlines and shared limits.
Cross execution routes, host sources, resolver bindings, abstract resolution,
sibling failure containment and batch/loader contracts in
[host combinations](../verification/bounds/host-combinations.mjs), and cross
incremental directives, field policies with fragment arguments, input coercion
hosts, merge conflicts, shim entry points and runtime hook failures in
[execution combinations](../verification/bounds/execution-combinations.mjs).
Exercise deep breadth-first queue overflow, incremental scheduling/coalescing,
multi-policy custom-scalar boundaries and transitive schema extensions in
[deep combinations](../verification/bounds/deep-combinations.mjs).
Mutate live GraphQL execution ASTs, validation and field-policy documents, and
schema-plus-extension SDL directly under V8 coverage feedback in
[greybox GraphQL suites](../verification/bounds/greybox-graphql.mjs).

### Compatibility boundaries

The [compatibility properties](../verification/bounds/compatibility.mjs) exercise
[shim error ownership](0011-graphql-js-shim.guide.md#shapes-at-the-boundary-decided)
through construction, location, execution and serialization. Vary what was
thrown independently of explicit extensions and original errors. Compare
[profile imports](0017-feature-profiles.guide.md) on owned and structural
schemas in both orders. For shared subscription fragments, observe reads
during incremental validation and check each operation's diagnostics
before and after the error cap.

The [schema properties](../verification/bounds/schema.mjs) compare
[chained extensions](0007-schema.guide.md#extension-validation) with a full build.
Check interface obligations, repaired and persistent errors, and the identity
of each object in the implementation and possible-type indexes. Recheck the
parent and a sibling. When an [import enables incremental delivery](0017-feature-profiles.guide.md#profile-boundaries),
check the ordered applications on each newly available directive and retain
unrelated errors. A structural copy carries only visible declarations.

The [shim properties](../verification/bounds/shim.mjs) check required AST
lists in both directions and follow SDL errors through source lookup,
formatting and host replacement of locations. Change scalar hooks and add
a [validation rule](0011-graphql-js-shim.guide.md#dispatch-for-specified-validation-rules)
around the literal retention limit. Check [resolver routing](0011-graphql-js-shim.guide.md#resolver-routing-by-coordinate)
past a meta-field on alternating concrete types, including removal of a
field resolver in favour of the request fallback.

Check [source locations and lexical compaction](../verification/bounds/shim-language.mjs)
on caller-supplied and parsed records. Compare [validation callbacks](../verification/bounds/shim-validation.mjs),
[programmatic and rebuilt schemas](../verification/bounds/shim-schema.mjs),
[typed literals](../verification/bounds/shim-values.mjs) and [coercion failures](../verification/bounds/shim-coercion.mjs)
with independent expectations.

The [default properties](../verification/bounds/shim-defaults.mjs) track
the JavaScript behavior that the literal-based `Coercion.tla` model cannot
observe. That model checks OneOf cardinality and nulls before and after
coercion. Exercise both checks with falsy values and a scalar that maps a
present value to null. Repeat with null-mapped enums at shallow and iterative
projection depths. Assert that no resolver runs on failure. Test the
exception for required scalar defaults at direct, nested and deferred
positions alongside explicit request inputs.

The [generated default histories](../verification/bounds/shim-default-histories.mjs)
combine mandatory pairs, pinned higher-order cases and seeded draws. Vary
the sequence of edits after warming a field, directive or public getter,
then read the original and a copy after each transition. Exercise rejected
inputs and repairs on both views and rebuilt programmatic configurations.
Interleave overrides and clears with nested writes during iteration.
Vary whether the target field appears before or after the iterator. Include
a callback that installs another iterator on an earlier field. Start with
a helper read, validation, execution, printing, extension or sorting, then
compare both helpers and the public getter with repeated execution. Check
that retries reuse the items already consumed at each list position.
After projecting a cleared override, edit the nested field again on both
the original schema and a copy. Check that the printed literal still omits
that field and that an explicit legacy value keeps its identity. During
validation, let a later iterator repair an earlier invalid default. Vary
the remaining failures and check their coordinates on the first and
second validation calls. Give direct execution, validation, printing,
introspection, sorting and extension a fresh schema as first consumer.
Validating first can repair an error before a throwing reader reaches it.
Keep both traversal orders and stable errors on unrelated fields.
Repeat the revision checks with a scalar callback
after projection. Cross both directions of repair with repeated changes.
Build chains through cleared SDL defaults, close the cycle, then break it
and read the full depth. Replace a scalar hook after warming a cleared
snapshot and require identity with no further hook calls on copies.
Compare direct legacy AST coercion with both argument readers on nested
objects. For assumed-valid schemas and copies, vary the order of omitted
and explicit arguments. Count resolver calls and check the alias path
when only the omitted argument fails. Extend an assumed-valid schema with
a missing input field or enum member. Check both validation modes, the
unchanged original and a copied single-use list. Extend again without a
repair and require exactly one diagnostic per remaining failure.
Change both scalar printing hooks on copies. Check field and directive
defaults through SDL and introspection, then reread the original.
Reuse the same iterable at sibling field and list positions. Count
iterator calls and check the value at each position after a rejected
projection, reordering and extension. Cross repeatable and single-use
sources. Compare programmatic composite references directly across
helper reads and resolver calls in both orders. Include nested omitted
fields, absent variables, scalar list shortcuts and shared singleton
literals. Check distinct occurrences and explicit inputs for isolation,
then change an enum mapping and require a fresh result. A serialized
comparison alone cannot establish identity. Reuse one default across
different parents in a single execution, both with and without a custom
scalar registered. On mutable builds, install a throwing getter on an
exposed nested value to detect readback. Count field reads on a fully
authored default across parents and requests. Exercise live field type
getters and change an initially identical enum mapping between parents
for supplied and omitted fields, including sorted and extended schemas.
Contrast a live v17 enum name with a fixed legacy internal value. Count
overridden field lookups during first and later standalone reads, on
directives and during execution. Reject extra lookups for identity
tracking while requiring ordinary lookup failures to propagate. Include
nested lists on both sides of the iterative traversal threshold.
Cross omitted SDL objects and lists with programmatic outer defaults,
including scalar singleton lists. Check outer and nested references
across execution and both helpers, then edit a nested default or enum
mapping and require fresh results. Clear a nested SDL composite and check
the fallback getter after a sibling edit. Install a field lookup override
after a warm read and between parents. During a projection retry,
exercise standard array index getters and interrupted iterator lookup,
invocation and advancement. Check stable failure and recovery after
replacement. Cross exact and inexact bigint defaults with both signed
Int bounds and the precision and finite range of Float.
Use an independent expected value, including resolver identity for sparse
legacy composites. Cross typed and opaque lists with iterator inheritance,
accessors and a shadowed `call`. Measure dispatch by recording each
resolver invocation. An error on a selected field cannot prove that a
variable rejected the whole request. Include skipped fields, aliases and
a preceding mutation, and require a pathless error without response data.

Compare standalone fields, directives and resolvers for omission, absent
variables and explicit null. Distinguish mapped enums and scalar input,
literal and output hooks. Alternate validation, printing, helper reads and
execution as first consumers. For two equal Boolean occurrences, count
validation calls separately from each position's cached runtime result.
Vary printable shape independently of runtime input. Reparse, validate
and read back printed IDs on both sides of the exponent boundary.

Cross initially absent and present defaults with prior reads, replacement
by literal or single-use iterator, and repeated consumption. Inspect public
configurations through extension, sorting and reconstruction. Write a
legacy value before and after clearing the SDL literal, including after
execution. Clear a copied replacement to expose the original fallback.
Include programmatic literals with separate legacy values. Compare object
and list identity after another edit and test explicit inputs separately.
Include schemas without custom scalars to expose missing plan selection.
Refresh and sort wrapped schemas with explicit and inherited field policies.
Add a second interface afterwards to distinguish an inherited policy from
an explicit override. Warm the variable reader, edit a nested field, then
check the first read and subsequent reads in both execution and variable
coercion orders.

Check invalid fields and OneOf combinations in both helpers. Combine
projection and scalar failures in both orders, validate twice, then repair.
Repeat after successful validation of an extension. Check error classes,
coordinates and counts to detect stale or duplicated diagnostics.

Construct typed objects, omitted default chains and opaque scalar literals
above the parser limit and deep enough to catch recursion under instrumentation.
Walk to the leaf iteratively after validation, helper reads and execution.
Distinguish recursive types from cycles in omitted defaults, which must
fail before exhausting the host stack. Exercise untyped conversion with
an input-only hook. Compare printing with introspection for nested external
records and hook-produced ASTs. Include typed lists, iterables, negative
zero, unknown keys with undefined values, explicit undefined at nullable
and required positions, holes and nulls at each list position, and opaque
inputs containing nonfinite numbers or unsupported symbols. Override or
remove an array's iterator at typed list positions as well as testing
custom iteration in opaque scalar printing.

Retain [resolver information](../verification/bounds/shim-execution.mjs)
across requests and observe cleanup during subscription and incremental delivery.

### Host resources

The [resource properties](../verification/bounds/resources.mjs) use fake
timers and controller counts to check the [numeric deadline](0018-runner-security.guide.md#execution-and-delivery)
during suspension and after success or rejection. Keep allocation evidence
separate from functional timeout and cancellation checks.
Cross [WebSocket](0016-runner.guide.md#websocket-adapter) failure phases
with synchronous and promised sends. Check terminal delivery and ID reuse
even when extensions cannot be encoded. Exercise [Fetch framing](0018-runner-security.guide.md#adapter)
in an isolated Vitest module load with a simulated Bun global. Vary
framing evidence, including signed lengths and zero padding to 16 and
17 digits, throwing host accessors and actual byte lengths.
This checks the adapter's decisions under Node. It does not exercise a
native Bun server.

### Runtime transport boundaries

- [Runner settings](../verification/bounds/runtime-paths.mjs) cover trusted
  document registration and reuse, coordinate overrides, WebSocket admission
  and formatted HTTP failures.
- [Node histories](../verification/bounds/node.mjs) drive uploads, blocked
  writes and disconnects with controlled events. Check listener removal
  and cancellation before releasing pending work. Retain real socket tests.
- [Response helpers](../verification/bounds/response.mjs) check media range
  precedence, status, queued bytes and source cleanup across framing modes.
- [Fetch requests](../verification/bounds/runtime-fetch.mjs) count pulls
  and cancellations on split UTF-8 uploads with absent, short, exact and
  oversized declarations. Check [byte limits](0018-runner-security.guide.md#adapter)
  before decoding, including discarded uploads. Require correct response
  headers and [batch admission](0016-runner.guide.md#http-batching) before
  parsing or writing any member.
- [Operation observations](../verification/bounds/runtime.mjs) follow
  [selection](0016-runner.guide.md#operation-observation) through context and
  mutation writes with fresh metadata on repeated documents. Disconnect
  while context is blocked, check settlement before release and reject late
  writes. Check [WebSocket publication](0016-runner.guide.md#websocket-adapter)
  across input, observer and field failures, cancellation and pending sends.
  Reuse the same operation ID to detect stray frames.
- [Delivery](../verification/bounds/runtime-delivery.mjs) checks private cause
  identity and [masking](0018-runner-security.guide.md#execution-and-delivery)
  for original, shared and cloned errors. Match streamed items to pending
  IDs, indices, formatter extensions and completions. Cancel a blocked
  subscription from the reader or request. Check the subscription signal
  at iterator cleanup, including rejected cleanup, and suppress late events.

### Generated projections

The [projection generator](../verification/bounds/projections.mjs) builds
a schema, selection and expected result together. Vary the scalar or enum,
list wrapping, fragment form, row count, resolver timing and values.
Replay each scenario through [native execution](0009-execution.guide.md#operation-recipes),
the [decoded runner](0016-runner.guide.md#decoded-operations) and
the [shim](0011-graphql-js-shim.guide.md#variable-and-argument-adaptation).
Check argument coercion, resolver calls and returned data against the
generated expectations. Run cold, skipped, invalid and warm requests in
sequence to expose incorrect reuse across inputs.
Keep expected data independent of all three execution paths.

### Branch coverage

`pnpm bounds coverage` [compares](../verification/bounds/coverage.mjs) the
guided bounds project with the other Vitest projects. Pass `--uniform` to compare
ordinary uniform draws or `--feedback` to explore with V8 range feedback first
and replay the resulting plan under V8 coverage. It excludes the Oracles suite
and [adapter tests](../verification/__tests__/bounds-history.test.mjs) that
exercise the same cases. Add `--examples` after [generating the fixtures](../verification/spec-examples/README.md).
Use `pnpm run test:coverage` for ordinary coverage alone.

Both `coverage` and the first Vitest pass in `discover` report generated
test coverage by package and write `packages.json` alongside their other
reports. Counts are pairs of reached and total items. Check the V8 inventory
against the production source tree. Count a file with functions as reached
only after a function runs. For constants alone require a statement hit.
Files without executable code remain in the inventory and have no runtime
denominator. Review missing files and partial branches separately. A call
can still lack an assertion about its effects.

Both suites share [V8 coverage settings](../vitest.config.ts) for all package
sources, including unimported files. Exclude tests and declarations. Keep
coverage off during mutation runs. Reject mismatched files, branch maps or
outcome counts. In `.scratch/bounds/coverage-*/`, start with `files.json`,
where `owned` marks the files declared for mutation testing. Fail if a declared
file is missing. Use the seed in `run.json` with `--seed N` to repeat the
bounds inputs. Inspect outcomes in `branches.tsv`. For `neither`, look for
missing inputs. For `other`, generalize an existing test. For `bounds` or
`both`, check whether the assertions detect a relevant mutation.

### Mutation gaps

`pnpm bounds gaps --list` lists the production files declared in the
[adapter's](../verification/gaps/bounds.test.mjs) `owns` array. Mutations
run on temporary copies. Run `--list` and `--controls` separately. Use
`oracle-gaps --no-store` for these independent runs. Recompute evidence
from the selected histories and keep the per-run reports without accumulating
a second, persistent database in the system temporary directory.

| Command | Selection |
| --- | --- |
| `pnpm bounds gaps --controls` | Run every [calibration fault](../verification/gaps/controls/bounds.json). Require each to trigger an assertion on its recorded input. |
| `pnpm bounds gaps` | Delete calls across all declared files. |
| `pnpm bounds gaps --source packages/runtime/src/batching.ts` | Restrict the survey to listed paths, separated by commas. |
| `pnpm bounds gaps --sample 2` | Take a fixed sample of up to two mutations per file across all operators. |
| `pnpm bounds gaps --only ID,...` | Replay full mutation IDs from a report on unchanged sources. |

The calibration stage in discovery and `--controls` enumerates only
properties named in the control file and checks their distinct recorded
inputs. A witness is a property ID, seed and original input index.
An unrelated assertion on another input cannot satisfy the control. Each
witness must remain in the ordinary Oracles input set. This focused run measures
declared states. The separate full Oracles run enforces required state reach.

To add or refresh a control, run `pnpm bounds gaps --controls --individual`
against the full inputs. Inspect the failing trace, confirm the intended
assertion after the trigger and copy the matching `by` entry from
`results.json` into `witness`. Rerun `pnpm bounds gaps --controls`.
Adding `--seed N` to controls also selects the full suite and accepts
any assertion that detects the fault. Keep the focused check in discovery.

Use `--seed N` with a survey or controls to include the same additional
inputs as `pnpm bounds oracles --seed N`. Discovery prints the seed on
each replay command. The seed for choosing mutations in discovery is
independent of the tool's fixed shuffle for `--sample`.

Select the complete set of mutation IDs before splitting a survey into
batches of at most 45. This preserves the sampled IDs across batch boundaries.
A survey groups up to 16 consecutive inputs of the same property in one
Vitest test. Each input still runs its own predicate and records its own
checkpoints, seed and index. Stop the group on its first failure. The
standalone Oracles suite and individual traces retain one test per input.

Mutation reach, work limits and survivor classifications apply to the group.
A mutation reaching one member may run its neighbours. Use `--individual`
on a survey to audit those effects with one test per input and batches of
at most 15 mutations. Larger individual batches exhausted a 4 GiB Node heap.

[Prepare survey inputs](../verification/bounds/prepare.mjs) once per command
from the current TypeScript declarations and checked model projections.
Workers share only the input descriptions and runnable plans through a
temporary file. Preserve omitted fields, explicit `undefined` and shared
fixture references. [Bind live fixtures](../verification/bounds/fixtures.mjs)
inside each worker. Keep schema creation, syntax tag checks, seeded draws
and all predicates on the instrumented code path. Discard the file when the
survey ends. Never reuse evidence across instrumented source sets.

Run each batch in a fresh process with up to four concurrent contexts for
grouped surveys and calibration. Limit individual audits to two contexts
because each retains a larger test inventory. Check each baseline and
selection before combining results. The full call survey can take many
batches. Use `--source` or `--only` for a quick iteration.

Combine `--source` with either `--sample` or `--only`. The pinned CLI lacks an
operator filter, so recheck the [internal instrumenter and sampler](../verification/gaps/select.mjs)
on upgrades. The [report checks](../verification/gaps/report.mjs) reject
provisional or failing baselines, skipped, excluded or unstable tests,
type diagnostics and empty or incomplete selections.

The [adapter](../verification/harness/oracles.mjs) reports predicate
assertions at the `assertions` checkpoint. For grouped tests the law name
includes the failing property, seed and input index. The Vitest test name
identifies only the start of the group. Use the failing input for replay.
Calibration requires an assertion for each control. Inspect the witness and checkpoint to confirm
which assertion failed before crediting a specific rule.

In `.scratch/bounds/gaps-*/`, `groups.md` groups missed calls by callee
expression and ranks them by affected files, then sites. A matching receiver
expression can denote different objects. Use the listed `pnpm bounds trace`
commands to inspect the unmodified history for an assertion failure. Confirm
the trigger and effect in that history, then rerun the mutation separately. See `summary.md` or `results.json` for verdicts and `runner.log`
for failures. For multiple batches, `summary.md` links to the individual
reports under `part-*/` and `groups.md` ranks gaps across the entire selection.

- **Unreached** means none of the selected Oracles histories executed the site.
  The discovery seed varies the property inputs and the mutation sample.
  To check the same histories independently, run
  `GQQQL_ORACLE_SEED=12345 pnpm exec vitest run --config verification/gaps/vitest.config.mjs --coverage`
  with the reported seed. Omit the variable for the fixed inputs alone.
  Inspect the branch or statement before extending the input domain.
- For **survivors**, check for a public effect. Some changes are equivalent.
- Investigate **crashes, timeouts and work limits** separately from assertion failures.

After extending a property, replay the mutation and run `pnpm bounds` against
unchanged production code. Coverage and mutation scores are advisory.

### Seeded differential corpus

The [differential suite](../bench/differential/__tests__/corpus.test.ts) runs in
`pnpm run test`. The fixed corpus uses 125 stratified language
seeds, 64 execution seeds and four dedicated input seeds with 18
checks each, plus four seeds for opted-in profiles. It uses the GraphQL.js 17.1.0 already pinned in
[the bench workspace](../bench/package.json). Seed-derived decisions
and expected syntax, validation and variable-acceptance verdicts are
independent of GraphQL.js. The published spec, models and LLPs decide
whether a difference is a defect. The reference supplies a second
implementation of the common surface. Experimental feature profiles
and transport behavior have their own gates.

The [language generator](../bench/differential/language.ts) covers
literal and token boundaries, Unicode, comments, block strings,
operation definitions, fragments, and targeted invalid selections,
coercion positions, directives and subscription roots. The
[execution generator](../bench/differential/execution.ts) varies
schema wrappers, aliases, merged and abstract selections, input
defaults, enums, list coercion, nulls, and synchronous and rejected
asynchronous results. Valid cases also execute again on the same
schema and document with changed variables and root data.

Compare accepted ASTs in the public shape after omitting source
locations, token counts and empty optional arrays. Required child
lists keep their nodes and order. Syntax failures must be syntax
errors in each implementation and carry a location in both public
error views. The validation comparison checks validity. Execution
compares the presence of data, its ordered JSON, and the multiset of
error paths, including pathless request errors. Resolver-supplied
messages in the generated cases must survive. Other diagnostic
phrasing, suggestions, source references and extension metadata do
not enter the comparison. This preserves the AST and error boundaries in
LLP 0003 and LLP 0011 and the strict-kit waiver described below. No fixture
is removed based on a mismatch.

Run a longer corpus from the repository root. Use the seed printed
with the failing SDL, document and variables and set the count to
one to replay it.

```sh
GQQQL_DIFF_SEED=0x81f88d5c GQQQL_DIFF_CASES=12000 \
  pnpm exec vitest run --project bench bench/differential/__tests__/corpus.test.ts --maxWorkers=1
```

### Differential mutation coverage

[The mutation driver](../bench/differential/mutate.mjs) runs deliberate
faults in a detached scratch checkout. The
[mutant registry](../bench/differential/mutants.mjs) names the affected
source and test suite. Count a mutant as killed only when the relevant
assertion detects the fault. Compilation and infrastructure failures are
invalid runs.

## Conformance criteria

The table maps the maintained gates to the spec sections they exercise. SHOULD-level checks pass too unless an
LLP records why not. One such record exists: errors outside the parser have
no `locations` for ordinary execution errors (LLP 0000), which affects graphql-tla's execution checks
`errorLocationsPresent` and `errorLocationsAccurate` (both SHOULDs). The gate
keeps `--strict` and waives only `errorLocationsPresent` under the
[report acceptance rules](0022-gqqql-verification.guide.md#conformance-runner).
It accepts an untested accuracy check while there are no applicable
locations. A reported accuracy failure fails the gate. Spec
examples are compared without `locations` on non-parser errors.
The default test run uses only committed fixtures. The published examples
require the hash-checked local fixture, generated as described in the
[fixture instructions](../verification/spec-examples/README.md). Use
`pnpm --filter ./verification run spec-examples` for conformance-sensitive changes and
milestone verification.

| Spec | Requirement | Evidence |
|---|---|---|
| §2 Language, Appendix C | Accept exactly the executable and type system grammars | Kit `parse` (incl. `parse-sdl`) zero failures |
| §2.14 Schema Coordinates | Parse and resolve coordinates | Kit `coordinate` zero failures |
| §3 Type System, §3.1 Extensions | Accept exactly valid schemas; apply extensions in order | Kit `schema` (with `schema-extensions`) zero failures; gqqql SDL-to-schema spec |
| §3.5, §3.9–§3.12, §6.1.2, §6.4.1 | Input coercion | Kit `coerce` zero failures |
| §4 Introspection | Introspection result for any schema | Kit `introspect` zero failures |
| §5 Validation | Every rule, no over-strictness | Kit `validate` zero failures except vectors marked `unspecified`, each with a recorded reading |
| §6 Execution, §7 Response | Only allowed responses, for every schedule | Kit `execution --strict` zero failures outside `errorLocationsPresent` (location-presence waiver); breadth model refines `GraphQLResponse.tla` |
| §6.2.2, §6.3.4 | Serial mutations | Kit `RootFieldsAreSerial` |
| §6.2.3 Subscription | Source and response streams, unsubscribe | Kit subscription scenarios; gqqql overlapping-event model |
| §6.4.4, §7.1.4–§7.1.6 | Error placement and propagation | Kit execution checks |
| §7.2 Serialization | Ordered maps, JSON | gqqql unit tests from spec examples |
| Appendix A Conformance | MUST/SHOULD requirements | Spec examples as vitest cases grouped by section; `locations` in non-parser error examples are not compared |
| Spec examples | Every numbered example and counter-example in the published HTML | Per-block assertions follow the surrounding prose, including valid syntax used in a style counter-example |

A kit vector marked `unspecified` is answered and its reading recorded in
the governing LLP.

## Published example readings

- The nullable inline-fragment directive variable in the language example
  is a validation error. The execution test also supplies a non-null
  default to demonstrate the field-collection result separately.
- The block-string style counter-example remains syntactically valid.
- Fragment ordering examples are checked for their stated ordering with
  validation bypassed after independently asserting the invalid condition.
- A fragment-only example illustrates the named validation rule. Other
  rules can reject the whole document, including unused fragments.

The generator and fixture loader verify the complete canonical inventory against
an independently pinned SHA-256 in `verification/spec-examples/extract.mjs`,
then verify each code hash. The canonical inventory includes every block's
number, section, anchors, ranges, classification and content hash. Its expanded
JSON is derivable, not a separate committed artifact. Use `--print-inventory`
to review metadata and its digest outside the checkout; update the pin only for
a deliberate published-edition change. Every section and all numbered cases
still require explicit assertions.

## Disagreements

Keep findings about graphql-tla local to this repository. Record the
spec reading and any known disagreement in the governing LLP, with
supporting evidence in `llp/references.md`. Do not prepare or send reports,
issues, pull requests or other findings upstream to graphql-tla. Do not
change gqqql to match a verdict the spec does not support.
