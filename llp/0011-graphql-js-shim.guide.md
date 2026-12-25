# LLP 0011: graphql-js shim

**Type:** Guide\
**Status:** Active\
**Systems:** Shim, Compatibility\
**Related:** LLP 0000, LLP 0003, LLP 0009, LLP 0016


## Scope (decided)

Include `MaxIntrospectionDepthRule` in `specifiedRules` with the list
depth semantics and rejection message of the pinned GraphQL.js 17.1.0. Respect
explicit rule replacement. The shim shares [opt-in execution limits](#execution-limits)
with the engine. Runner defaults, admission policies and masking do not
apply to the shim (LLP 0018). Enforce the structural stack guard
(LLP 0006) on counted, mixed and custom-lexer input too. Report nesting
at the opener as a syntax error and preserve earlier token errors.
Visit, convert, resolve and stringify wrapped types iteratively, including
types built by callers outside the parser. Preserve visitor paths, edits and
early exits while unwinding the traversal. Use explicit stacks for nested
lists when converting between native and shim literals, reading and writing
defaults, and substituting variables for scalar hooks. Resolve variables
before promoting singleton literals to lists.

- It covers the exports and execution contracts used by the target
  consumers. Use full end-to-end requests against the workspace-built shim as the
  consumer gate. Match observable contracts and documented differences.
  Consumer unit-test wording and parser-location assertions do not set
  the compatibility contract.
- It targets the graphql 17.1 API.
- Unimplemented exports are omitted, so an import of one fails at build
  time. The shim provides its own implementation of the supported exports.
- Expose supported root symbols at their standard GraphQL.js module paths,
  with both extensionless and `.js` file imports and the public directory aliases.
  Keep the deep imports exercised by the [consumer probes](../bench/compat/probe.mjs)
  and the [published entry points](../packages/graphql-js/README.md#import-paths).
- GraphQL Tools imports `assertLeafType` and `isRequiredInputField`. Return
  the original scalar or enum and reject wrappers. Test outer non-null
  input fields for the absence of both `default` and legacy `defaultValue`.
  Check the v17 default first to avoid coercing lazy literal defaults.
- The [differences table](../packages/graphql-js/README.md#differences-from-graphqljs-171)
  is updated with changes to observable shim behaviour. Add a workspace-built consumer
  probe when a change affects an end-to-end contract.
- The unbound shim translates GraphQL.js's fragment parser and incremental
  execution options. When wrapping a profile-bound schema, both module
  formats enforce its native policy (LLP 0017).
  The shim parser accepts `experimentalFragmentArguments` as an alias of
  `fragmentArguments`. An explicit `fragmentArguments` setting takes precedence.
  Accept `enableEarlyExecution`, `hideSuggestions`, `options.maxCoercionErrors`,
  `allowEmptySelectionSets` and `noLocation` at their compatibility boundaries.
- Workspace compatibility probes resolve `graphql` to the built shim. The shim’s CommonJS
  implementation backs both import modes and deep imports so constructors
  and rule identities agree.
- Keep integrations needed by supported consumers. Remove Envelop-specific
  machinery that serves no supported contract. The shim does not support
  `graphql-jit` or Mercurius JIT mode. Compare stock Mercurius with `jit: 1`
  separately and aim to beat that baseline on applicable workloads
  (LLP 0013).

### Unsupported usage

Classify a finding by its observable effect. Class (a) blocks acceptance
when a supported server, owned graph, validation, security or other
guarantee is affected. Reproduce it and add a regression. Class (b)
covers only synthetic GraphQL.js usage without such effects. Check the
[pinned readers](../bench/compat/probe.mjs) and document the unsupported
operation here instead of adding compatibility machinery.

- Do not depend on structural AST rewriting, writable member nodes,
  graphql-tools `mapSchema`, merging or stitching.

- Do not rely on direct `defaultValue` inspection expanding arbitrarily
  deep chains of SDL defaults.

- Replace a document to change it after handoff. Do not edit the original,
  its native conversion or a published pending path in place.

- Do not require synthetic literal or introspection field locations,
  exact whitespace or escape spelling in rejection messages.

- Do not depend on reuse of custom visitors under nondefault validation
  modes or of parallel composites. Inner traversal control can hide
  an incomplete pass.
- Do not depend on a specific diagnostic order or on arbitrary rule
  permutations using the standard dispatch index.

## Shapes at the boundary (decided)

The native shape boundary is owned by LLP 0003. Collect reachable programmatic types in depth-first order using an explicit stack.
Adapt only where shim
consumers need views over native data, preserving the core performance contract.
Use one-time wrappers with stable identity. Only
[lazy resolver info](#lazy-resolver-info) may use a proxy to preserve
enumerable own properties without eagerly building resolver metadata.
Use a private slot or symbol for metadata owned by a wrapper. Keep the
weak associations defined below where two existing AST representations
need to preserve their identities.

- Keep list and non-null wrappers distinct in declarations so checking either
  wrapper first preserves the input or output type of the other. Use erased
  private members for this distinction. `getNullableType` removes only the
  outer non-null wrapper, preserves lists and maps nullish arguments to
  `undefined`. For a nullable type `T`, accept `T | GraphQLNonNull<T>` and
  return `T` whether the caller supplies or infers the type argument.
  Check the [source types](../packages/graphql-js/src/schema/__tests__/types.test-d.ts)
  and compile the [shim consumer](../bench/compat/probe-types.mts.fixture)
  against both built declaration formats in `exports:built`.
- Schema: `GraphQLSchema` and type classes are views over the immutable
  gqqql schema. Public field objects remain writable for Apollo's
  pre-execution instrumentation and Mercurius's `defineResolvers`. Create
  final field records lazily from native fields. Use the public configuration
  normalization path only for caller constructors. Convert programmatic schemas
  to native records without running full schema validation. Enforce validation
  through `validateSchema` and `assertValidSchema` and before preparing requests
  in `graphql` and `graphqlSync`. Preserve construction errors during conversion.
  GraphQL Tools uses the constructor and config round trip to assemble
  schemas. In `introspectionFromSchema`, write selected fields in order into
  fresh ordinary objects. Omit unavailable fields and preserve explicit nulls.
  Share each native directive's readonly `locations` array. In development,
  freeze location arrays created by AST conversion or schema sorting at
  construction (LLP 0007). Translate foreign location names into an owned
  array directly. A caller's mapping method may return a borrowed array.
  The shim copies existing hooks through `extendSchema` for
  Mercurius and shares public introspection type identities for Yoga's
  Tools executor.
- Errors: preserve supplied nodes, paths, causes and locations. For syntax
  and limit errors, provide `source` and `positions`. Lazily index UTF-16
  line starts on each Source. Share the index across lookups and excerpts,
  treating CRLF as one terminator. Apply the Source origin to printed
  excerpts. Use schema coordinates when a document has no positions.
  Keep message, extensions, stack and locations writable for hosts.
  In `GraphQLError`, prefer explicit extensions. Otherwise inherit them
  from `originalError`. Use `cause` as the fallback for `originalError`
  only when it is an `Error`, so JSON causes stay out of the response.
  Use `maxLexicalTokens` before `maxTokens`. Mercurius recognizes the v17
  error `Syntax Error: Document contains more than N tokens. Parsing aborted.`
  with the effective limit in place of N. Keep the same wording for
  native parsing and custom lexers. The shim's `execute` and
  `subscribe` return results carrying `GraphQLError`s, which is the contract
  envelop's result-processing plugins (`useMaskedErrors`,
  `usePayloadFormatter`) rely on. Field failures and `locatedError` calls with non-Error
  causes carry an ordinary `Error` as `originalError` so Envelop can mask them.
  Preserve execution metadata such as coordinates, but never inherit
  extensions from a non-Error resolver failure, including source setup.
  Request coercion errors identified by an input path carry
  `BAD_USER_INPUT` when no error code is set. This lets Apollo classify
  malformed input without source positions. Execution reports the first
  variable failure regardless of `maxCoercionErrors`.
  Preserve deliberate scalar `GraphQLError`s through variable, argument and
  result conversion. Keep the thrown object as cause and original error.
  Copy its extensions before engine input paths and coordinates. A resolver
  can supply its own `extensions.inputPath`. A shallow copy of that path
  retains ordinary resolver message and path handling. Use the
  engine response path and a public message prefix of at most 1,024 UTF-16
  units plus a truncation marker, avoiding a split surrogate pair. Preserve
  the generic diagnostic and cause chain for unexpected variable and output
  exceptions. Recognize output wrappers by [private identity](0003-package-architecture.explainer.md#error-records)
  so arbitrary thrown records cannot expose nested errors. Literal validation
  keeps explicit errors unchanged. See the [scalar conversion tests](../packages/graphql-js/src/__tests__/execution.scalar-errors.test.ts).
- Execution: `ExecutionArgs` map to a gqqql request. `contextValue` passes
  through untouched. graphql-js resolvers are adapted onto gqqql's per-object
  form, with `info` built from the field plan. The shim records concrete
  parent types alongside native response keys so `info.path` includes
  ancestors across deferred work and streamed list items. Keep retained
  subscription paths local to each event. A resolver result, awaited value,
  list item or subscription source
  that is an `Error` is that field's error, as in GraphQL.js. The value
  becomes `originalError` and its descendants never run. The shim requests
  this from the native engine at every completion path, including projected
  property data. Check iterable errors before list adaptation so the
  iterator, type checks and serialization never run for that value.
  Adapt list items as the executor pulls them. Keep the original array
  available for discarded-promise cleanup on early exit.
- AST: lazy look-alike views of gqqql documents only where a consumer reads
  them. A full gqqql-AST-to-`DocumentNode` converter (and back) is a
  separate, opt-in export for consumers that need real `DocumentNode`s.
  On the first read of a selection array, project fields without arguments,
  directives or a selection set as data entries. Reuse their resolver views
  and retain both directions of the native identity mapping. Leave branches
  lazy so reading one level never expands the next.
  Project list items and input object fields, including their names and
  value views, as data entries when the containing array is read.
  In `valueFromASTUntyped`, read native list items directly until the public
  `values` array has been read. Use public items thereafter and for caller
  lists. Resolve variables and build fresh results on each call.
  Native views and their conversions omit `loc`. Project each occurrence
  of true, false and null through its parent so visitor nodes stay distinct.
  Resolve metadata for the requested owner directly. Avoid a schema-wide
  source index and leave both native document projections untouched.
  For both SDL and source-free schemas, astNode/extensionASTNodes expose lazy
  applied-directive headers with correct argument value kinds. Expose directive
  extensions as `DirectiveExtension` through the view and `toConfig()`. Give
  an extended specified scalar its own metadata view with the standard
  coercion hooks. Route fields, directive arguments, introspection and meta
  fields through that same local scalar. Share standard views only while
  their references agree. Rebuild a config round trip from visible types,
  roots and directive applications. Preserve explicit directive omissions.
  Import only directive children from supplied nodes. Keep each extension’s
  applications together in owner order, including schema applications.
  Use the live config for members and add runtime annotations only if absent
  across that owner’s headers.
  Check duplicate directive names even for standard signatures. Leave
  the shared scalar untouched. Compare introspection definitions by shape.
  Validate replacement records even under reserved names. Preserve argument
  applications on explicit overrides of standard directives. Untagged nodes
  have no synthetic AST metadata. Do not synthesize fields, arguments, values,
  or type/interface members for these views. Include required definition data
  so readers and printers can use tagged nodes. Project field and input types,
  schema root operations, directive locations and repeatability. Retain supplied AST
  metadata by identity. Use the language converter
  for full document nodes. Share the private empty native graph for built-in
  views, introspection and meta-fields. On extension, transfer the current
  hooks, caller metadata and runtime payloads by coordinate. Leave cold
  members and literal defaults lazy. Skip empty native bindings and reuse
  supplied extension nodes until another application needs a new list.
  Keep the new views independent of the
  predecessor wrapper. Bind generated scalar parsers to the new scalar.
  Preserve any explicitly supplied error
  locations and paths.
  Public node interfaces support declaration merging. Constant literals
  exclude variables throughout lists, object fields and directive arguments.
  `SelectionSetNode` permits assignment to its `kind` and `selections`.
  Replacing selections before handoff detaches the changed branch and its
  ancestors from their native conversions and completed validation passes.
  Accept per-kind maps under `enter` and `leave` as well as kind-first visitors
  and generic callbacks. Resolve kind-first handlers first.
  Each `Kind` member is also available as a string literal type.
- Utilities in the consumers' surface (`buildClientSchema`, `getOperationAST`,
  `TypeInfo`, `valueFromAST` and others) are implemented here on top of
  gqqql, not in lower packages. GraphQL Tools' HTTP executor uses the shim's
  `stripIgnoredCharacters` to compact request documents before forwarding them.
  Apollo uses `separateOperations` for operation reporting and
  `isTypeDefinitionNode` to identify SDL type definitions.
  The shim's `validate` appends a truncation error when an additional
  validation issue would exceed `maxErrors`. Bound document names and
  scalar excerpts in generated messages. Preserve GraphQL.js error counts
  even when the combined text exceeds the native budget (LLP 0008).
  Keep explicit host errors intact.


### Dispatch for specified validation rules

Export a frozen `specifiedRules` array to match GraphQL.js. Resolve each
rule by function identity. The validation cache can hold both rule functions
and the frozen specified-rules array as keys. Skip native conversion when only
custom visitors remain. Reuse the standard kind index when
the native adapters match in order, including copied arrays with extra
visitors. Run other adapter sequences directly. Preserve duplicates
and replacement subsets. Include the shim’s field check for composite parents.
Keep directive existence and location checks together in `KnownDirectivesRule`.
Include unknown and missing required input fields in `ValuesOfCorrectTypeRule`.
Selecting or removing either rule controls its whole group.

Use the native subscription root check (LLP 0008) for both
`SingleFieldSubscriptionsRule` and the specified schedule. Share fragment
summaries within the pass and keep each operation's diagnostics separate.

Include the pinned GraphQL.js incremental checks in the specified rules
for every schema, regardless of profile or directive definitions. Define
them independently in the shim and match native validation when outcomes
differ (LLP 0010). Keep a separate rule identity so a successful subset
cannot suppress these checks. Preserve explicit rule replacement.

Require list fields for `@stream` and unique literal labels across the
document. Reject both directives at mutation and subscription roots, even
when disabled. Report a root violation without an additional subscription
error. Below a subscription root, reject unguarded directives with an
omitted or literal true condition. Leave invalid literal types to ordinary
coercion. Keep directive availability and execution policy separate.

Keep completed checks only on the parser-owned document view, scoped by schema
and rule identity. Partition native and introspection passes by the effective
suggestion and empty-selection settings. Retain custom visitor passes only
under the default modes. Run custom visitors again under other settings. Reuse the specified list
as a unit only when every member has a reusable pass. Check replacement lists
and additions by rule identity. Publish successful native groups
and individually successful custom rules. Never promote a zero error limit,
an interrupted traversal or an edit into a pass. Exclude parallel composites
even through type-info wrappers. Reuse ValuesOfCorrectType only when the document
check called no custom scalar literal hook. Observe current hooks on every
validation that depends on them. After successful structural validation,
retain up to 64 constant scalar occurrences in traversal order, each with
a scalar name, literal and coordinate of at most 256 code units. When only
the value rule remains, check these occurrences with current hooks. Never
retain results. Fall back to traversal on overflow, other pending rules
or an execution input plan. Remember overflow after a successful pass so
later walks do not rebuild an unusable list. Keep variable-dependent checks at execution.
A shim view cannot authorize a runner parse.
Configured rules retain independent visitor ordering and control.
When only the introspection depth visitor remains at the shim boundary,
skip it if the completed native traversal of a parser-owned document
found neither `__schema` nor `__type`. Run the visitor directly for a
standalone depth check, mixed custom visitors or caller-constructed documents.
Recheck introspection depth alongside pending custom visitors that may replace the tree, even on a previously successful document.
Preserve edits introduced by custom visitors and the evaluation of argument
defaults during type tracking on caller-constructed documents.
Keep the mapping between shipped shim rule functions and their native
adapters with the rule table.
Keep errors deterministic within the configured budget.
Use configured constant scalar coercion for ValuesOfCorrectType, including direct visitor calls. Preserve
a supplied located literal node so hosts can rebuild the error. Keep the quoted literal
within the validation budget (LLP 0008). Keep an explicitly thrown
`GraphQLError`. The combined `graphql` and `graphqlSync` entries hand
successful coercions to execution. Convert a proven constant once and pass
it directly to `coerceInputLiteral` or legacy `parseLiteral(node, undefined)`.
Substitute variables in native syntax before converting the result. Skip
substitution for standalone constants too. Separate host calls to `validate` and
`execute` carry no shared coerced values.
The introspection depth visitor keeps, for one validation, the greatest
depth at which each fragment was walked under a root field that stayed
within the limit. Later root fields skip those walks. Each root field
that exceeds the limit still reports its own error.

### Field merge budget

`OverlappingFieldsCanBeMergedRule` uses the native document-wide work
budget for each `validate` call and a fresh budget for each direct rule
invocation. Follow the [native signature and selection charges](0008-validation.guide.md#field-merge-scope-visitation).
Argument interning reserves argument slots, object members, list items
and UTF-16 units of name and string-valued token text. Each new binding
reserves its declared variable slots. Revisiting the same spread position
under the same caller skips the argument walk. Distinct spread positions
intern their own arguments even when they share an AST node or binding.
Direct merge rule calls respect the same schema profile as configured
validation (LLP 0017).

Exceeding the budget ends validation with a single `Validation aborted.`
error outside `maxErrors`. Drop earlier diagnostics and run no further
rules. If the ordinary error cap stops traversal before the merge check,
keep the cap's result. Direct rule invocation throws the merge error.
A delegating custom rule can propagate it to `validate` for the same
single error result. Retain independent completed passes across aborts.
Never record the aborted group or interrupted custom visitors as passed.

Near the limit the shim can reject a document GraphQL.js accepts when the
authored selection and signature work exceeds the fuse. A shared fragment
body is charged once for its selections. GraphQL.js can retain earlier errors alongside its
abort. The shim favors bounded merge work and a single deterministic failure
over matching every near-limit verdict and diagnostic sequence.

The budget is fixed. It is separate from the runner's
`maxFieldMergeComparisons` (LLP 0018), which counts signature charges
(LLP 0008).

Keep schema meta-field definitions with their schema wrapper. Untyped literal
conversion and variable replacement are independent of schema constructors.
Internal validation imports these owners directly to keep the runtime and
declaration dependency graphs acyclic at those boundaries.

### Variable and argument adaptation

Apply defaults to omitted arguments and input fields, including absent
variables. Preserve explicit nulls. Prefer v17 `default` over the already
internal `defaultValue`. Clearing `default` exposes the legacy value.
Keep the standalone `valueFromAST` utility on its legacy contract. It
reads only `defaultValue` for omitted fields. Argument and directive
readers must select the v17 rule at every nested object, including when
an explicit object literal contains a reference to an absent variable.
Keep lazy SDL reads independent of writes to `defaultValue`. Before choosing
an input plan, project pending edits, including for standalone variable
reads. Account for internal composites on edited and untouched definitions.
When refreshing defaults or sorting a wrapped schema, preserve the profile
and recompute inherited policies from the [original field policy
declarations](0007-schema.guide.md#schema-model).

Coerce `default.literal` as a literal and `default.value` as input through
nested lists and input objects. Skip undefined object members before
rejecting unknown keys. Treat explicit `{ value: undefined }`, list holes
and undefined items as null at nullable positions and reject them at
required positions. Consume the iterator once per external list position,
including an array's overridden iterator. Materialize indexed getters
even for the standard array iterator. Preserve the result or exception
from iterator lookup and consumption across retries of the same default.
A sibling edit cannot turn an interrupted generator into a valid empty list.
Replacing the default or its type starts a new read.
Two sibling positions can use the same
iterable and receive different items. Key replay by the original iterable
and the path of input field names and list indices. A field's index can
change when sorting a schema. Invoke it with its original receiver even
if the method shadows `call`. Without an iterator, try singleton coercion.
Keep indexed array handling for legacy internal values. Check OneOf cardinality
before coercion and require a non-null result after scalar hooks and after
mapping enum names to application values. Check the selected field itself,
so a list containing a nullable item remains a valid selection. Report a
failed variable mapping as a request error before any resolver runs, even
if the variable only appears on a skipped field. Keep default argument
failures scoped to their field. GraphQL.js 17.1 silently omits a nullable request variable
in this case. Keep the post-coercion OneOf check for both defaults and
variables (Spec §3.10.1).

Accept bigint values through the shim's Int and Float input methods,
including external defaults, when conversion to a finite number is exact.
Apply the ordinary signed 32-bit bound for Int. Preserve native variable
coercion rules and the ID scalar's string conversion.

Print external enum names and preserve signed zero at runtime while printing
zero. Use JavaScript string spelling for numeric IDs. Quote exponents in
SDL because they reparse as Float, which ID rejects. This differs from
GraphQL.js 17.1 printing and preserves the resolver ID.

GraphQL.js 17.1 accepts a null result from a custom scalar hook on a
non-null schema default whose input was present and non-null. Preserve
that result in validation, standalone readers and resolver arguments.
Keep rejecting raw null at required positions, undefined hook results
and post-coercion nulls in OneOf. Explicit request inputs and variable
definitions retain native non-null checks.

Preserve legacy-only defaults as legacy-only across extensions, sorting
and configuration round trips. A printable placeholder is private to the
printer. Exposing it through a view's `default.literal` would give it
precedence over the original internal value when rebuilding the schema.
During validation, collect default projection failures as GraphQL errors
and discard any incomplete schema. Check the remaining custom scalars even
when projection already failed. Report each failure with its field argument,
input field or directive argument coordinate. The standalone readers wrap
coercion failures in a public GraphQLError with the original cause.
Only remember successful validation. Repeat the revision check after scalar
validation. A hook can invalidate or repair a default that projection
already visited. Discard stale errors and rebuild before routing execution.
Bound validation retries by distinct edited coordinates as for projection.

Honor `assumeValid` on construction, SDL builds and sorting. Extension uses
its own validation options. If projection rejects an external default on
an assumed-valid schema, retain a private failure on that input definition.
Report it through input coercion only on omission. An unrelated selection
or an explicit argument can still execute. The failure has no printable
literal. Direct execution continues to skip full native schema validation.
Recheck rejected external defaults against the copy's input definitions.
An extension may add a missing field or enum member. Register the affected
arguments before the next projection so helper reads and execution agree.
Keep materialized iterator items weakly by input on the failed slot and
pass them to copies until projection succeeds. An extension that restores
validation reports each remaining failure once at its original coordinate.

Preserve internal composite identity on omission. Omit undefined members
and sparse or undefined list positions from the printable legacy literal
while passing the untouched original to the resolver. Associate a fresh list
or object literal weakly with its internal value. Mark composites that
would otherwise undergo enum adaptation so that nested defaults and enum
lookups do not run again. Apply the same rule to a legacy enum leaf,
including an omitted field inside a v17 default. Its public name serves
printing and introspection. Keep the original internal value through
execution even if the mapping changes. Explicit inputs and v17 enum names
still follow the live mapping.

Share prepared literals, including single-use inputs, between standalone
readers and execution. Allocate a slot on the owning argument or field
only on first use of a v17 default, even if assigned after construction.
Invalidate it on type or default replacement. Keep the owner and lazy slot
under a non-enumerable symbol on shim arguments, with a weak fallback for
foreign records. Share the programmatic argument accessor descriptors.
Read configuration lazily until a write installs an own data property.
A copied definition needs its own state.

Share the coerced programmatic list or input object between helper reads
and execution, whichever reads first. Give each argument or input field
a separate occurrence, including singleton lists using the same parsed
literal. Associate successful native default containers weakly with that
occurrence. After public adaptation, reuse the result under its public
type while its enum mappings and omitted field values stay the same.
Inspect only the newly coerced result on authored input paths. Record
omissions by position and treat scalar results and legacy values as opaque.
Do not read back an object already exposed to the caller. Multiple
parents in one execution can revisit the same native default. When
publishing a native result for the first time, copy the authored list
and object containers while preserving omitted field values and opaque
leaves. Keep explicit request values outside this cache. Lists of scalars
with a prepared default also need this identity check before taking the
scalar shortcut.

When a programmatic default omits a field with an SDL composite default,
use the field definition's prepared occurrence to share the nested
result. Keep distinct definitions separate even for a shared Boolean
coerced to a singleton list. Reuse the same child across enclosing
arguments and directives without merging their outer containers. Recheck
live enum mappings and further omissions on the same traversal stack.
An actual change in a child must invalidate each enclosing result.
Keep opaque scalar results outside container completion.

After native completion, allow reuse by default occurrence and exact
public type without another dependency walk only when every input field
was authored, no enum was visited and field lookup is ordinary. Require
own data properties for the field entries, field types and wrapper types
that agree with the ordinary reads. A failed probe, a getter, an omission
or even an identity enum mapping requires the live dependency check.
A helper read alone cannot establish eligibility.

Use the field map from the first preparation of a helper default for
coercion in that same read. Collect the field types observed during
coercion or adaptation for dependency checks and copying. Neither cache
bookkeeping nor publishing a detached result may call `getFields()` again.
Discard the field maps and observed field types after the traversal.
Retain the distinct input object types needed to check that field lookup
is still ordinary before reuse, including between parents in one execution.
A new override requires ordinary adaptation and its errors must propagate.
Skip the additional custom scalar validation pass when the schema has no
custom scalars.

Replacing a lazy SDL default also invalidates its getter result. A warmed
SDL composite can depend on omitted fields several levels below it.
Invalidate lazy reads on an input field edit within the same view,
before the next projection.
Share the refreshed value across standalone readers and the public getter.
When a cleared fallback is resolved within another input, save the selected
shared result after checking its dependencies.
Keep explicit legacy writes and already coerced scalar occurrences intact.
An override can hide a lazy SDL fallback without severing its dependency
on input fields. Track the input revision at the start of each lazy read,
including reads of a copied fallback. An edit during coercion invalidates
the result for the next read.

Track edits by coordinate in the owning view and key edited bindings
weakly by argument. Copy the caller's legacy value or original lazy
literal independently of a replacement. Clearing the replacement on a
copy must expose the same fallback without retaining the original schema
or running hooks during copying. Preserve SDL origin and occurrences on
legacy writes under an active literal across extension, sorting and
reconstruction. On successful reprojection, refresh resolver routing and
clear the pending edits. For a cleared input object or list of input
objects, keep the original SDL literal alongside the cached fallback.
Print its omitted fields as omitted. Reuse the coerced object on copies
until an input field changes. Only a caller write to `defaultValue` makes
that fallback independent of input edits.

Each view tracks these cleared defaults by schema coordinate until a
replacement or explicit legacy write removes them, or the view is released.
On the first input edit of a copied view, include inherited fallbacks
even if the caller has never read their arguments. A copied binding carries
the literal and cached value without retaining the source view.
Do not replay scalar hooks inside this already internal snapshot during
validation. Expand uncached fallbacks on the enclosing traversal stack
so that active definitions remain visible across cleared fields.

Only commit a projection if the edit revision stayed unchanged.
Collect projection errors through the end of the pass even for readers
that throw. A later callback may repair an earlier failure. Throw the
first stable cause on those routes and report all stable diagnostics on
the validation route. An iterator
can edit a field already visited, including while extending or sorting the
schema. Retry with the pending edits and reuse prepared iterables. Allow
one retry per distinct changed coordinate to cover chains of edits. If
callbacks keep changing the defaults beyond that bound, report a schema
error and retain the edits for repair. Discard diagnostics collected by
an invalidated pass. Report all errors still present on the stable pass,
including independent failures on other coordinates.
Programmatic configs project once. Rebuild the schema for config changes
after validation, printing or execution.

Traverse external defaults, literal projections and standalone reads on
an explicit stack. Object frames carry child types and assemble results
in field order. Schedule omitted v17 defaults on the same stack. Keep
lookups and active objects and definitions local to the traversal. Reject
cycles on the current path while permitting shared siblings. Traverse
opaque scalar inputs, untyped fallbacks and printer-hook literals iteratively.
For external scalars without a printer hook, omit undefined record members,
print missing array positions and nonfinite numbers as null and convert
iterables to lists. Cache a successful projection on its scalar occurrence.

Native Boolean literals may be shared. Key the private runtime tree weakly
by its input definition and give each Boolean position a distinct occurrence,
even within a list or object. Reuse unchanged branches. The shim input plan
supplies this tree to the [input compiler](0009-execution.guide.md#operation-recipes).
For each custom scalar default, associate its external input or literal
with a fresh schema node. Never attach it to a shared constant or a node
supplied by a scalar hook. Pass a caller's literal node to the literal
hook. Schema validation checks scalar inputs independently of the first
runtime read. Reuse successful runtime coercions per scalar instance
across both readers and execution, whichever runs first. Only printing
or introspection may request the scalar's printable literal. Its shape,
including a list or null, has no effect on runtime coercion.
For scalar printing, `valueToLiteral` takes external inputs. Print legacy
internal defaults through `coerceOutputValue` even when the scalar supplies
both hooks. This preserves the GraphQL.js 17.1 distinction between the
two forms and avoids passing an internal object to an external input hook.
Mark default roots containing a scalar printer weakly. On extension or
sorting, rebind those printers to the new schema. Copy just the affected
literal paths. Preserve internal identity and share prepared input and the
untyped fallback so a one-shot iterator need not run again. Resolve the
copy's live hook at print time, including during introspection.
Hold both the schema node and scalar keys weakly so extension views can
use independent hooks. Leave request literals outside this cache. If an
external scalar cannot be printed, keep the input available to execution
and surface the conversion error when reading its printable value.

Coerce inputs natively and give application callbacks a fresh, writable
outer argument record. Adapt lists and input objects at the boundary.
Bound call-stack use independently of input depth. Visit only supplied
branches. Skip scalars and lists of scalars, including nested lists.
Never inspect omitted fields to determine enum reachability. Read the
current mapping at each supplied enum.
Keep shared native defaults shared within each input type during one projection.
Project the same object independently under different input types. Discard the
traversal map before the callback so the next alias sees live enum values.
Rebuild just the changed branches with null-prototype input records.
Share compatible lists and objects, including in `info.variableValues`.
Pass opaque scalar values through without inspecting them.
For a null or undefined input map, report invalid variable types in order
until the first valid definition. At that lookup, return a `GraphQLError`
wrapping the `TypeError`, even with a default. Empty definitions need no lookup.
Keep public enum projections separate from the native variable values still
in use by execution.
For parser-owned variable lists, read type syntax from native definitions
and construct fresh public wrappers for each variable signature. Read the
public default literal only when present. Standalone caller-supplied lists use their current
public AST, and custom schema type lookups run for each signature.
Callbacks follow the input-stability contract in LLP 0009. In development,
freeze projected input containers and coerced variable maps after adaptation.
Leave opaque enum and scalar values untouched. Keep the writable outer
argument record required by the shim's signature.
The compatibility validation helper builds an outer execution options
record with the selected operation and coerced variables.
When checking eligibility for scalar argument adaptation, inspect the
public argument’s own type data property and each list or non-null
wrapper’s own inner type property. This avoids invoking a public getter for the probe.
The ordinary adaptation path reads the type for arguments it adapts.

An ordered request-local argument layout may remember one native input
object and its exact public input type when adaptation is an identity.
Establish this during the first supplied object walk. Require ordinary
field lookup and own data properties for supplied field entries, types
and wrappers. Use the named type from ordinary reads for adaptation.
A throwing eligibility probe or a descriptor that disagrees with those
reads prevents reuse. Keep ordinary read errors visible. Limit optional
inspection to 16 supplied fields per proof and 16 wrappers per type.
Exhausting the field budget, entering iterative traversal or reaching
a supplied enum ends the proof, even when the enum currently maps to
its public name. Require the original object as the result.
Disable the proof with custom scalar hooks because unchecked operations
can pass caller-owned objects to composite positions. Only the engine's
readonly input can bypass a later walk. For a completed schema default,
the same layout may also remember its already shared stable value under
the native reference and exact public type, including for a scalar list.
Never retain a request-specific projected copy or traversal map there.

Finish reading raw sources and constructing signatures before projecting
variables so getters can affect live mappings. Track a single non-scalar
variable by name to avoid revisiting scalar siblings. For several, walk
the completed sources in key order, projecting each name once.

### Execution dictionaries

Use null-prototype records for runtime-name dictionaries at the shim
boundary, including resolver coordinates, fragments, variable and argument
keys and input object fields. Retain the immutable empty coerced values
record and the schema-owned coordinate index. Use ordinary objects for
fixed-shape adapter state. Allocate fresh writable callback arguments with
the same null-prototype record factory as native input coercion. Centralise thenable classification in the shared execution
`pending` helper.

### Resolver routing by coordinate

Use native possible-type membership when routing fragment conditions.
At the public overlap boundary compare wrapper objects by identity. Consult
the current possible-type lists on each call and preserve custom subtype
dispatch. Bound repeated scans to small lists and release temporary wide
membership sets on return. When importing programmatic directives, index
the first declaration per name only if there are extension nodes.

Treat every document as readonly after handoff. Convert a foreign document
per request. In [split execution](#subscription-boundary) the prepared
subscription owns its conversion and routing through all source and event
calls. Across independent requests retain conversions, routes, checks and
[operation recipes](0009-execution.guide.md#operation-recipes) only for
parser-owned roots. Never register a caller root as a parser view during
conversion. Test both a fresh parse and a spread of its document.
Keep the original operation, field and fragment nodes
for resolver metadata, including supplied locations and extensions.
Preserve the parser's lazy views on mixed documents. A replacement returned
by a visitor has its own conversion and checks. Neither conversion nor
routing provides a runner admission proof.

Store structural routing with the schema and document. Retain only selectors
that identify a real operation. Share the reachable coordinates across
execution modes and select the ordinary or incremental schema separately.
Keep abstract resolver binding in a separate helper so concrete operations
can skip creating the closures and captured state for abstract expansion.
Follow reachable fragments and expand abstract results lazily as execution
resolves each concrete parent type, caching expanded selection sets per
concrete parent on the operation route. Bound repeated traversal by selection
set and concrete parent. Leave directive outcomes, runtime types and variables
to execution.

Read current field records and installed resolve, subscribe, type and object
hooks at execution entry for already-routed types, and on first resolution of a
newly expanded concrete type. Snapshot each possible object's `isTypeOf`,
including its absence. Check the resolved object before completing its
fields, even when the same predicate participated in resolution.
Only the default type resolver may use `__typename` to resolve a type
before constructing resolver info.
Reuse schema callback bindings only on their operation route while field
records, installed hooks and subscription source type match by identity.
For fully enumerated routes, a request fallback that supplies no binding
does not prevent reuse. Keep abstract routes with custom fallbacks local
because later expansion can reach a fallback.
Keep each snapshot stable for overlapping executions. Keep request fallbacks,
adapter state, context, signals and paths local to the execution or delivery. Let the default property route handle
unbound fields. Retain concrete composite path steps through inline and named fragments.
Merge compatible steps by response key. Derive terminal keys and types
from the resolver field. Record ancestors during dispatch only where
abstract results, shared selections or incompatible steps under one
response key leave their types unresolved.
Link new leaf field, literal and input object field views to their native
records with paired private slots. For shared boolean and null constants,
link only from the view to the native record. Preserve plain prototypes
and own keys. Reuse existing views and never link caller-supplied views.
Use weak associations for the remaining native and shim views, fragment
arguments and variable lists.
The fragment-signature and variable-usage indexes belong to one validation
context. Keep shim schema wrappers, scalar hook adapters, possible types and
interface implementations with the schema that owns them.

### Lazy resolver info

Build `GraphQLResolveInfo` from the native resolver field view. Expose its
fields as enumerable own properties so object spread preserves the public
shape. Lazily build field nodes, paths, variables and helpers.
Declare `getAsyncHelpers().promiseAll<T>` as returning `Promise<T[]>` so
GraphQL Tools can extend resolver info under strict library checking.
Track all inputs for the completion hook even when one rejects. Verify
[consumer declarations](../bench/compat/probe-types.mts.fixture) in the built fixture.
Skip composite and enum output adaptation for scalar fields. Pass fresh
arguments, context and a retainable info view even to callbacks that
declare fewer parameters.
The adapter may record an abstract or composite ancestor path during
dispatch so later descendants can recover its concrete type. A resolver
can retain its view after execution or a later subscription event.

### Execution limits

Read `ExecutionArgs.options` once per adaptation. Forward `maxFieldErrors`
to the engine for validation and counting. Map `maxResponseNodes` to the
total and `maxNestedListExpansion` to both independent expansion counters
using the execution integration entry. Accept positive safe integers and
`Infinity` for each. Omission means unlimited, including on wrapped schemas.
Skip the expansion settings and budget when both expansion and total are
unlimited. Keep settings and counters off cached routes and schema views.

Use the [engine accounting and terminal results](0018-runner-security.guide.md#execution-and-delivery)
unchanged, including cancellation, list cleanup, shared incremental charges
and fresh counters per subscription event. The shim imports no runner policy
and performs no additional document or response walk. Apollo forwards
`executionOptions` to this same boundary. Leave request cancellation, HTTP
status and public formatting to the host. Check [direct execution and delivery](../packages/graphql-js/src/__tests__/execution.limits.test.ts)
and [Apollo forwarding](../bench/compat/server-requests.mjs).

### Subscription boundary

Deliver subscription events in source order. Start a pull directly when
none is pending. Queue a pull only behind a pending pull.
Cancel pending work promptly on return, throw, disposal or external abort.
Follow LLP 0009’s subscription source failure rules for pending reads and
at-most-once cleanup. Propagate cleanup failures on return or disposal
once a pull has started. Forward a thrown cause to the source’s throw method
when available. Call return once if throw is absent or yields another value.
Preserve the caller’s cause across cleanup failures and reject aborted
pulls with the signal’s reason.
Setup failures of the source and event field failures carry their response
path. Report a cleanup failure once, on the call that closed the stream.
Return from an incremental stream without waiting for list sources, as
GraphQL.js 17.1 does.

For hosts that allocate loaders per event, expose `validateSubscriptionArgs`,
`createSourceEventStream` and `executeSubscriptionEvent` at the root and
execution entries. Keep `subscribe` on its managed stream with a single
application context. A split host owns iteration, ordering, cancellation
and cleanup of the raw source. Opening returns the original async iterable
without acquiring its iterator. While opening is pending, observe abort
on a private dependent signal. Settle cancellation immediately with a
pathless setup error. Release the listener on settlement. If a source
arrives after cancellation, acquire its iterator once and call its optional
`return` without pulling. Ignore late failures. Once handed to the caller,
the source remains under caller control even on abort.
Executing an event requires no open source.

Assert schema validity before selecting an operation or coercing inputs.
After document validation, select a subscription, coerce variables and
collect its single root with [native preparation](0009-execution.guide.md#subscription-source-failures).
Return selection and input errors before calling the source. Throw a
`GraphQLError` for a selected query or mutation. Keep native inputs separate
from the public enum projection. During split preparation, capture supplied
values as coercion reads them. Build source metadata from those reads,
preserving the distinction between absent and explicitly undefined values.
Keep the original map as `rawVariableValues`. Associate preparation weakly with the
fresh variable values object so spreading the outer arguments preserves
it. Require the same schema, document, operation selector and operation
node. Never key preparation by caller-owned raw variables or coerce them
again. Keep foreign conversions and their structural routes local to
this preparation. Rebind live resolver hooks on each call.

Bind a fresh adapter for each explicit call, including abstract callbacks,
root metadata, paths, completion hooks and the external abort signal.
Track the whole asynchronous abstract resolution chain for
`asyncWorkFinished`. After each suspension check the field signal before
invoking an object predicate or expanding concrete routes. Abort can settle
the result while completion notification still waits for pending work.

For a subscription with `@experimental_disableErrorPropagation`, set
`errorPropagation` to false and request [local field errors](0009-execution.guide.md#subscription-source-failures)
for both managed and split events. Select the mode from the operation once.
The directive is experimental and must be declared for document validation.
Keep ordinary GraphQL propagation for subscriptions without this opt-in.

Use the same per-event execution limits and error adaptation as managed
subscriptions. A failed event cannot consume another event’s budget.
The [split tests](../packages/graphql-js/src/__tests__/execution.subscription.test.ts)
check context isolation, input reuse, overlapping callbacks and host
ownership. [SubscriptionSource](../packages/execution/tla/README.md#subscription-events)
checks the pending setup race and late disposal.
[SubscriptionOverlap](../packages/execution/tla/README.md#subscription-events)
continues to cover the managed scheduler. A host’s explicit calls impose
no new scheduling transitions on that model.

### Lexer comment limits

Comments tokenized on a supplied `Lexer` before parser construction count toward
`maxComments`. When `lookahead()` finds that the accumulated comment count already
exceeds the configured ceiling (with at least one comment linked), report the
limit error at the source offset of the first excess comment. When a fresh comment
read would exceed the ceiling (including negative ceilings on comment-bearing
sources while accepting comment-free sources), leave the comment unlinked and
restore the lexer's line tracking so retrying under a higher ceiling preserves
token coordinates.

## Verification and completion

Use the workspace-built consumer checks and shim scoreboard (LLP 0013) for observable
compatibility and throughput. Run the pinned consumer fixture against the
baseline and the shim. Exercise Apollo cache hints, Envelop response caching
and OneOf, Yoga’s local usage-report hash, GraphQL Tools directive readers
and Mercurius config reconstruction and extension. Exercise both SDL and
source-free shim schemas. Keep reporting local to the fixture. Test the
Mercurius directive round trip independently of its legacy incremental
transport, which the shim does not provide. The
[package differences table](../packages/graphql-js/README.md#differences-from-graphqljs-171)
records the supported boundary.
