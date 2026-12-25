# @gqqql/graphql-js

`@gqqql/graphql-js` runs [GraphQL](https://spec.graphql.org/September2026/) operations with gqqql through a subset of the GraphQL.js 17.1 API.

## Implementation

A server plugin might check `schema instanceof GraphQLSchema` before it
runs a query. The shim shares constructors across ES modules, CommonJS
and [deep imports](#import-paths), so the check works even when the plugin
imports the class from a different entry point.

The shim wraps native schemas and builds syntax nodes and resolver metadata
on demand. A resolver that only reads its arguments doesn’t need a copy
of the query’s entire abstract syntax tree (AST).

The [compatibility guide](https://github.com/kitten/gqqql/blob/main/llp/0011-graphql-js-shim.guide.md)
describes the adapters. The [consumer inventory](https://github.com/kitten/gqqql/blob/main/llp/references.md#shim-compatibility-evidence)
lists integrations covered by tests.

## Quick start

```sh
pnpm add @gqqql/graphql-js
```

```ts
import { buildSchema, graphql } from '@gqqql/graphql-js';

const schema = buildSchema('type Query { price(sku: ID!): Int }');
const prices = new Map([['tea', 350], ['coffee', 425]]);

const result = await graphql({
  schema,
  source: 'query Price($sku: ID!) { price(sku: $sku) }',
  variableValues: { sku: 'tea' },
  rootValue: {
    price: ({ sku }: { sku: string }) => prices.get(sku),
  },
});

console.log(JSON.stringify(result)); // {"data":{"price":350}}
```

The default resolver calls `rootValue.price` with the coerced arguments.
For an unknown SKU, `prices.get` returns `undefined`. The response contains
`"price": null` because the schema definition language (SDL) declaration
uses `Int` for the price, which allows null.

## Behavior

### Differences from GraphQL.js 17.1

Check which [imports](#import-paths) your dependencies use before switching.
The shim doesn’t support `graphql-jit`, Mercurius JIT mode or arbitrary
GraphQL.js internals. Standalone calls bypass the native runner’s request
limits and error masking. A resolver error can expose its message to clients.

| Surface | GraphQL.js 17.1 | gqqql shim |
|---|---|---|
| Parsed documents | Ordinary AST objects with locations by default | The parser builds AST views on demand and omits `loc`. Only documents parsed by the shim reuse their native conversion. You can replace `SelectionSetNode.selections` before passing the document to validation or execution. After that, edits through `visit` produce a new document. |
| Errors | Validation and execution can refer to AST nodes and source locations | Results contain `GraphQLError` instances. The shim computes parser locations on access and preserves supplied nodes, locations and paths. Custom literal and introspection depth errors include `extensions.coordinate` when available. Wording can differ. The shim shortens long names, literals and scalar messages without reducing `maxErrors`. |
| Schemas | Type classes directly hold configuration and resolvers | Field resolvers are writable. The underlying native schema is read-only. With or without SDL, the shim exposes applied directives and required AST properties such as field and input types. Optional members can be absent. Caller-supplied AST nodes retain their identity. Structural AST rewriting, `mapSchema`, merging and stitching are unsupported. |
| Execution | The executor passes resolver metadata as data properties on `info`. | The shim passes `(source, args, context, info)` with the original context. Spreading `info` reads its [lazy properties](https://github.com/kitten/gqqql/blob/main/llp/0011-graphql-js-shim.guide.md#lazy-resolver-info). Native resolvers use a [different field interface](https://github.com/kitten/gqqql/blob/main/llp/0009-execution.guide.md#per-object-resolver-info). |
| Scalar errors | Custom scalars can throw a `GraphQLError` with public metadata. | Literal validation preserves the error. Variable and output conversion copy explicit extensions, bound the public message to a 1,024-code-unit prefix plus a truncation marker and preserve the thrown error as `originalError` and `cause`. Engine paths and coordinates take precedence. Variable failures without a code receive `BAD_USER_INPUT` during execution. Other variable and serialization exceptions retain generic diagnostics. |
| Large numeric ID defaults | Prints exponent-form numbers as bare tokens | Quotes exponent spellings such as `"1e+21"` so the printed ID stays valid when parsed again. |
| Execution options | Supports a variable coercion error limit | Execution reports the first variable failure and offers three opt-in [execution limits](#execution-limits). |
| Returned errors | Returning an `Error` fails its field or list item. Subscription setup errors include the root response key in the path. | The shim preserves the returned error as `originalError` and skips descendant callbacks. Subscription setup errors omit `path`. Native execution treats returned errors as ordinary values. See [returned error tests](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/__tests__/execution.returned-errors.test.ts). |
| Writable field resolver hooks | Read when resolving each field position | The shim [reads the hooks at the start of execution](https://github.com/kitten/gqqql/blob/main/llp/0011-graphql-js-shim.guide.md#resolver-routing-by-coordinate). Changes during a request apply to later executions. |
| Null variable in `@include` or `@skip` | Coercing a null variable for `@include(if:)` or `@skip(if:)` raises an execution error, even when a non-null variable default makes the use valid. | Field collection reads the coerced variable directly. Null excludes the selection for `@include` and keeps it for `@skip`. See [LLP 0009](https://github.com/kitten/gqqql/blob/main/llp/0009-execution.guide.md#field-plans). |
| Async iterable list results | Ordinary `execute` can consume an async iterable for a list field. | Ordinary `execute` supports synchronous iterables for list fields. The incremental executor accepts async iterables, including streamed enum values and objects with `isTypeOf`. |
| Validation | Standard rule visitors and custom rules use the GraphQL.js traversal | Built-in checks use gqqql validation. Custom visitors receive the shim’s `ValidationContext` and `TypeInfo`. With default options, the shim can reuse successful checks for the same parsed document, schema and rules. Visitors combined with `visitInParallel` run on every call. |
| Extra validation rule errors | Extra and specified rule errors are interleaved in document traversal order. | The shim reports specified rule errors first. With `maxErrors`, [different errors can reach the caller](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/__tests__/index.test.ts). |
| Directive and alias-conflict errors below a leaf | The alias conflict comes first. | The unknown directive comes first. With [`maxErrors: 2`](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/__tests__/index.test.ts), the first two errors concern the leaf and the unknown directive. |
| Field merge work budget | `OverlappingFieldsCanBeMergedRule` ends validation with `Validation aborted.` after a bounded amount of merge work. Errors reported earlier in its traversal are kept. | `validate` returns `Validation aborted.` alone when the native merge work budget is exhausted. Calling the rule directly throws. Reusing a large fragment can exceed the [field merge budget](https://github.com/kitten/gqqql/blob/main/llp/0011-graphql-js-shim.guide.md#field-merge-budget) even when [GraphQL.js accepts it](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/__tests__/validation.merge-budget.test.ts). |
| Incremental delivery | GraphQL.js exposes current and legacy incremental APIs | `experimentalExecuteIncrementally` adapts the current format. The shim has no legacy incremental API. Validation checks `@defer` and `@stream` on every schema without enabling delivery. It reports a subscription root violation once. Ordinary coercion handles mistyped label and condition literals. Below the subscription root, `if: null` disables a directive with a nullable condition. GraphQL.js rejects that value. |
| Feature profiles | GraphQL.js exposes standalone fragment argument and incremental entry points. | The standalone shim supports fragment arguments and incremental execution. A wrapped runtime schema retains its [feature settings](https://github.com/kitten/gqqql/blob/main/llp/0017-feature-profiles.guide.md#profile-boundaries). |
| Exports and identity | GraphQL.js ships its full public surface and internal module layout | The [export map](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/package.json) lists all supported import paths. Other paths fail to resolve. |

### Request limits

Use separate calls to configure all three stages. The example adds a rule to
the standard checks and runs the operation only after validation succeeds.
The numbers are illustrative.

```ts
import {
  buildSchema, execute, GraphQLError, parse, specifiedRules, validate, type ValidationRule,
} from '@gqqql/graphql-js';

const schema = buildSchema('type Query { prices: [Int] }');
const document = parse('{ prices }', {
  maxSourceLength: 262_144, maxTokens: 5_000, maxComments: 1_000,
});
const noAliases: ValidationRule = context => ({
  Field(node) {
    if (node.alias) context.reportError(new GraphQLError('Aliases disabled', { nodes: node }));
  },
});
const errors = validate(schema, document, [...specifiedRules, noAliases], { maxErrors: 20 });
if (errors.length === 0) {
  const controller = new AbortController();
  const result = await execute({
    schema, document, rootValue: { prices: [350, 425] },
    abortSignal: controller.signal,
    options: { maxFieldErrors: 20, maxNestedListExpansion: 50_000, maxResponseNodes: 100_000 },
  });
  console.log(result.data);
}
```

- **Parsing** throws on invalid syntax or a limit breach. The fixed nesting
  guard allows 256 active grammar constructs. Source length (UTF-16 code
  units), significant tokens and comments are unlimited by default.
  `maxLexicalTokens` takes precedence over `maxTokens`. Comments count
  separately from significant tokens.
- **Validation** returns up to 100 errors by default, then adds a truncation
  diagnostic if another occurs. Generated excerpts are bounded individually.
  Explicit rule errors stay intact and there is no aggregate text cutoff.
  The fixed field merge work limit can end validation with a single
  `Validation aborted.` error. Standard rules include introspection depth
  checks. Suggestions are omitted. Passing a rule array replaces the defaults.
- **Reuse** the same parsed document, schema and rule functions for repeat
  requests. Successful checks can be reused, including custom visitors.
  Keep rules independent of request state. A check that invokes a custom
  literal hook runs again. Variables are coerced on each execution.
  Execution reports the first variable coercion failure even when
  `options.maxCoercionErrors` is supplied.
- **Cancellation** belongs to the host. Call `controller.abort()` on
  disconnect or timeout and pass the signal from `info.getAbortSignal()`
  to downstream operations that support cancellation.

`graphql` and `graphqlSync` accept the same execution `options` and
`abortSignal`. They use their own parser and validation defaults.

#### Execution limits

Set each option to a positive safe integer or `Infinity`. Omitted limits
are unlimited. The last permitted position or error is included.

| Option | What counts |
|---|---|
| `maxFieldErrors` | Field errors, including list item errors. A limit of one permits the first error. |
| `maxNestedListExpansion` | Each position introducing a second list on a path, even an empty or null inner list, and every field and item beneath it. Application and introspection counters start independently at the same limit. The native runner can configure them separately. |
| `maxResponseNodes` | All executed fields and list items together, including root fields, null positions and introspection. |

For a single field returning `[[1, 2]]`, the total is four and nested
expansion is three. A flat list only consumes the total. These limits
cannot bound response bytes, scalar contents or work already done by a
resolver. Keep pagination, input policies and request quotas in the host.

Counters span incremental patches and reset for each subscription event.
Exceeding a limit cancels outstanding work and closes active list iterators.
Before delivery the result has `data: null` and one error with
`extensions.code` set to `OPERATION_LIMIT_EXCEEDED`. After delivery starts,
the final update completes outstanding IDs with the error and `hasNext: false`.

#### Apollo Server 5

The [Apollo consumer checks](https://github.com/kitten/gqqql/blob/main/bench/compat/server-requests.mjs)
use a package override so Apollo, GraphQL Tools and application imports of
`graphql` all resolve to one built shim. Apollo 5.5 declares a GraphQL 16
peer range. This override is outside that range. The shim reports the 17.1 API.
With a schema and rule already defined, configure the server as follows.

```ts
const server = new ApolloServer({
  schema,
  parseOptions: { maxSourceLength: 262_144, maxTokens: 5_000, maxComments: 1_000 },
  validationOptions: { maxErrors: 20 },
  validationRules: [noAliases],
  executionOptions: { maxFieldErrors: 20, maxNestedListExpansion: 50_000, maxResponseNodes: 100_000 },
});
```

Apollo passes `parseOptions` to parsing and `validationOptions` to the first
validation pass. With `maxRecursiveSelections` enabled, additional rules
run in a later pass without those options. A document cache hit can skip
both parsing and validation. Apollo forwards `executionOptions` as
`ExecutionArgs.options` on each operation. This configuration supplies no
request-specific abort signal. Apollo controls HTTP status, stack exposure
and formatting.

When migrating a schema, remove redundant declarations of built-in scalars.
Consumers that inspect v17 resolver variables should read
`info.variableValues.coerced`. Executable fragment interpolation in
`graphql-tag` can require `loc.source`, which shim parser views omit.

### Import paths

File imports work with or without `.js`. Directory imports also accept
`/index` and `/index.js`.

| Path after `@gqqql/graphql-js` | Examples |
|---|---|
| root, `/index`, `/index.js` | Root exports |
| `/graphql`, `/version` | `graphqlSync`, `versionInfo` |
| `/language` | `/language/ast.js`, `/language/kinds`, `/language/visitor`, `/language/printer` |
| `/language/parser` | Parser functions, `ParseOptions`, `Parser` |
| `/language/lexer` | `Lexer`, `LexerInterface`, `TokenKind`, `Token`, `createToken`, `isPunctuatorTokenKind`, `printCodePointAt`, `readName`, `checkTokenStart` |
| `/type`, `/type.js` | `/type/definition`, `/type/schema`, `/type/scalars`, `/type/directives` |
| `/error` | `/error/GraphQLError`, `/error/locatedError`, `/error/syntaxError` |
| `/execution` | `/execution/execute`, `/execution/values`, `/execution/ExecutionArgs` |
| `/validation` | `/validation/validate`, `/validation/specifiedRules`, `/validation/rules/KnownDirectivesRule` |
| `/utilities` | `/utilities/buildASTSchema`, `/utilities/printSchema`, `/utilities/TypeInfo` |
| `/jsutils/isObjectLike` | `isObjectLike` |

## API Reference

`graphql` and `graphqlSync` take source text. For a parsed document, use
`validate` before `execute` or `subscribe`. The native types in the adapter
signatures come from the corresponding `@gqqql/*` packages.

### `graphql(args: GraphQLArgs): Promise<ExecutionResult>`

Validates the schema, parses the source and checks the document before
execution. A failed check resolves to a result with `errors` and no `data`.

### `graphqlSync(args: GraphQLArgs): ExecutionResult`

Runs the same checks and throws if execution requires asynchronous work.

### `interface GraphQLArgs`

Supply a `source` string or `Source` in place of `ExecutionArgs.document`.

### `buildSchema(source: string | Source | { readonly body: string; }, options?: BuildSchemaOptions): GraphQLSchema`

Accepts SDL text or a source object. Invalid
syntax throws a `GraphQLError`, even if you skip construction checks.

### `interface BuildSchemaOptions`

With `assumeValid` or `assumeValidSDL`, construction errors surface during
schema validation. The `noLocation` flag has no effect on native schema
metadata, which stores no source locations.

### `parse(source: string | Source, options?: ParseOptions): DocumentNode`

A single document can contain both operations and type definitions.
Syntax errors throw a `GraphQLError` with the source position.

### `interface ParseOptions`

By default there’s no limit on source length, comment count or token count.
Fragment arguments are off.

`maxSourceLength` counts UTF-16 code units. `maxComments` limits comment
tokens. `maxLexicalTokens` limits significant tokens and takes precedence
over `maxTokens`. Nesting beyond 256 active grammar constructs produces a
syntax error at the opening token.

`fragmentArguments` enables fragment arguments and takes precedence over
its alias `experimentalFragmentArguments`. The parser accepts empty
selection sets and omits `loc` regardless of `allowEmptySelectionSets` and
`noLocation`. The `lexer` option accepts a custom lexer.

### `validate(schema: GraphQLSchema, documentAST: DocumentNode, rules?: readonly ValidationRule[], options?: ValidationOptions): readonly GraphQLError[]`

An empty array means validation passed. Passing `rules` replaces the defaults.
To add a rule, include `...specifiedRules` in your array.

### `interface ValidationOptions`

`maxErrors` caps the number of validation errors at 100 by default. If another error occurs,
the shim appends a message reporting that validation stopped.
Suggestions are omitted regardless of `hideSuggestions`. Custom validation
rules can read `allowEmptySelectionSets`. Enabling it turns off reuse of
completed checks.

### `execute(args: ExecutionArgs): PromiseOrValue<ExecutionResult>`

Pass a document you’ve already validated. The result can be synchronous
when all resolvers complete synchronously.

### `executeSync(args: ExecutionArgs): ExecutionResult`

Executes a parsed operation and throws if completion is asynchronous.

### `interface ExecutionArgs`

`operationName` selects an operation from `document`. Resolvers receive
`rootValue` as the parent of root fields and `contextValue` as their context.
`fieldResolver`, `typeResolver` and `subscribeFieldResolver` supply fallbacks
for fields, abstract types and subscription sources.

`abortSignal` carries cancellation. `hooks.asyncWorkFinished` runs after
tracked work settles. The shim accepts `hideSuggestions`, `enableEarlyExecution`
and `options.maxCoercionErrors` for compatibility. It omits suggestions and
uses native scheduling. See [request limits](#request-limits) for the three
execution ceilings and first-error coercion behavior.

### `subscribe(args: ExecutionArgs): PromiseOrValue<AsyncGenerator<ExecutionResult, void, void> | ExecutionResult>`

Setup errors return a single result. Otherwise each event produces one
result. Call `return()` on the generator when the client disconnects.

### `validateSubscriptionArgs(args: ExecutionArgs): readonly GraphQLError[] | ValidatedSubscriptionArgs`

After document validation, prepare a subscription once. Invalid schemas
throw before input coercion. Selection and
coercion failures return errors. Selecting a query or mutation throws a
`GraphQLError`. Preparation checks for one non-meta root field.

### `createSourceEventStream(args: ValidatedSubscriptionArgs): PromiseOrValue<AsyncIterable<unknown> | ExecutionResult>`

Open the raw source with the original context. Setup failures return
errors. Aborting during setup returns an error and closes a late source.
Once the source is returned, the caller owns iteration, ordering and cleanup.

### `executeSubscriptionEvent(args: ValidatedSubscriptionArgs): PromiseOrValue<ExecutionResult>`

Run one event independently. Spread the prepared arguments to pass a fresh
context and the event as the root. Each call has its own execution limits.
With `subscribe`, the original context serves every event.

Both subscription APIs support `@experimental_disableErrorPropagation` on
the operation. Declare the directive on `SUBSCRIPTION` in the schema before
validation. With this opt-in, a non-null error sets only the failing field
or list item to null and preserves its error path. Other operations retain
standard error propagation.

```ts
async function deliver(request: ExecutionArgs) {
  const args = validateSubscriptionArgs(request);
  if (!('schema' in args)) return { errors: args };
  const source = await createSourceEventStream(args);
  if (!(Symbol.asyncIterator in source)) return source;
  for await (const rootValue of source) {
    const contextValue = { loaders: makeLoaders() };
    await send(await executeSubscriptionEvent({ ...args, rootValue, contextValue }));
  }
}
```

### `experimentalExecuteIncrementally(args: ExecutionArgs): PromiseOrValue<ExecutionResult | ExperimentalIncrementalExecutionResults>`

For incremental delivery, read the first payload from `initialResult` and
iterate over `subsequentResults` for updates. Otherwise the call returns a
single execution result.

### `interface GraphQLResolveInfo`

For `{ author: user { name } }`, the `user` resolver sees `fieldName` set
to `"user"` and `path.key` set to `"author"`. The linked `path` also includes
list indices. `fieldNodes` contains the selections merged into this field,
and `parentType` is the concrete object type.

`getAbortSignal()` returns the signal for the resolver’s work, when available.
`getAsyncHelpers()` returns the [promise helpers](#interface-graphqlresolveinfohelpers).

### `interface GraphQLResolveInfoHelpers`

`track` registers pending work with the `asyncWorkFinished` hook.
`promiseAll<T>` returns `Promise<T[]>`. It calls `Promise.all` and tracks the
inputs when the hook is present, including work still pending after rejection.

### `version = "17.1.0"`

The GraphQL.js API version the shim targets.

### `versionInfo: { readonly major: 17; readonly minor: 1; readonly patch: 0; readonly preReleaseTag: null; }`

Use `versionInfo.major` to check the API generation without parsing a string.

<details>
<summary>Resolvers, results and execution hooks</summary>

Definitions in [execution](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/execution.ts).

### `responsePathAsArray(path: ResponsePath | undefined): (string | number)[]`

Lists response keys and indices from the root to the current field.

### `defaultFieldResolver(source: unknown, args: Record<string, unknown>, context: unknown, info: GraphQLResolveInfo): unknown`

Reads the matching property or calls it as a method on the parent value.

### `validateExecutionArgs(args: ExecutionArgs): readonly GraphQLError[] | ValidatedExecutionArgs`

Selects the operation and coerces its variables, returning arguments or errors.

### `interface ResponsePath`

A response key or list index linked to its parent path.

### `type GraphQLFieldResolver<TSource, TContext, TArgs = any, TResult = unknown> = (source: TSource, args: ValueMap<TArgs>, context: TContext, info: GraphQLResolveInfo) => TResult`

Computes a field value from its parent, arguments, context and execution details.

### `type GraphQLTypeResolver<TSource, TContext> = (value: TSource, context: TContext, info: GraphQLResolveInfo, abstractType: GraphQLAbstractType) => PromiseOrValue<string | undefined>`

Identifies the concrete object type of an interface or union value.

### `type GraphQLIsTypeOfFn<TValue, TContext> = (value: TValue, context: TContext, info: GraphQLResolveInfo) => PromiseOrValue<boolean>`

Tests whether a runtime value belongs to an object type.

### `interface ExecutionHooks`

A callback that runs when tracked asynchronous work finishes.

### `interface AsyncWorkFinishedInfo`

The validated execution arguments passed to `asyncWorkFinished`.

### `interface ExecutionResult<TData = Record<string, unknown>, TExtensions = Record<string, unknown>>`

The data, errors and extensions returned by an operation.

### `interface FormattedExecutionResult<TData = Record<string, unknown>, TExtensions = Record<string, unknown>>`

An operation result with errors in their serialized form.

### `interface ValidatedExecutionArgs`

Execution inputs with the selected operation, fragments and coerced variables.

### `interface ValidatedSubscriptionArgs`

Prepared subscription inputs. Preserve the schema, document, operation,
operation name and `variableValues` object when spreading the arguments.
Prepare again to change the operation or its inputs.

### `defaultTypeResolver: GraphQLTypeResolver<unknown, unknown>`

Resolves an interface or union using `__typename` or `isTypeOf`.

### `type InitialIncrementalExecutionResult`

The initial data and pending work for an incremental response.

### `type SubsequentIncrementalExecutionResult`

A follow-up response with patches or completion updates.

### `interface ExperimentalIncrementalExecutionResults`

An initial result paired with an asynchronous stream of updates.

</details>

<details>
<summary>Values and arguments</summary>

Definitions in [value](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/value.ts).

### `astFromValue(value: unknown, type: GraphQLInputType): ValueNode | null`

Returns a literal node or `null` if the input has no literal representation.

### `getArgumentValues(definition: GraphQLField<any, any> | GraphQLDirective, node: FieldNode | DirectiveNode, variableValues?: VariableValues | ObjMap | null, _fragmentVariables?: unknown, _hideSuggestions?: boolean): Record<string, unknown>`

Resolves field or directive arguments using variables and schema defaults.

### `getDirectiveValues(definition: GraphQLDirective, node: { readonly directives?: readonly DirectiveNode[]; }, variableValues?: VariableValues | ObjMap | null): Record<string, unknown> | undefined`

Returns coerced arguments for the first matching directive, if present.

### `getVariableValues(schema: GraphQLSchema, nodes: readonly VariableDefinitionNode[], inputs: ObjMap | null | undefined, options?: { maxErrors?: number; hideSuggestions?: boolean; }): VariableResult`

Returns `{ variableValues }` on success or `{ errors }` on failure. This call
has no default `maxErrors` cap. An `ObjMap` is a read-only record of string
keys and unknown values.

### `typeFromAST(schema: GraphQLSchema, node: TypeNode): GraphQLType | undefined`

Resolves a type reference against a schema, including list and non-null wrappers.

### `valueFromAST(node: ValueNode | null | undefined, type: GraphQLInputType, variables?: ObjMap | null): unknown`

Coerces a value node to an input type using the supplied variables.
This legacy utility reads only `defaultValue` for omitted input fields.
Use `getArgumentValues` or `getDirectiveValues` for v17 argument defaults.

### `valueFromASTUntyped(node: ValueNode, variables?: Readonly<Record<string, unknown>> | null): unknown`

Converts an input expression to a JavaScript value without schema coercion.

### `interface VariableValues`

Variable definitions, original inputs and coerced values.

</details>

<details>
<summary>Errors and source locations</summary>

Definitions in [error](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/error.ts).

### `printSourceLocation(source: Source, location: SourceLocation): string`

Formats a source position with the surrounding lines and a caret.

### `printLocation(loc: NonNullable<ASTNode['loc']>): string`

Formats a source excerpt at the start of an AST node.

### `syntaxError(source: Source, position: number, description: string): GraphQLError`

Creates a GraphQL syntax error at a source offset.

### `locatedError(cause: unknown, nodes?: ASTNode | readonly ASTNode[] | null, path?: readonly (string | number)[] | null): GraphQLError`

Associates a failure with the affected nodes and response path.

### `fromErrorRecord(error: ErrorRecord, source?: Source): GraphQLError`

Converts a native error to a `GraphQLError`. For a syntax error, `source`
provides the text for the error excerpt.

### `fromResponseError(error: ResponseError, cause?: unknown): GraphQLError`

Converts a response error to a `GraphQLError`. Both shim import modes use
the CommonJS build of `@gqqql/errors` to look up the cause. The ESM build
stores causes separately. If it formatted the error, pass the cause directly
or call `fromResponseError(error, responseErrorCause(error))` with
`responseErrorCause` from that same ESM instance.

### `interface GraphQLErrorExtensions`
### `interface GraphQLFormattedErrorExtensions`
### `interface GraphQLFormattedError`
### `interface GraphQLErrorOptions`
### `new GraphQLError(message: string, options?: GraphQLErrorOptions)`

Use `originalError` to inspect the cause on the server. The formatted
error includes `extensions`, so any data you put there can reach the client.

Definitions in [language/source](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/language/source.ts).

### `getLocation(source: Source, position: number): SourceLocation`

Pass a zero-based UTF-16 offset. The returned line and column start at 1.
A CRLF pair counts as one line break.

### `isSource(value: unknown): value is Source`
### `new Source(body: string, name?: string, locationOffset?: SourceLocation)`

The name defaults to `GraphQL request`. Line and column offsets both start
at 1 and must be positive.

### `interface SourceLocation`

A one-based line and column in GraphQL source.

### `new Location(startToken: Token, endToken: Token, source: Source)`

The source span and boundary tokens of a syntax node.

### `new Token(kind: TokenKind, start: number, end: number, line: number, column: number, value?: string)`

A lexical unit with its source range and links to adjacent tokens.

</details>

<details>
<summary>Parsing, printing and visiting documents</summary>

Definitions in [language/index](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/language/index.ts).

### `print(node: ASTNode): string`

Renders a syntax node as GraphQL text.

### `stripIgnoredCharacters(source: string | Source): string`

Compacts GraphQL source by removing comments and redundant separators.

### `getOperationAST(document: DocumentNode, operationName?: string | null): OperationDefinitionNode | null`

Returns the selected operation or `null` if the name is unknown or the choice is ambiguous.

### `separateOperations(document: DocumentNode): Record<string, DocumentNode>`

Groups each operation with the fragments it uses, keyed by operation name.

Definitions in [language/kinds](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/language/kinds.ts).

### `Kind`

String tags for AST nodes, also available as a type. For example,
`Kind.FIELD` is `"Field"`.

Definitions in [language/lexer](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/language/lexer.ts).

### `new Lexer(source: Source)`

Scans GraphQL source into linked tokens with lookahead.

### `interface LexerInterface`

The parser’s view of the current token, source position and lookahead.

Definitions in [language/parser](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/language/parser.ts).

### `parseConstValue(source: string | Source, options?: ParseOptions): ConstValueNode`

A variable anywhere inside the value causes a syntax error.

### `parseSchemaCoordinate(source: string | Source): SchemaCoordinateNode`

For example, `Query.price(sku:)` produces an argument coordinate.

### `parseType(source: string | Source, options?: ParseOptions): TypeNode`

For `[ID!]!`, the outer node is a non-null wrapper around a list.

### `parseValue(source: string | Source, options?: ParseOptions): ValueNode`

Accepts variable references such as `$sku`, including in lists and objects.

Definitions in [language/tokenKind](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/language/tokenKind.ts).

### `TokenKind`

The lexer uses these tags for tokens and the start and end of the source.

Definitions in [language/visitor](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/language/visitor.ts).

### `getEnterLeaveForKind(visitor: ASTVisitor, kind: Kind): EnterLeaveVisitor<ASTNode>`

A handler registered for a specific kind takes precedence over generic
`enter` and `leave` callbacks.

### `visit<N extends ASTNode>(root: N, visitor: ASTVisitor, visitorKeys?: ASTVisitorKeyMap): N` · `visit<R>(root: ASTNode, visitor: ASTReducer<R>, visitorKeys?: ASTVisitorKeyMap): R`

Return `false` on entry to skip the subtree, or `null` to remove a node
from a list. Use the returned tree to see your edits.

### `visitInParallel(visitors: readonly ASTVisitor[]): ASTVisitor`

A visitor that returns `BREAK` stops receiving callbacks. The other
visitors continue walking the tree.

### `type ASTVisitFn<N extends ASTNode> = (node: N, key: Key | undefined, parent: Parent | undefined, path: readonly Key[], ancestors: readonly Parent[]) => any`
### `type ASTVisitor`

Callbacks for entering and leaving nodes, optionally grouped by kind.

### `type ASTReducer<R>`

Visitor callbacks that compute each node’s value from its children.

### `type ASTVisitorKeyMap`

The child properties to traverse for each node kind.

### `BREAK: {}`

Return this sentinel from a visitor callback to stop traversal.

Definitions in [language/predicates](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/language/predicates.ts).

### `isExecutableDefinitionNode(node: ASTNode): node is ExecutableDefinitionNode`

Matches operations and named fragments, including subscriptions.

### `isTypeSystemDefinitionNode(node: ASTNode): node is TypeSystemDefinitionNode`

Matches schema, type and directive definitions. Extensions have their own kinds.

### `isTypeDefinitionNode(node: ASTNode): node is TypeDefinitionNode`

Excludes schema and directive definitions from the type system definitions.

### `isTypeSystemExtensionNode(node: ASTNode): node is TypeSystemExtensionNode`

Matches the `extend` forms for schemas, types and directives.

### `isDefinitionNode(node: ASTNode): node is DefinitionNode`

Accepts executable definitions, type system definitions and extensions.

### `concatAST(documents: readonly DocumentNode[]): DocumentNode`

Combines document definitions in input order.

</details>

<details>
<summary>Native syntax tree adapters</summary>

Definitions in [language/conversion](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/language/conversion.ts).

### `fromNativeDocument(native: NativeDocument | SchemaDocument): DocumentNode`

The resulting document has no source locations.

### `fromNativeNode(native: ConstValue): ConstValueNode` · `fromNativeNode(native: Value): ValueNode` · `fromNativeNode(native: TypeRef): TypeNode` · `fromNativeNode(native: SchemaCoordinate): SchemaCoordinateNode` · `fromNativeNode(native: NativeDocument | SchemaDocument): DocumentNode` · `fromNativeNode(native: string): NameNode` · `fromNativeNode(native: Node | string): ASTNode`

Converts a native node to a GraphQL.js node. A string becomes a `NameNode`.

### `isNode(value: unknown): value is ASTNode`

Tests whether an object has a recognized GraphQL syntax kind.

### `QueryDocumentKeys: { readonly [N in ASTNode as N["kind"]]: ReadonlyArray<keyof N>; }`

Child properties visited for each syntax node kind.

### `toNativeDocument(document: DocumentNode): NativeDocument`

For documents parsed by the shim, this returns the original native document.
For other documents, it converts the AST on each call.

### `toNativeNode(node: NameNode): string` · `toNativeNode(node: ConstValueNode): ConstValue` · `toNativeNode(node: ValueNode): Value` · `toNativeNode(node: TypeNode): TypeRef` · `toNativeNode(node: SchemaCoordinateNode): SchemaCoordinate` · `toNativeNode(node: DocumentNode): NativeDocument` · `toNativeNode(node: Exclude<ASTNode, NameNode>): Node` · `toNativeNode(node: ASTNode): Node | string`

Converts a GraphQL.js node to its native form. A `NameNode` becomes a string.

### `type NativeDocument = Document<ExecutableDefinition | TypeSystemDefinition>`

</details>

<details>
<summary>Syntax node types</summary>

Definitions in [language/ast](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/language/ast.ts).

### `type ASTNode`
### `type ASTKindToNode`

Use `node.kind` to narrow an `ASTNode` in a visitor. In a type annotation,
`ASTKindToNode[typeof Kind.FIELD]` gives you `FieldNode`.

### `interface NameNode`

Read the spelling from `name.value`. For `$sku`, the name is `"sku"`.

### `interface DocumentNode`

A document can mix operations, fragments and schema definitions.
Use `isExecutableDefinitionNode` to keep just the operations and fragments.

### `type DefinitionNode`
### `type ExecutableDefinitionNode`
### `interface OperationDefinitionNode`
### `interface SubscriptionOperationDefinitionNode`
### `OperationTypeNode`

An anonymous query has no `name`. Its `operation` is still
`OperationTypeNode.QUERY` (`"query"`).

### `interface VariableDefinitionNode`
### `interface VariableNode`

In a variable definition, `defaultValue` is absent when there’s no default.
An explicit `= null` produces a `NullValueNode`.

### `interface SelectionSetNode`
### `type SelectionNode`
### `interface FieldNode`

For `cost: price(sku: $sku)`, `field.name.value` is `"price"`. Use
`field.alias?.value ?? field.name.value` to get the response key, `"cost"`.

### `interface ArgumentNode`
### `interface ConstArgumentNode`
### `interface FragmentArgumentNode`

A fragment spread uses `Kind.FRAGMENT_ARGUMENT` for each argument.
A visitor that only handles `Kind.ARGUMENT` misses these nodes.

### `interface FragmentSpreadNode`
### `interface InlineFragmentNode`
### `interface FragmentDefinitionNode`

A named fragment has a type condition. An inline fragment can omit it,
as in `... @include(if: $show) { price }`.

### `type ValueNode`
### `type ConstValueNode`

The constant form excludes variables even inside nested objects and lists.
Use `ValueNode` for an expression that can refer to request variables.

### `interface IntValueNode`
### `interface FloatValueNode`

Numeric nodes preserve the original spelling in `value`, so you can
distinguish `1.0` from `1e0`.

### `interface StringValueNode`

`value` contains the decoded string. Check `block` for triple quotes.

### `interface BooleanValueNode`
### `interface NullValueNode`

An explicit null has `kind: Kind.NULL` and no `value` property.
An omitted argument has no argument node at all.

### `interface EnumValueNode`
### `interface ListValueNode`
### `interface ConstListValueNode`
### `interface ObjectValueNode`
### `interface ConstObjectValueNode`
### `interface ObjectFieldNode`
### `interface ConstObjectFieldNode`

Lists expose `values`. Objects expose an array of `fields`, so duplicate
names are still visible before validation.

### `interface DirectiveNode`
### `interface ConstDirectiveNode`
### `type TypeNode`
### `interface NamedTypeNode`
### `interface ListTypeNode`
### `interface NonNullTypeNode`

Follow `type` through the wrappers to reach the named type. For `[ID!]!`,
the outer `!` applies to the list and the inner one to each item.

### `type TypeSystemDefinitionNode`
### `interface SchemaDefinitionNode`
### `interface OperationTypeDefinitionNode`
### `type TypeDefinitionNode`
### `interface ScalarTypeDefinitionNode`
### `interface ObjectTypeDefinitionNode`
### `interface FieldDefinitionNode`
### `interface InputValueDefinitionNode`

A field definition’s `arguments` and an input object’s `fields` both contain
`InputValueDefinitionNode` entries. Their defaults are constant literals.

### `interface InterfaceTypeDefinitionNode`
### `interface UnionTypeDefinitionNode`
### `interface EnumTypeDefinitionNode`
### `interface EnumValueDefinitionNode`
### `interface InputObjectTypeDefinitionNode`
### `interface DirectiveDefinitionNode`

The entries in `locations` are name nodes. Read `location.value` to compare
one with a `DirectiveLocation` string.

### `type TypeSystemExtensionNode`
### `interface SchemaExtensionNode`
### `type TypeExtensionNode`
### `interface ScalarTypeExtensionNode`
### `interface ObjectTypeExtensionNode`
### `interface InterfaceTypeExtensionNode`
### `interface UnionTypeExtensionNode`
### `interface EnumTypeExtensionNode`
### `interface InputObjectTypeExtensionNode`
### `interface DirectiveExtensionNode`

A definition and an extension have distinct kinds. To collect every field
declared for an object, visit both `Kind.OBJECT_TYPE_DEFINITION` and
`Kind.OBJECT_TYPE_EXTENSION`.

### `type SchemaCoordinateNode`
### `interface TypeCoordinateNode`
### `interface MemberCoordinateNode`
### `interface ArgumentCoordinateNode`
### `interface DirectiveCoordinateNode`
### `interface DirectiveArgumentCoordinateNode`

For `Query.price(sku:)`, read `name.value`, `fieldName.value` and
`argumentName.value`. A directive argument such as `@skip(if:)` has no
`fieldName`. The directive’s `name.value` is `"skip"`.

### `interface TypedQueryDocumentNode<TResponseData = Record<string, any>, TRequestVariables = Record<string, any>>`

The two type parameters describe the response and variables. The document
uses the ordinary GraphQL.js node shape at runtime.

</details>

<details>
<summary>Schema construction and introspection</summary>

Definitions in [schema/index](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/schema/index.ts).

### `buildASTSchema(document: DocumentNode, options?: BuildSchemaOptions): GraphQLSchema`

In a mixed document, this ignores operations and fragments.

### `extendSchema(schema: GraphQLSchema, document: DocumentNode, options?: BuildSchemaOptions): GraphQLSchema`

If the document contains only operations and fragments, you get the original schema back.

### `printSchema(schema: GraphQLSchema): string`

Renders a schema as GraphQL SDL.

### `buildClientSchema(introspection: IntrospectionQuery, options?: BuildSchemaOptions): GraphQLSchema`

Pass `result.data` from a successful introspection query. The function
looks for `__schema` at the top level and throws a `TypeError` if it’s missing.

### `introspectionFromSchema(schema: GraphQLSchema, options?: IntrospectionOptions): IntrospectionQuery`

Reads a local schema directly. By default this includes deprecated inputs
and directives, even though `getIntrospectionQuery()` omits them.

### `validateSchema(schema: GraphQLSchema): GraphQLError[]`

Returns individual errors. The `assertValid` functions below join their
messages into one `GraphQLError` and throw it.

### `validateSDL(document: DocumentNode, schema?: GraphQLSchema | null): readonly GraphQLError[]`

Pass the existing schema as the second argument to check an extension
against the types it uses.

### `assertValidSDL(document: DocumentNode): void`
### `assertValidSDLExtension(document: DocumentNode, schema: GraphQLSchema): void`
### `assertValidSchema(schema: GraphQLSchema): void`
### `type IntrospectionQuery`
### `interface IntrospectionOptions`

Both APIs include descriptions by default. For `getIntrospectionQuery`,
opt in to `schemaDescription`, `specifiedByUrl`, `directiveIsRepeatable`,
`inputValueDeprecation`, `directiveDeprecation` and `oneOf` individually.
`introspectionFromSchema` enables those options by default, subject to
the schema’s OneOf setting.

Definitions in [schema/schema](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/schema/schema.ts).

### `new GraphQLSchema(config: GraphQLSchemaConfig)`
### `isSchema: (value: unknown) => value is GraphQLSchema`
### `toNativeSchema(schema: GraphQLSchema): Schema`

Returns the native schema without the field resolvers, subscription handlers
or custom scalar hooks installed on the wrapper. The shim executor uses
those callbacks directly. For native execution, supply resolvers separately
and pass `scalarHooks(schema)` as the scalar map.

### `wrapSchema(native: Schema): GraphQLSchema`

Repeated calls with the same native schema return the same `GraphQLSchema` instance.

### `doTypesOverlap(schema: GraphQLSchema, first: GraphQLObjectType | GraphQLAbstractType, second: GraphQLObjectType | GraphQLAbstractType): boolean`

Checks whether two composite types share a possible runtime object type.

### `interface GraphQLSchemaConfig`

Root types, directives and metadata for constructing a schema.

### `type TypeMap`

A lookup table from type names to schema types.

### `SchemaMetaFieldDef: GraphQLField`

The `__schema` field for introspecting the schema.

### `TypeMetaFieldDef: GraphQLField`

The `__type` field for looking up a type by name.

### `TypeNameMetaFieldDef: GraphQLField`

The `__typename` field for the current object’s concrete type name.

Definitions in [schema/scalar-hooks](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/schema/scalar-hooks.ts).

### `scalarHooks(schema: GraphQLSchema): ReadonlyMap<string, ScalarHooks>`

Adapts the schema's custom scalars to native coercion hooks keyed by name.

Definitions in [packages/schema/src/from-introspection](https://github.com/kitten/gqqql/blob/main/packages/schema/src/from-introspection.ts).

### `interface IntrospectionDirective`

A directive’s arguments, locations and repeatability in an introspection result.

### `interface IntrospectionType`

A named type in an introspection result, with details specific to its kind.

### `interface IntrospectionInputValue`

An argument or input field with its type and optional default as GraphQL source.

### `interface IntrospectionTypeRef`

A type reference whose `ofType` links describe list and non-null wrappers.

Definitions in [schema/utilities](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/schema/utilities.ts).

### `getIntrospectionQuery(options?: IntrospectionOptions): string`

Returns query text you can send to a server. It requests deprecated fields
and enum values even when you leave out the options.

### `lexicographicSortSchema(schema: GraphQLSchema): GraphQLSchema`

Returns a schema with types and their members sorted by name.

</details>

<details>
<summary>Types, scalar hooks and directives</summary>

Definitions in [schema/types](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/schema/types.ts).

### `DirectiveLocation`

The allowed positions for directives, available as both a lookup and a type.

### `new GraphQLDirective(config: GraphQLDirectiveConfig)`
### `new GraphQLEnumType(config: GraphQLEnumTypeConfig)`
### `new GraphQLInputObjectType(config: GraphQLInputObjectTypeConfig)`
### `new GraphQLInterfaceType<TSource = any, TContext = any>(config: GraphQLInterfaceTypeConfig<TSource, TContext>)`
### `new GraphQLList<T extends GraphQLType>(ofType: T)`

For `[ID!]`, wrap `GraphQLID` in `GraphQLNonNull` before passing it to
`GraphQLList`. The list itself can still be null.

### `new GraphQLNonNull<T extends GraphQLNullableType>(ofType: T)`
### `new GraphQLObjectType<TSource = any, TContext = any>(config: GraphQLObjectTypeConfig<TSource, TContext>)`

To let a category refer to its parent, define the fields with a function
such as `fields: () => ({ parent: { type: Category } })`. The first call
to `getFields()` evaluates the function and caches the result.

### `new GraphQLScalarType<TInternal = any, TExternal = any>(config: GraphQLScalarTypeConfig<TInternal, TExternal>)`

When both spellings are present, `coerceInputValue` takes precedence over
`parseValue`, and `coerceOutputValue` over `serialize`.

### `new GraphQLUnionType<TSource = any, TContext = any>(config: GraphQLUnionTypeConfig<TSource, TContext>)`

### `getNamedType(type: GraphQLType): GraphQLNamedType` · `getNamedType(type: Maybe<GraphQLType>): GraphQLNamedType | undefined`

Unwraps lists and non-null types. A null or undefined input returns `undefined`.

### `getNullableType<T extends GraphQLNullableType>(type: T): T`
### `getNullableType<T extends GraphQLNullableType>(type: T | GraphQLNonNull<T>): T`
### `getNullableType<T extends Maybe<GraphQLType>>(type: T): T extends GraphQLNonNull<infer U> ? U : T extends GraphQLType ? T : undefined`

Removes only the outer non-null wrapper. You can pass the nullable type
explicitly, as in `getNullableType<typeof GraphQLString>(new GraphQLNonNull(GraphQLString))`,
or let TypeScript infer it. An input type stays an input type,
and an output type stays an output type. For example, `[ID!]!` becomes
`[ID!]`, while `[ID!]` stays unchanged. Passing `null` or `undefined` returns
`undefined`.

### `isAbstractType: (type: unknown) => type is GraphQLAbstractType`

Interfaces and unions need a concrete object type at execution time.

### `isCompositeType: (type: unknown) => type is GraphQLCompositeType`

Objects, interfaces and unions accept a selection set.

### `isDirective: (value: unknown) => value is GraphQLDirective`

Checks for an instance of `GraphQLDirective`. A directive syntax node fails this check.

### `isEnumType: (type: unknown) => type is GraphQLEnumType`

Matches an enum type, including one with custom runtime values.

### `isInputObjectType: (type: unknown) => type is GraphQLInputObjectType`

Matches input objects, including OneOf inputs.

### `isInputType(type: unknown): type is GraphQLInputType`

Unwraps the type and accepts scalars, enums and input objects.

### `isInterfaceType: (type: unknown) => type is GraphQLInterfaceType`

Matches the interface itself. Objects that implement it have their own type.

### `isIntrospectionType(type: GraphQLNamedType): boolean`

Checks whether a type name starts with `__`.

### `assertLeafType(type: unknown): GraphQLLeafType`

Returns a scalar or enum unchanged. Lists, non-null wrappers and other
types throw. Use `getNamedType` first to inspect the wrapped type.

### `isRequiredInputField(field: GraphQLInputField): boolean`

Only non-null fields without a default are required. Both `default`
forms and legacy `defaultValue` count, including zero, false and null.

### `isLeafType: (type: unknown) => type is GraphQLLeafType`

Scalars and enums end a selection path.

### `isListType(type: GraphQLInputType): type is GraphQLList<GraphQLInputType>` · `isListType(type: GraphQLOutputType): type is GraphQLList<GraphQLOutputType>` · `isListType(type: unknown): type is GraphQLList<GraphQLType>`

Matches `[Int!]` but not `[Int]!`, whose outer wrapper is non-null.

### `isNamedType: (type: unknown) => type is GraphQLNamedType`

Excludes list and non-null wrappers. Call `getNamedType` to unwrap those first.

### `isNonNullType: (type: unknown) => type is GraphQLNonNull<GraphQLNullableType>`

Matches `[Int]!` even though items in that list can be null.

### `isNullableType: (type: unknown) => type is GraphQLNullableType`

A list can be nullable even if its items are required.

### `isObjectType: (type: unknown) => type is GraphQLObjectType`

Matches concrete output objects. An input object has a separate class.

### `isOutputType(type: unknown): type is GraphQLOutputType`

An input object fails this check at any level of list nesting.

### `isScalarType: (type: unknown) => type is GraphQLScalarType`

Matches both built-in and custom scalars.

### `isType: (type: unknown) => type is GraphQLType`

### `isUnionType: (type: unknown) => type is GraphQLUnionType`

Checks the union itself. To test a member type, use `isObjectType`.

### `isWrappingType: (type: unknown) => type is GraphQLWrappingType`

Both list and non-null wrappers expose the inner type as `ofType`.

### `type Extensions`

Use `extensions` for application metadata on a schema element.

### `type GraphQLAbstractType`
### `interface GraphQLArgument`
### `interface GraphQLArgumentConfig`
### `type GraphQLCompositeType`

On a union, select member fields inside fragments. You can select
`__typename` directly.

### `type GraphQLDefaultInput`

For a default of ten, supply either `{ value: 10 }` or
`{ literal: parseConstValue("10") }`. Use external input for `default.value`.
For example, if the enum name `DARK` maps to `7`, write
`default: { value: "DARK" }`. Legacy `defaultValue` takes the internal
value `7`. If both are present, `default` takes precedence. Both argument
helpers apply defaults when an argument or its variable is absent.
Set programmatic defaults before the schema is first validated, printed
or executed. Rebuild the schema after changing a projected type config.
Helpers and resolvers share the coerced object or list for each programmatic
default while its nested defaults and enum mappings remain stable. Treat
shared inputs as read-only. A repeatable iterable used in two positions
is consumed separately at each position. Retrying a schema projection
reuses the items or the iteration error at that position. An external
Int or Float default can be a bigint if conversion is exact and the
result is in range.
Legacy objects and lists reach the resolver by identity. The shim does
not fill omitted fields or convert enum members again. Invalid defaults
in the helpers throw a `GraphQLError` identifying the argument.
With `assumeValid: true`, execution reports a rejected external default
when a field needs it. Supplying the argument bypasses its default.
Sorting retains this option. Pass it again when extending the schema.
For nullable arguments, `default: { value: undefined }` supplies null.
An undefined member of an input object is omitted. An undefined item
in a nullable-item list occupies its position as null. For legacy
`defaultValue`, printing omits undefined object members and list entries
while resolvers receive the original object or list.
A custom scalar hook can return null for a non-null schema default with
a non-null input, as in GraphQL.js 17.1. Explicit inputs and OneOf members
still undergo non-null checks. A OneOf variable whose selected enum maps
to null fails the request before any resolver runs, even on a skipped field.
Custom scalar defaults can be used even when printing fails. Supply
`valueToLiteral` for external inputs that have no GraphQL literal form.
Printing a legacy scalar `defaultValue` uses `coerceOutputValue` instead.

### `interface GraphQLDirectiveConfig`
### `interface GraphQLEnumTypeConfig`
### `interface GraphQLEnumValue`
### `interface GraphQLEnumValueConfig`
### `type GraphQLEnumValueConfigMap`
### `interface GraphQLField<TSource = any, TContext = any, TArgs = any>`
### `interface GraphQLFieldConfig<TSource, TContext, TArgs = any>`
### `type GraphQLFieldConfigArgumentMap`

A field configuration takes an `args` map keyed by argument name.
On the field returned by `getFields()`, `args` is an array and each entry
has its own `name`.

### `type GraphQLFieldConfigMap<TSource, TContext>`
### `type GraphQLFieldMap<TSource, TContext>`
### `type GraphQLInputField`
### `type GraphQLInputFieldConfig`
### `type GraphQLInputFieldConfigMap`
### `type GraphQLInputFieldMap`
### `interface GraphQLInputObjectTypeConfig`

Set `isOneOf: true` to require a single entry with a non-null value.
The fields themselves must be nullable and have no defaults.

### `type GraphQLInputType`
### `interface GraphQLInterfaceTypeConfig<TSource, TContext>`
### `type GraphQLLeafType`
### `type GraphQLNamedInputType`
### `type GraphQLNamedOutputType`

Scalars and enums can be inputs or outputs. Use input objects for structured
arguments and objects, interfaces or unions for structured results.

### `type GraphQLNamedType`
### `type GraphQLNullableInputType`
### `type GraphQLNullableOutputType`
### `type GraphQLNullableType`
### `interface GraphQLObjectTypeConfig<TSource, TContext>`
### `type GraphQLOutputType`
### `type GraphQLScalarInputLiteralCoercer<T> = (node: ConstValueNode) => Maybe<T>`
### `type GraphQLScalarInputValueCoercer<T> = GraphQLScalarValueParser<T>`
### `type GraphQLScalarLiteralParser<T> = (node: ValueNode, variables?: Maybe<Readonly<Record<string, unknown>>>) => Maybe<T>`
### `type GraphQLScalarOutputValueCoercer<T> = GraphQLScalarSerializer<T>`
### `type GraphQLScalarSerializer<T> = (value: unknown) => Maybe<T>`
### `interface GraphQLScalarTypeConfig<TInternal = any, TExternal = any>`

When you supply `coerceInputLiteral`, the shim substitutes variables before
calling it. A `parseLiteral` hook can instead receive the expression and
variable bindings separately.

### `type GraphQLScalarValueParser<T> = (value: unknown) => Maybe<T>`
### `type GraphQLScalarValueToLiteral = (value: unknown) => ConstValueNode | undefined`
### `type GraphQLType`
### `interface GraphQLUnionTypeConfig<TSource, TContext>`
### `type GraphQLWrappingType`
### `type Thunk<T> = T | (() => T)`
### `type ThunkObjMap<T> = Thunk<Record<string, T>>`
### `type ThunkReadonlyArray<T> = Thunk<readonly T[]>`

Use a function when a field or interface refers to a type declared later.

Definitions in [schema/builtins](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/schema/builtins.ts).

### `DEFAULT_DEPRECATION_REASON = "No longer supported"`
### `GraphQLBoolean: GraphQLScalarType<any, any>`
### `GraphQLDeprecatedDirective: GraphQLDirective`
### `GraphQLFloat: GraphQLScalarType<any, any>`

Non-finite values such as `Infinity` aren’t valid GraphQL floats.

### `GraphQLID: GraphQLScalarType<any, any>`

The result is a string even when the resolver returns an integer.

### `GraphQLIncludeDirective: GraphQLDirective`
### `GraphQLInt: GraphQLScalarType<any, any>`

Values outside the signed 32-bit range fail coercion.

### `GraphQLOneOfDirective: GraphQLDirective`

In SDL, apply `@oneOf` to the input object itself.

### `GraphQLSkipDirective: GraphQLDirective`

On a selection with both `@include` and `@skip`, either `@include(if: false)`
or `@skip(if: true)` excludes the selection.

### `GraphQLSpecifiedByDirective: GraphQLDirective`
### `GraphQLString: GraphQLScalarType<any, any>`

### `isSpecifiedDirective(directive: GraphQLDirective): boolean`

Tests whether a directive has a built-in GraphQL name.

### `isSpecifiedScalarType(type: unknown): type is GraphQLScalarType`

Tests whether a scalar has a built-in GraphQL name.

### `specifiedDirectives: readonly [GraphQLDirective, GraphQLDirective, GraphQLDirective, GraphQLDirective, GraphQLDirective]`
### `specifiedScalarTypes: readonly [GraphQLScalarType<any, any>, GraphQLScalarType<any, any>, GraphQLScalarType<any, any>, GraphQLScalarType<any, any>, GraphQLScalarType<any, any>]`
</details>

<details>
<summary>Validation rules and visitors</summary>

Definitions in [validation](https://github.com/kitten/gqqql/blob/main/packages/graphql-js/src/validation.ts).

### `visitWithTypeInfo(typeInfo: TypeInfo, visitor: ASTVisitor): ASTVisitor`

Wraps a visitor to update type information as it enters and leaves nodes.

### `MaxIntrospectionDepthRule(context: ValidationContext): ASTVisitor`

Reports the third nested occurrence of `fields`, `interfaces`, `possibleTypes`
or `inputFields` along an introspection path. The count includes mixed names.

### `interface FragmentSignature`

A fragment definition with its variable declarations indexed by name.

### `new TypeInfo(schema: GraphQLSchema, initialType?: GraphQLType | null, fragments?: ((name: string) => FragmentSignature | null | undefined) | null | undefined)`

Tracks the types and schema elements in scope during document traversal.

### `new ValidationContext(schema: GraphQLSchema, document: DocumentNode, info: TypeInfo, onError: (error: GraphQLError) => void, options?: ValidationOptions | boolean | null)`

Schema, document, type information and error reporting shared by validation visitors.

### `type ValidationRule = (context: ValidationContext) => ASTVisitor`

The shim matches built-in rules by function identity. To run a subset,
pass the selected functions to `validate`, for example
`validate(schema, document, [KnownDirectivesRule])`.

### `ExecutableDefinitionsRule: ValidationRule`
### `KnownOperationTypesRule: ValidationRule`
### `UniqueOperationNamesRule: ValidationRule`
### `LoneAnonymousOperationRule: ValidationRule`
### `SingleFieldSubscriptionsRule: ValidationRule`

A subscription needs one root response key after fragment expansion.
Two distinct aliases for the same field count twice. Root selections can’t use
`@skip` or `@include`.

### `FieldsOnCorrectTypeRule: ValidationRule`
### `OverlappingFieldsCanBeMergedRule: ValidationRule`

`{ cost: price cost: tax }` fails because both fields would write to `cost`.

### `ScalarLeafsRule: ValidationRule`

A scalar or enum field rejects a subselection. An object, interface or
union field requires one.

### `KnownArgumentNamesRule: ValidationRule`
### `UniqueArgumentNamesRule: ValidationRule`
### `ProvidedRequiredArgumentsRule: ValidationRule`

A non-null argument with a default can be omitted. Passing `null` still
fails value validation.

### `UniqueFragmentNamesRule: ValidationRule`
### `KnownTypeNamesRule: ValidationRule`

This check covers type conditions on fragments. A misspelled fragment
name at a spread falls under `KnownFragmentNamesRule`.

### `FragmentsOnCompositeTypesRule: ValidationRule`
### `NoUnusedFragmentsRule: ValidationRule`
### `KnownFragmentNamesRule: ValidationRule`
### `NoFragmentCyclesRule: ValidationRule`
### `PossibleFragmentSpreadsRule: ValidationRule`

A spread is possible if the parent type and the fragment’s type condition
share at least one concrete object type.

### `ValuesOfCorrectTypeRule: ValidationRule`

Removing this rule also turns off checks for unknown input fields and
missing required input fields. Duplicate names have their own rule.

### `UniqueInputFieldNamesRule: ValidationRule`
### `KnownDirectivesRule: ValidationRule`

A known directive can still fail this check if you use it in the wrong
place, such as `@skip` on an operation definition.

### `UniqueDirectivesPerLocationRule: ValidationRule`
### `UniqueVariableNamesRule: ValidationRule`
### `VariablesAreInputTypesRule: ValidationRule`
### `NoUndefinedVariablesRule: ValidationRule`
### `NoUnusedVariablesRule: ValidationRule`
### `VariablesInAllowedPositionRule: ValidationRule`

A nullable variable can satisfy a non-null argument when the variable has
a non-null default or the argument has a default. Passing an explicit
`null` can still fail at execution.

### `specifiedRules: readonly ValidationRule[]`

The frozen array includes `MaxIntrospectionDepthRule`, which limits depth
but still permits introspection. To disable schema introspection,
pass `[...specifiedRules, NoSchemaIntrospectionCustomRule]` to `validate`.

### `NoSchemaIntrospectionCustomRule: ValidationRule`

Rejects `__schema` and `__type`, including aliased selections.
Clients can still request `__typename`.

</details>

<details>
<summary>Additional exports available only from subpaths</summary>

### `new Parser(source: string | Source, { lexer, ...options }?: ParseOptions)`

Import `Parser` from `@gqqql/graphql-js/language/parser`.
Import the following token helpers from `@gqqql/graphql-js/language/lexer`.

### `checkTokenStart(source: Source, offset: number): void`

Checks for a lexical error starting at the given source offset.

### `createToken(lexer: LexerInterface, kind: TokenKind, start: number, end: number, value?: string): Token`

Creates a token using source offsets and the lexer's current line.

### `isPunctuatorTokenKind(kind: TokenKind): boolean`

The three-character spread token (`...`) also counts as punctuation.

### `printCodePointAt(lexer: LexerInterface, location: number): string`

Formats the character at a source offset or the end-of-file marker.

### `readName(lexer: LexerInterface, start: number): Token`

The name must start at the supplied offset. Leading whitespace causes a syntax error.

### `isObjectLike(value: unknown): value is Record<PropertyKey, unknown>`

Import from `@gqqql/graphql-js/jsutils/isObjectLike`. Arrays pass this
check. Functions and `null` do not.

</details>
