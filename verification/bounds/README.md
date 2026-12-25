# Public entry points and bounds ownership

Use the [package manifests](../../packages/) to review supported imports.
The [built consumers](../export-consumers.mjs) check resolution, declarations
and README examples across the export maps. The [Oracles adapter](../gaps/bounds.test.mjs)
names implementation files for [mutation checks](../../llp/0004-conformance-and-verification.explainer.md#mutation-gaps).
An import can reach several files. Give a file ownership only when a property
asserts an effect of changing its behaviour. A source hit alone gives no such evidence.

## Runtime contracts

Read names below with the `@gqqql/` prefix. For a new export, identify its
source under `gqqql-source`, group aliases of that source and check the
observable contract before expanding ownership. Use `pnpm bounds gaps --list`
to see the current mutation targets. Run `pnpm bounds coverage --seed 20604`
for the [package and branch comparison](../../llp/0004-conformance-and-verification.explainer.md#branch-coverage).
Use `packages.json` for missing files, then inspect `branches.tsv` to distinguish
paths covered only by other suites from paths missed by both.

| Entry | Observation or separate evidence |
| --- | --- |
| `ast` | [Syntax](syntax.mjs) checks the public node shapes. [Visitor](visitor.mjs) checks the two narrowing guards against positions in executable documents, including named fragments, fragment spreads and inline fragments. |
| `builder` | [Builder](builder.mjs) checks callback identity, arity, alias metadata, argument presence and values during execution. Compare nested type expressions with authored SDL and reject copies at argument construction. [Composition](builder-types.mjs) checks loadable objects, subscriptions, OneOf constraints and merging repeated definitions. |
| `builder/dev` | [Writer histories](builder-types.mjs) and [writer tests](../../packages/builder/src/__tests__/dev.test.ts) check one write, path, canonical SDL, completion identity and failures. File I/O belongs to the supplied writer. |
| `errors` | [Error records](inventory-errors.mjs) count native columns independently, check location and coordinate precedence and recover the cause only on the original response. Compare marked and unmarked scalar failures during formatting. [Disclosure tests](../../packages/errors/src/__tests__/index.test.ts) check safe marking and wrappers. |
| `visitor` | [Traversal and folding](visitor.mjs) compare ordered paths with a structural walk, filter each member's callbacks independently and check bottom-up edits, input preservation and identity of unchanged branches. [Unit tests](../../packages/visitor/src/__tests__/index.test.ts) cover stack depth and reentrancy. |
| `query-parser`, `schema-parser`, `printer` | [Syntax records](syntax.mjs), [malformed inputs, recovery and printing](grammar.mjs), [grammar examples](../spec-examples/README.md) and [printer tests](../../packages/printer/src/__tests__/index.test.ts) check separate grammar and rendering obligations. |
| `schema` | [Schema histories](schema.mjs) compare extensions with fresh builds. [Construction and views](schema-views.mjs) check configuration, introspection, inherited obligations, coordinates and rule subsets. [Greybox SDL](greybox-graphql.mjs) mutates live schemas and extension batches against shim parity and introspection round trips. |
| `validation` | [Validation](validation.mjs), [rule composition](validation-shapes.mjs), [operation limits](operation-limits.mjs) and [greybox validation ASTs](greybox-graphql.mjs) check fragment scope, error order, argument equality, response shapes and pre-write rejection. |
| `values` | [Coercion](coercion.mjs) checks enum bindings, missing and null values, sparse argument lists and nested failures. Retry compiled plans after errors. |
| `execution` | [Resolver metadata](resolver-views.mjs), [execution paths](execution-paths.mjs), [host combinations](host-combinations.mjs), [execution combinations](execution-combinations.mjs), [deep combinations](deep-combinations.mjs), [field-policy reference cost oracle](field-policy-oracle.mjs), [greybox execution ASTs](greybox-graphql.mjs), [incremental delivery](incremental.mjs) and [cancellation](cancellation.mjs) cover dispatch, lifetime, ordering, cost accounting, cleanup and projections. |
| `runtime`, `runtime/runner`, `runtime/fetch`, `runtime/websocket` | [Admission](admission.mjs), [decoded operations](decoded.mjs), [trusted documents and policy checks](runtime-paths.mjs) and [host resources](resources.mjs) cover requests and delivery. |
| `runtime/node`, `runtime/response` | [Controlled Node uploads and disconnects](node.mjs) and [negotiation and encoding](response.mjs) exercise the public adapters. Keep separate [Node wire tests](../../packages/runtime/src/__tests__/node.http-wire.test.ts) for real sockets. |
| `graphql-js` and its runtime subpaths | [Language and errors](shim-language.mjs) include `isObjectLike`, source spans and traversal. [Schemas](shim-schema.mjs), [validation](shim-validation.mjs), [values](shim-values.mjs), [default boundaries](shim-defaults.mjs), [generated default histories](shim-default-histories.mjs), [coercion](shim-coercion.mjs) and [execution](shim-execution.mjs) complement the [compatibility checks](compatibility.mjs). Group aliases and re-exports by implementation. Keep version exports under packaging checks. |

## Typed APIs

Use [type tests](../../llp/0001-project-setup.guide.md#tests-type-tests-and-benchmarks)
for erased contracts. The [builder tests](../../packages/builder/src/__tests__/index.test-d.ts)
exercise inferred defaults, wrappers, resolver signatures and profiles.
[Execution](../../packages/execution/src/__tests__/resolvers.test-d.ts),
[loader](../../packages/execution/src/__tests__/resolver-values.test-d.ts),
[validation](../../packages/validation/src/__tests__/index.test-d.ts),
[runner](../../packages/runtime/src/__tests__/runner.test-d.ts) and
[transport](../../packages/runtime/src/__tests__/transport.test-d.ts)
tests check their public signatures. A negative type test for replacing a
folder node with the wrong kind would complement the built `NodeByKind` import.

These shim paths and their `.js` aliases export only types. The built
consumers check imports. Use the [execution](../../packages/graphql-js/src/__tests__/index.test-d.ts)
and [language](../../packages/graphql-js/src/language/__tests__/index.test-d.ts)
type suites for more specific assertions.

| Path under `@gqqql/graphql-js/` | Type-test candidate |
| --- | --- |
| `execution/ExecutionArgs`, `execution/Executor`, `execution/incremental/IncrementalExecutor` | Assignment of request fields and ordinary, initial and subsequent result shapes |
| `language/reducer` | Kind-specific reducer callbacks |
| `utilities/typedQueryDocumentNode` | Variable and result inference and executable-only definitions |

Exclude `/internal` and `/internal/introspection` from this public inventory.
Their [integration contracts](../../llp/0003-package-architecture.explainer.md#dependency-graph)
are exercised through consuming packages.
