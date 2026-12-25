# GraphQL conformance checks

This private workspace compares [gqqql](../README.md) with the pinned
`graphql-tla` reference and runs the [TLA+ models](../llp/0022-gqqql-verification.guide.md#model-runner).

## Reusing the verification approach

The [LLP workflow](../llp/0002-using-llp.guide.md),
[TLA+ method](../llp/0012-tla-verification.guide.md) and
[property-based fuzzing guide](../llp/0021-property-based-fuzzing.guide.md)
are independent. Each describes the inputs another project supplies.
The [shared harness](harness/) contains the reusable JavaScript modules.
The [bounds suite](bounds/) and [mutation adapter](gaps/) show one application.

## Setup

Use a current patch of [Node 22 or 24](../.github/workflows/ci.yml) and the
pnpm version in [package.json](../package.json). Run `pnpm install --frozen-lockfile`
and all commands below from the repository root. [Generated bounds](#run-generated-bounds)
run against source.

## Reproduce the reports

```sh
pnpm run build
pnpm --filter ./verification run conformance:built
```

The [adapter](adapter.mjs) runs the built packages against reference cases.
The [runner](kit.mjs) replaces the local [reports](reports/) only after all
stages pass.

Ordinary execution errors omit source locations, so a passing run can show
failures for `errorLocationsPresent`. For operations with fragment arguments,
the kit reports the same advisory under the INFO check `fragmentArguments`.
The runner accepts no other fragment argument failures.
The [report guide](../llp/0022-gqqql-verification.guide.md#report-coverage)
explains which checks have no applicable cases.

| To investigate | Open |
| --- | --- |
| Executable documents and schema syntax | [Parsing](reports/parse.json) |
| Schema construction, extensions and introspection | [Schema](reports/schema.json), [introspection](reports/introspect.json) |
| A coordinate such as `Query.stock` | [Syntax](reports/coordinate-parse.json), [resolution](reports/coordinate.json) |
| Whether an operation is valid | [Validation](reports/validate.json) |
| Values passed to resolvers | [Input coercion](reports/coerce.json) |
| Responses, errors and subscriptions | [Execution](reports/execution.json) |

The [shim subscription check](subscription-propagation.mjs) runs before
reports are replaced. It compares 51 synchronous outcome combinations for
`noPropagation` with the pinned reference. The native execution report
continues to skip that experimental option.

## Other checks

The [published examples](spec-examples/README.md) pair each numbered block
with the rule it illustrates. The models explore different orders of events,
such as which resolver finishes first.

| Model and command | What can go wrong? |
| --- | --- |
| [Schema construction](../packages/schema/tla/README.md) | Splitting extensions into batches changes the resulting schema. |
| [Validation](../packages/validation/tla/README.md) | One rule skips callbacks that another rule still needs. |
| [Request admission](../packages/runtime/tla/README.md) | A cached check belongs to a different schema or policy. |
| [Execution](../packages/execution/tla/README.md) | A cancelled operation publishes a late result. |

The pinned comparison protocol doesn't cover `@defer` or `@stream`.
The [incremental delivery models](../packages/execution/tla/README.md#incremental-delivery)
compare payloads directly with the upstream TLA+ definitions.

## Run generated bounds

Run `pnpm bounds discover` for the [automated checks](../llp/0004-conformance-and-verification.explainer.md#automated-discovery)
used on pull requests and pushes to main. Copy the seed command from the
Actions summary to repeat the run locally, including the sampled mutations.

Use `pnpm bounds models` to replay [model-derived schedules](../llp/0004-conformance-and-verification.explainer.md#model-derived-schedules)
and inspect the reported states, transitions and consecutive transition pairs.
The JSON report lists `missingPairs` with both actions and endpoint IDs.

For just the properties, use `pnpm bounds` for the fixed seed or `pnpm bounds fuzz`
for outcome-biased and greybox mutational exploration with a fresh seed (add `--uniform`
to compare ordinary draws, `--feedback` for in-process V8 branch-discovery feedback, or
`--coverage` for V8 coverage; pass the saved `exploration.json` to
`pnpm bounds oracles --guide FILE` or `pnpm bounds gaps --guide FILE`). On failure,
copy the printed `pnpm bounds replay` command to check a fix.
See `pnpm bounds --help` and [LLP 0004](../llp/0004-conformance-and-verification.explainer.md#generated-bounds)
for the full command list, seed selection and property definitions.

## Generate inputs from TypeScript

Start with the [type projections](bounds/inputs.ts) and the
[runner domains](bounds/domains.mjs). Pass a type or parameter symbol from
the checked program to `typeInputs`. Supply representative values for
unbounded fields and factories for live objects. Register the result in
the suite's `inputs` map. In a [property](bounds/decoded.mjs), set `inputs`
to that domain and use `predicate(sample, observe, invoke, args)`.
`sample` is the extra fast-check fixture. `args` describes the generated
arguments for replay, while `invoke(target, ...prefix)` passes fresh values
to the target. Check the result against the public contract.

```sh
pnpm bounds -t 'deadline settled'
pnpm bounds trace 'context deadline settled' 0
pnpm bounds -t 'decoded operation body|nested runner options|Fetch '
```

In a trace, `args: []` omits the argument and `args: [undefined]` supplies
one. A fixture label represents a runtime object. Changes to a domain can
change input indices and shrink paths. Replay checks the saved input for
identity. See [LLP 0004](../llp/0004-conformance-and-verification.explainer.md#typescript-inputs)
for mandatory coverage and work limits.

## Check TypeScript output shapes

Run `pnpm bounds -t 'native syntax records'` to check parser outputs and
print round trips. Use `pnpm bounds oracles -t bounds-native-syntax-records`
to see which input histories reached each public node kind. Add fixtures
to the [syntax property](bounds/syntax.mjs) when extending the AST.
[LLP 0004](../llp/0004-conformance-and-verification.explainer.md#typescript-outputs)
describes what the shape checks cover.

## Connect a model to the harness

The [cyclic gate test](__tests__/cyclic-schedules.test.mjs) is a small example
without a GraphQL dependency. Use the [harness](harness/) with the Vitest,
fast-check and tla-ts versions in [verification's manifest](package.json).
For a standalone Vitest file with local model and driver maps, register them as follows.

```js
import { properties } from './harness/property.mjs';
import { scheduleProperties } from './harness/schedules.mjs';
import { boundsTests } from './harness/vitest.mjs';
import { models, drivers } from './subjects.mjs';

const suite = properties();
await scheduleProperties(suite, models, drivers);
boundsTests(suite.checks, { seed: 20604 });
```

Use `traversal: 'pairs'` for cycles. A driver must accept every generated
prefix and release pending work. The [suite entry point](bounds/bounds.test.mjs)
shows how to save failures and request a coverage report. For a separate
Oracles suite, reuse the registered checks and keep source ownership and
law declarations in the [Oracles test](gaps/bounds.test.mjs).

## Inspect individual bounds inputs

Use `pnpm bounds list` to find a property and its input range. For example,
trace a blocked context whose caller stops abort propagation, then check
all inputs and required checkpoints for that property.

```sh
pnpm bounds trace "context caller settled" 3
pnpm bounds oracles -t bounds-context-caller-settled
```

[Oracles](../llp/0004-conformance-and-verification.explainer.md#tanstack-oracles)
runs separately from the ordinary suite. Discovery checks each distinct input
from the fixed seeds and the printed seed once per property. Repeat those
histories with `pnpm bounds oracles --seed 12345`. Use
`pnpm bounds trace PROPERTY INDEX --seed 12345` for one draw.
For additional Vitest flags use
`pnpm run test:bounds` or `pnpm run test:bounds:oracles`.

## Compare branch coverage

Run `pnpm bounds coverage` and open `files.json` in the printed directory.
Pass `--seed N` to repeat the generated inputs from a discovery run.
The `owned` column marks targets eligible for the mutation survey.
In `branches.tsv`, match the one-based line and column and zero-based
outcome slot to the branch map in `bounds/coverage-final.json` or
`other/coverage-final.json`. [LLP 0004](../llp/0004-conformance-and-verification.explainer.md#branch-coverage)
explains the four groups and how to include published examples.

## Investigate mutation gaps

A test can reach batch cancellation without an active sibling. To check the
effect, hold a sibling open and inspect its signal before releasing it.
Run the calibration controls, then try a small sample in the affected file.

```sh
pnpm bounds gaps --controls
pnpm bounds gaps --source packages/runtime/src/batching.ts --sample 2
```

Open `groups.md` for the overall ranking and `summary.md` for details.
Large surveys link to individual batches. Copy a mutation ID into
`pnpm bounds gaps --only ID` to repeat it. For discovery reports, include
the printed `--seed=N` to replay the same inputs. The survey groups inputs
to reduce worker memory. Use the trace command in `groups.md` for the exact
assertion failure. Add `--individual` to audit reach, timeouts and work
limits one input per test. Calibration checks the recorded witnesses by
default. Run `pnpm bounds gaps --controls --individual` to exercise the
full fixed suite against those faults. See [mutation gaps](../llp/0004-conformance-and-verification.explainer.md#mutation-gaps)
for the full survey and how to interpret the results.
