# LLP 0022: Verifying gqqql models and GraphQL conformance

**Type:** Guide\
**Status:** Active\
**Systems:** Verification, TLA\
**Related:** LLP 0001, LLP 0004, LLP 0007, LLP 0008, LLP 0009, LLP 0010, LLP 0012, LLP 0019, LLP 0021

## Scope

Apply the [TLA+ method](0012-tla-verification.guide.md) under the
[conformance policy](0004-conformance-and-verification.explainer.md).
This guide owns the local adapter, report acceptance, model runner and
direct program checks. See the [verification workspace](../verification/README.md)
for commands and the [oracle references](references.md#oracle-references)
for installed inputs.

## Checker versions

The [verification workspace](../verification/package.json) pins `tla-ts` 0.0.24
for state graphs and direct TypeScript checks. Its `tla-ts-artifacts` alias
pins the compiler that produces the committed TLA+ modules. These models use
`@terminating` and structural sequence equality. The newer JavaScript compiler
changes both semantics and module layout. Keep artifact generation reproducible
until the translated models pass their existing checks and isolated mutants.
Both the model runner and the schedule reader [check generated artifacts](../verification/model-artifacts.mjs)
against the source before using them.
The conformance kit retains its own checker and `TLA_CHECKER` override.

## Conformance runner

Use `conformance` to build dependencies and check the seven strict adapter
areas plus coordinate syntax. Use `conformance:built` after a successful
build. The runner accepts only the optional `--trusted` flag. Reject extra
arguments before loading the adapter or writing reports. Stage all reports
and replace the committed copies only when every stage passes.

The pinned kit exits nonzero for any SHOULD failure under `--strict` and
has no per-check waiver. Dropping strict mode would also excuse unrelated
SHOULD failures. The [report gate](../verification/report-gate.mjs) checks
the exit status against the report and applies the one
[approved omission](0000-boundaries.explainer.md#avoid-unnecessary-work)
for ordinary execution errors. The [waiver tests](../verification/__tests__/report-gate.test.mjs)
require exit 1 for a failing SHOULD and reject an unrelated failure.
Accept only `errorLocationsPresent` and its verified
remapping under `fragmentArguments`. When no locations are supplied,
`errorLocationsAccurate` may be untested. An accuracy failure blocks the gate.

Reject any other failed check, crash, adapter problem or failed self-test.
Match the pinned inventory of checks, vectors, fixtures and lifecycle
scenarios. Require the expected negative control counts, conclusive checks
where the kit has evidence and well-formed observations for all unspecified
validation readings.

The [workspace manifests](references.md#repository-references) record the kit pin.
The September 2026 verdicts remain in their original checks. The kit
groups proposal outcomes under the informational `fragmentArguments` check.
Require the pinned proposal vectors in parse, validate and coerce, the pinned
proposal execution fixtures, and exact coverage of each. Reject every proposal finding except
the exact remapping of the `errorLocationsPresent` advisory. An
informational data, error or resolver trace mismatch fails our gate.

The adapter uses NDJSON over stdio and `hello` capabilities for claimed areas.
Load checker drivers in the report gate. Vector readers need only kit metadata.
Execution installs one resolver on every field that reports `call` and settles
on `settle`, as graphql-tla's protocol requires. Escape U+2028 and U+2029 in output.

### Report coverage

LLP 0006 reuses graphql-tla's executable parse and coordinate vectors. The
adapter claims `parse` in strict runs. The coordinate syntax stage reuses the
pinned vectors and records a separate report for its syntax subset.
No project-specific models duplicate the upstream language references.

The report leaves `inputObjectFieldNames` and `inputObjectRequiredFields`
subsumed by `valuesOfCorrectType`. The SDL schema report cannot isolate a
directive with no locations because the grammar disallows writing one, and
its schema-extension definition check has only unspecified counter-vectors.
The introspection report leaves two older-profile checks untested. Coercion
checks that require an integrated validation step have no cases in the
unvalidated coercion profile. Execution has no extension payload cases,
and native execution keeps ordinary propagation. Before publishing reports,
[check the built shim](../verification/subscription-propagation.mjs) separately.
Wrap the pinned `noPropagation` selection in one opted-in subscription field.
Remove only that field from resolver and error paths and response data.
Grade all 51 synchronous outcome combinations with the kit normalizer and
TLA+ reference. Allow only the same `errorLocationsPresent` advisory.
Require a negative control that bubbles a required field error to the root.
Keep the native capability list and trusted report comparison unchanged.
Error location shape and accuracy have no cases because ordinary execution
errors omit locations (LLP 0000).

The adapter submits intentionally unvalidated coercion vectors directly to
execution. Trusted registration rejects those inputs, so its comparison
uses the unvalidated execution answer for them. Its HTTP bridge retains
original JSON number spellings, including inputs that would otherwise
serialize as `null`. Execution adapter continuations are drained before
the next externally controlled kit action. Each waivable finding is tied
exclusively to the approved check IDs, and subscription scenario totals
include both passes through each fixture.

## Model runner

Run `pnpm --filter ./verification run models` with an optional model-name
filter. Reject unknown flags and extra arguments before compiling. Check
package scenarios under `packages/*/tla/` and the two installed scenario
modules configured under `verification/tla/`. The runner labels filtered
runs as partial and rejects an empty selection.

Check breadth refinement against the pinned fixture configurations.
Use the checker’s `huge` Node worker stack for the breadth bridge or select a
compatible checker through `TLA_CHECKER`. Set `TLA_PROGRESS=1` to print the
scenario or mutant before each package check and its elapsed time on exit.
An interrupted run is inconclusive.

The first breadth fixture can spend minutes in the pinned JavaScript checker.
To use Java TLC for that bridge alone, set `TLA_BREADTH_CHECKER` to a checker
command, with an absolute jar path. This overrides `TLA_CHECKER` for all
breadth fixtures, isolated mutants and complements. Keep the kit checker for
the other modules, including the schema bridge. The following command was
verified with Java 17 and TLA+ Tools revision `40a7882`.

```sh
TLA_PROGRESS=1 TLA_BREADTH_CHECKER='java -XX:+UseParallelGC -Xmx3g -cp "/absolute/path/to/tla2tools.jar" tlc2.TLC' \
  pnpm --filter ./verification run models
```

Model bounds and coverage belong to the [execution](../packages/execution/tla/README.md),
[SDL build](../packages/schema/tla/README.md) and
[validation composition](../packages/validation/tla/README.md) descriptions.
[LLP 0018](0018-runner-security.guide.md#model-coverage) maps security models.
[LLP 0015](0015-trusted-documents.guide.md) covers registration. Discover models from the package tree.

The [spec runner](../verification/specs.mjs) compares generated artifacts
with compiler output and checks each selected scenario. For each configured
local property it requires a mutant in a named or unambiguous scenario.
It runs the mutant in a temporary copy with only that property enabled,
then requires the remaining properties to pass on the same mutant.
Recompiling a TypeScript mutant must preserve the original source's module
name and generated configuration, even when a bridge checks that source.

The [evidence checks](../verification/model-evidence.mjs) require a successful
exit, a success message and final totals with at least one distinct state
and an empty queue. For temporal checks the checker must report completion
after starting the check over the complete state space. It can check action
properties during exploration. Only `Incremental.PreservesPublishedData`
and the installed Mutation module's `effectsInDocumentOrder` and
`nothingBeginsAfterDataNulled` currently use this exception. Revisit the
list if their definitions change. An alternate checker must provide the
same evidence.

### Isolating a mutant

Keep the original module filename, property kind, property name and scenario
together. Use the original settings and property inventory for isolation,
replay and the complement. A hand-written mutation can edit one operator body
in a local module. Preserve declarations, imports, assumptions, `Init`, the
state tuple, `Spec` and the configured predicates. Never target a configuration
or scenario file.

The [trace check](../verification/mutant-trace.mjs) requires exit 12 for an
invariant or 13 for an action or temporal violation, the expected diagnostic,
a trace and final statistics. An unnamed temporal violation is attributable
only in the single-property run. For `BreadthConformance.tla` and `Refines`
match the action's exact source range in the installed `GraphQLResponse.Spec`.
The [compatibility tests](../verification/__tests__/mutant-trace.test.mjs)
pin the three action-only definitions above. Review changes to them before
updating the exceptions or their expected text.

Replay every reported variable from the initial state through the violating
step, stutter or back edge. In the scratch module, intersect `Init` and `Next`
with those observations and check the same property again. Preserve weak
fairness on the original `Next`. Applying fairness only to the recorded
steps could admit a false stall. Require the same failing step and cycle,
an empty replay queue and completed temporal checking when applicable.
The original failure may stop exploration early, including during an
intermediate temporal check. Restore the mutant before checking the complement.

Use the kit's pinned checker or a compatible TLC build with full state
output. The [isolated checker](../verification/mutant-checker.mjs) gives
each failing run and replay five minutes. A timeout is inconclusive and
fails the gate. Replay supports the local `Init` and `Next` specifications
with optional weak fairness and state values printable as TLA+ expressions.
Review other specifications, output formats and checker versions before
using them. Java TLC can check the breadth bridge. Keep the kit checker
for the installed TypeSystem syntax.

The [artifact comparison](../verification/__tests__/artifact-compatibility.test.mjs)
checks a clean budget model and its control on both checkers before changing
the translation. With 0.0.24, adapting termination to `process.exit()` produces
`Program` and `ProgramCode`, a different configuration and JavaScript identity
comparison for arrays. A separately allocated equal sequence fails the new
translation. Keep the artifact alias until the translated properties and
controls agree across the inventory.

### Reviewing model evidence

Use [the evidence grades](0012-tla-verification.guide.md#grade-the-evidence)
when describing a result. The following checks require review beyond the
runner's verdict.

- Trace a changed rule to the model definition, configured property and
  scenario. Follow the model's source references back to the rule. Check
  that the [premise holds](0012-tla-verification.guide.md#pair-rules-and-properties)
  in that clean scenario under its fairness assumptions.
- `pnpm run check` compares the [rule index](0023-model-pairing.guide.md)
  with definitions, configurations, scenarios and mutants. Classify new
  predicates, including those in bridges. An unindexed predicate without a
  backlink may still need to become a configured property.
- Compare the scenario inventory, bounds and assumptions with the claim.
  Verify that the intended model and properties were loaded.
- Review whether the mutation represents the intended product fault.
  Replay establishes a violating model behaviour. For a conjunction inspect
  which clause failed and how the observed state maps to the rule.
- For a claim spanning models, identify the refinement or joint check.
  Keep effects observed only by the adapter or an API test within the
  scope of that observation.

### Inspecting a StreamBatch trace

Follow [the stream item boundary](0010-incremental-delivery.guide.md#verification-and-completion)
to [StreamBatch](../packages/execution/tla/StreamBatch.tla), its
[configuration](../packages/execution/tla/StreamBatch.cfg) and the
[two scenarios](../packages/execution/tla/oracle.checks.mjs).
Run these commands from the repository root.

```sh
pnpm --filter ./verification run models:witness --keep
pnpm --filter ./verification run models StreamBatch
pnpm bounds -t 'model Stream'
```

The [witness command](../verification/model-witness-cli.mjs) prints a
directory under `.scratch/bounds/` with `evidence.json` and the module, configuration
and `output.txt` for each search. Omit `--keep` to remove temporary files
on exit. The [runner](../verification/model-witness.mjs) first checks all
configured properties on a clean copy. The evidence identifies the scenario,
[paired rule and property](0023-model-pairing.guide.md) for each probe. Each probe starts from the same
source and scenario, adds one operator and checks it alone. Preserve
`Spec`, including fairness. Require the checker to identify that copy,
the exact probe violation and the expected trace. A disabled probe must
pass a complete search with the same distinct state count as the clean
run. The trace checks target the pinned kit checker's output.

- In `StreamBatch.tla-nonNull/LoaderNull`, find `StartLoader(2)` followed by
  `FailNonNull(2,TRUE)`. The state violates `NoLoaderNull`. The second
  loader returned null, its item is `"nonNullFail"` and the third is
  `"cancelled"`. This witnesses the premise of `LoaderNullEnforcesBoundary`.
- In `nullable`, `Required = FALSE` disables that same premise. Count this
  as a control. Non-null failure, prefix protection after such a failure
  and suffix cancellation cannot be triggered in this scenario.
- In both `StagedPrefix` traces, only loader two returns null. Inspect
  `ValidBatchEmission` at `FinishBatch`. The required batch emits one
  item, reports failure at two and drops the first item's staged child.
  The nullable batch emits all three positions and retains the child.
  The model fixes the batch at three and only the first can stage a child.

The separate model command checks the [mutants](../packages/execution/tla/stream-batch.mutants.mjs).
To inspect the boundary mutant separately, copy the `nonNull` clean
directory, apply its `find` and `replace` pair and retain only
`LoaderNullEnforcesBoundary` among the configured properties. Run the
kit checker there with one worker. Look for the index where the loader
returned null and the item is `"ok"`. It may differ from the probe's
index. Never use a mutant trace as a clean witness.

#### Other witness obligations

The [probe inventory](../verification/model-witness-cases.mjs) names the
module filename, scenario, configured property kind and name. Each probe
selects a particular trigger. Coverage is limited to these cases.

- [HTTP batching](../packages/runtime/tla/HttpBatch.tla) chooses its limit
  in `Init`. Witness `Bounded` at saturation for each of 1, 2 and 3 active
  members. Reaching two or three requires the host turn. Larger limits
  and batches are outside this model. The [controls](../verification/__tests__/model-witness.test.mjs)
  separately disable loader two and hard-code the HTTP start guard to one.
  In each copy the corresponding probe passes and supplies no witness.
- For [Mutation](../verification/tla/Mutation.cfg) check
  `effectsInDocumentOrder` on a transition. Forbid a new second effect
  with the first already present. Inspect both sides of
  `writeEffect("second",FALSE)` to see the set grow from one to two.
- For [Subscription](../verification/tla/Subscription.cfg) check the
  `returnRequested` premise of `sourceIsCleanedUp` on a fair behaviour.
  The probe `[]<>~P` fails on a behaviour that eventually stays in `P`.
  Require subscription creation, unsubscribe with cleanup still pending,
  `returnSource`, `finishReturn` and terminal stuttering. No events arrived
  and no nonstuttering `Next` remains enabled, so the repeated state
  satisfies every weak fairness obligation. The control with `P` equal to
  pending cleanup must pass. Remaining there forever would leave
  `returnSource` continuously enabled. Removing just its weak fairness
  assumption in a test copy admits that pending cycle. A finite prefix
  cannot settle this question. These probes handle terminal stuttering only.

#### Composition and API coverage

[IncrementalStream](../packages/execution/tla/IncrementalStream.tla) and
[IncrementalDefer](../packages/execution/tla/IncrementalDefer.tla) project
the [same scheduler](../packages/execution/tla/IncrementalSchedule.tla)
onto installed oracle variables. Check `Safety` and `Observations` on those
histories, including publication, completion and cleanup where applicable.
The scheduler owns the queue, wire and published data. The oracles observe
them without independent writes. [BreadthConformance](../packages/execution/tla/BreadthConformance.tla)
checks `Refines` against the response specification. The SDL bridges compare
[publication and ordered fields](../packages/schema/tla/SdlBuildTypeSystem.tla)
and [successive batch boundaries](../packages/schema/tla/SdlBuildExtensions.tla)
with TypeSystem.

No joint transition connects StreamBatch to the scheduler or LoaderScope.
Compare the [two API projections](0004-conformance-and-verification.explainer.md#model-derived-schedules)
for loader results, visible prefix and termination. The handoff from a
loader result to a published stream payload is exercised through the API.
A matching payload alone cannot establish internal suffix cancellation,
staged child disposal or progress of the combined protocols.

### Choosing scenarios

Run the `AdmissionProof` filter for changes to static validation reuse.
The [admission model](../packages/runtime/tla/admission-proof.ts) explores
three successive requests against one retained document and schema environment.
It compares stored passes with an independent history of required identities
and successful outcomes. The probes cover the standard obligations, subsets
of A and B, a fresh B closure, errors, cutoff, eviction, a foreign proof and
changes of source, profile, policy, schema, hooks or selected operation.
Requests for another owner cannot consume or replace the tracked passes.
Separate branches check schema provenance and parser bounds (LLP 0018).

The [loader-scope model](../packages/execution/tla/LoaderScope.tla) is discovered
through the same package scan. Its local scenario definitions in execution's
`oracle.checks.mjs` require no installed oracle imports. Run `LoaderScope` to check
caching, fan-out and epochs. The full gate includes all eight scenarios and
isolates every configured property with its mutation driver. Bounds and exclusions
remain in the execution model guide, with the runtime contract in LLP 0019.

The `DeliveryDeadline` filter also checks the fast/generic list-admission expiry owner in
[delivery-deadline.ts](../packages/execution/tla/delivery-deadline.ts), including
separate ordinary/loadable, generic-path and list/item-nullability choices,
immediate queued and admitted lazy/promise descendant cutoff before pending
capture, preservation of previously recorded child timeouts and unrelated pending
errors even when a required list bubbles to the root. Iterator reads select
success, synchronous throw or asynchronous rejection before that cutoff. Isolated
needles capture pending descendants in each failing-read path. Its generated
artifacts and isolated mutation needles participate in the same full gate.
Run the `AsyncCursor` and `BatchSignals` filters for changes to
[asynchronous list cursor handoff](../packages/execution/tla/AsyncCursor.tla)
and [batch resolver signal lifetimes](../packages/execution/tla/BatchSignals.tla),
and `IncrementalLifecycle` for
[incremental lifecycle and `maxFieldErrors` termination](../packages/execution/tla/IncrementalLifecycle.tla).

LLP 0008 runs the pinned validation kit for Spec §5 rule verdicts. The
[composition model](../packages/validation/tla/README.md) checks independent
rule control during a shared traversal.

Run the `SdlBuild` filter for reservation, publication and sequential
extension checks. The [extension companion](../packages/schema/tla/SdlBuildExtensions.tla)
compares every batch boundary with the pinned TypeSystem verdict, ordered
members and operation roots. Check local eligibility and proof recovery
separately. Keep the fixture bounds in the schema model guide.

### Installed models

The full spec gate stages installed oracle modules beside the breadth,
incremental and SDL bridge models. The pinned kit has no incremental
protocol. The separate Defer and Stream projections
exercise the upstream operators through safety and temporal conjunctions
(LLP 0010). Include the direct comparisons in the shared model gate.

The gate also checks all configured properties of the installed Mutation
and Subscription scenario modules. The package publishes their TLA+
modules but omits source mutants and configs. The checked-in configs select
the upstream properties. The breadth and overlapping-event models cover
gqqql's scheduling policies.

## Checking runtime helpers

`pnpm bounds models` and `pnpm bounds discover` run two
[program checks](../verification/bounds/programs.mjs) after the
[API schedules](0004-conformance-and-verification.explainer.md#model-derived-schedules).
They take declarations from the runtime source with the TypeScript parser.
Keep function bodies intact and export only the model actions and invariants.
Each control changes one site in memory or in a temporary service directory.
A compilation error, timeout or unrelated failure cannot satisfy a control.

- Compile `resolveBatching` with an action for each of −1, 0, 1 and 2.
  Observe the returned limit and default concurrency or a range error.
  Allowing zero must violate the invariant on the zero action.
- The service checker compares overlapping calls to `prepend`'s iterator
  return method with possible serial orders. Suspend the source cleanup and
  count its starts, saturating at two. Moving the closed flag past the await
  must produce a non-linearizable history with two starts.

These checks cover the extracted functions in bounded environments. Keep the
Vitest tests for real host behavior, wiring and observable results.

## Verification and completion

Run `pnpm --filter ./verification run conformance` and
`pnpm --filter ./verification run models`. The model gate checks that a mutant
isolates each configured local property. For registry changes, also run
`pnpm --filter ./verification run conformance:trusted` after ordinary
conformance to compare its introspection, coercion and execution reports.
