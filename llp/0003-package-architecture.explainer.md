# LLP 0003: Package architecture

**Type:** Explainer\
**Status:** Active\
**Systems:** Packages, API\
**Related:** LLP 0000, LLP 0001, LLP 0006, LLP 0007, LLP 0008, LLP 0009, LLP 0010, LLP 0011, LLP 0015, LLP 0016, LLP 0019

## Packages

Library workspaces are public `@gqqql/*` packages. The root, benchmark and
verification workspaces remain private.

| Package | Owns | Spec |
|---|---|---|
| `@gqqql/ast` | gqqql AST node types (see [AST shape](#ast-shape)), numeric kind tags, operation kinds, node guards. No runtime dependencies. | §2, §3 (node shapes) |
| `@gqqql/errors` | Plain error records (message, a source offset for parser errors only, path, schema coordinate, extensions) collected in contexts and returned as data; conversion to the response error shape. No `Error` subclass; `GraphQLError` exists only in the shim. | §7.1.6 |
| `@gqqql/query-parser` | Lexer and parser for executable documents, values and types; schema coordinate parsing. | §2, §2.14, Appendix C |
| `@gqqql/schema-parser` | Parser for type system and type system extension documents. | §3, §3.1, Appendix C |
| `@gqqql/printer` | Printing executable and type system ASTs; string and block string printing. | §2.10.4 |
| `@gqqql/visitor` | Control-flow visitors (`Next`/`Skip`/`Break`, no replacement returns), composed visitors, folders for transforms, paths. | — |
| `@gqqql/schema` | Schema model, builders (SDL AST, config, introspection result), schema validation, introspection data, schema pointer, coordinate resolution, schema printing. | §3, §4, §2.14 |
| `@gqqql/validation` | Executable-document rules and a shared traversal. | §5 |
| `@gqqql/values` | Input coercion, variable and argument coercion, leaf result coercion, AST value conversion. | §3.5, §3.9–§3.12, §6.1.2, §6.4.1, §6.4.3 |
| `@gqqql/execution` | Request execution: operation selection, plans, breadth-first executor, mutations, subscriptions, error handling, result types and incremental payload types. | §6, §7, RFC #1110 |
| `@gqqql/builder` | Typed code-first refs, field and argument contracts, native schema/resolver bundle assembly and development SDL saving (LLP 0019). | §3 |
| `@gqqql/runtime` | Primary host facade for a feature profile, Fetch and Node HTTP adapters, WebSocket and SSE transports, decoded operations, response encoders, admission caches and phase timings (LLP 0016, LLP 0017). | HTTP §3–§5 |
| `@gqqql/graphql-js` | Compatibility layer for libraries that expect graphql-js, of lower priority than the runner. The only package with graphql-js shapes, exposed only where consumers need them (LLP 0011). | — |

Native result types live in execution. The runner owns the transport
encoders and exposes them through its response subpath for custom hosts.
Import `GraphQLResult`, `ExecutionResult`, `RequestError`, and
`IncrementalPayload` from `@gqqql/execution`. Import serialization, status,
media negotiation and streaming helpers from `@gqqql/runtime/response`.

Private workspace packages: `verification` (graphql-tla adapter and TLA+
runner, LLP 0022) and `bench` (LLP 0013). There is no separate engine package.
Execution owns Engine-scoped loader state; the runner/host owns document caches.
Keep their lifetimes separate and add no orchestration layer to the hot path.

Internal packages use plain records and a schema pointer (LLP 0000). No package except
`@gqqql/graphql-js` defines or accepts graphql-js shapes or utilities
(`DocumentNode` with `NameNode`s and `Location`s, `TypeInfo`,
`GraphQLSchema` classes, `GraphQLError`, `GraphQLResolveInfo`,
`buildClientSchema`, `getOperationAST`, `valueFromAST` and similar). Table:
[requirements](./0000-boundaries.explainer.md#internal-shapes).

## Dependency graph

Direct production dependencies are declared in package manifests. Layers,
lowest first: `ast`; `errors`; `query-parser`, `schema-parser`, `printer`,
`visitor`; `schema`; `values`; `validation`; `execution`; `builder`; `graphql-js`;
`runtime`. The executable and SDL parsers depend only on AST records and
syntax errors, never on one another. Schema's public `typeRef` helper uses
executable type parsing; introspection default values use SDL constant parsing.

Typed `/internal` subpaths own parser admission and scanner limits, variable argument
recipes, execution integration and deadline contracts. Consumers import those
contracts rather than restating registry-symbol types or attaching hidden
methods to public functions. The AST internal entry owns executable-root
observation. Printer owns bounded literal rendering for diagnostics (LLP 0008).
Validation owns its standard-grammar switch. Shared entrypoints
are emitted from one package graph so private state is not duplicated.
Builder depends on ast, schema, values and execution. It imports schema
only through schema/internal and constructs native type nodes directly. Production
builder sources must not import either parser or the parsing typeRef helper,
including renamed imports. Namespace/dynamic schema/internal access is disallowed
so it cannot conceal that helper. Runtime and shim do not depend on
builder. The graph check enforces this source boundary separately from layering.

Schema owns public untyped construction and plain native record constructors.
Builder uses runnable records directly, readonly caller data and one boundary
identity check. It adds no copying, snapshotting or freezing protocol. Both paths
share graph finalization. Type-checked builder schemas bypass full schema
validation. Validate untyped inputs in full. Treat inputs and indexes as
readonly. Print native metadata directly.

Treat `Schema.source` and `Schema.document` as optional inspection views.
SDL, config and introspection constructors expose both lazily. The source
projection represents declarations and extensions and may reorder unrelated
top-level entries. The document projection represents merged definitions.
Neither provides an authored global order log. Builder schemas omit both
properties, including on profile variants and extensions. Use the graph and
owner-specific facts for validation, binding, printing and extension (LLP 0007).
Derive shim metadata on demand (LLP 0011).

Schema's internal phase entry omits the SDL-dependent introspection builder;
the runtime runner and its execution dependencies use it to avoid loading SDL
parsing. The public schema entry keeps the unbound builders. The runtime
imports the profile-aware introspection builder from the separate
`@gqqql/schema/internal/introspection` entry.

[The graph check](../scripts/check-graph.mjs) enforces library layer order
across manifest sections. Declare each direct workspace dependency once.
Require a production import or re-export (including types) for each runtime
dependency. Put test-only imports in development dependencies. Only files under `__tests__` may use declared development
dependencies and relative imports into [shared test helpers](../verification/helpers/).
Keep all other relative imports inside the package. The graph check does not
scan bench or verification imports. The workspace-wide
GraphQL dependency restriction allows only the shim and bench to depend on
`graphql`.
Use the executor's `validate` option or a prevalidated document (Spec §6.1.1).
Incremental execution validates by default.

## Why this split

Tie-breakers: correctness and performance (LLP 0000). Each spec chapter's
implementation can be tested alone. AST types, executable parsing and printing
have separate packages so consumers can reuse one without the others. SDL
parsing is separate from executable parsing. Schema metadata, its pointer and
builders share one owner; schema validation (§3) and introspection (§4) belong
there too. Values and execution follow the spec's chapter boundaries (§6, §7).

Parse, validate, execute and subscribe are plain phase functions with their
own signature types. Context is host-owned and opaque to execution; immutable
schema metadata belongs to `schema`, resolver wrapping to the shim. The runner
owns caches, trusted IDs, error/response policy and phase instrumentation.
There is no public testing package, hook orchestration or engine layer.
Parser/validation reuse follows LLP 0016; plans follow LLP 0009.

## Public entry points

Agree public names and renames with the maintainer. Keep retired imports
removed. Before removing a package, check its supported consumers and the
package graph for dependencies on its exports. Remove redundant packages
whose exports have no supported consumer and whose work belongs in the
remaining layers.

Use runtime checks at JavaScript and untyped transport boundaries. On
typed internal paths, express the invariant in the types and remove
checks that duplicate it. Preserve observable checks for absent array
entries, external data and state that can change across calls.

The thirteen package manifests define supported imports. The
[runtime facade](../packages/runtime/src/index.ts) binds a feature profile
to parsing, schema construction, validation, execution and the runner.
Its root exports `createGraphQL`, `markSafeError`, `responseErrorCause`,
`graphqlTransportWs` and the public types for feature settings, runners,
operations, WebSocket connections and security policy.
Applications embedding individual phases can use their package exports.
`@gqqql/runtime/runner` exposes `createRunner` through its own implementation
entry, without importing the SDL facade. A runner owns readiness and
decoded `run` execution. The independent `/fetch` and `/node` adapters bind
HTTP endpoints to that state. Keep Node dependencies in the Node entry.
`/response` and `/websocket` expose encoders and WebSocket sessions (LLP 0016).
The shim's package export map defines its compatibility paths (LLP 0011).

## AST shape

Decided: native AST nodes use plain records:

- Treat parsed and caller-supplied AST records and arrays as immutable. Each
  node kind has a fixed public shape, created once with all fields.
  Keep the standard executable document's sighting slot private. It is
  not an own property exposed to reflection or copying (LLP 0009).
- The printer may associate a lazy rendering function with a fresh scalar
  occurrence it creates for a programmatic schema. Key the association
  weakly by that occurrence. Never register a borrowed or shared record.
  Limit the lookup to empty strings and integer `-0`, the two values
  the factory creates. Unregistered occurrences print as written.
  Only rendering calls the function. Its result can have a different
  shape without changing the input that coercion sees.
- Kinds are small numeric tags; there is no string `Kind` enum.
- Names, aliases and type names are plain strings, not `NameNode` wrappers.
  Selections, arguments, directives and variable definitions are always
  present, using shared readonly empty arrays. Treat borrowed records and
  returned values as readonly. Use `readonly` types where expressible and
  assume no mutation elsewhere. Do not copy to tolerate later writes.
  Require a specific uncertain boundary for a freeze. Guard it with
  `process.env.NODE_ENV === 'development'` and test both modes. Keep freezes
  disabled when the host supplies no `process` or no `process.env`. The
  [source lint](../scripts/lint/gqqql.mjs) requires each freeze site to be
  listed explicitly. Freeze the shared empty AST list in development when
  it is created. Use the same shallow guard only on arrays the library owns.
- Share native true, false and null records. Identify occurrences by their
  parent and position, never by literal identity. Keep other values local.
- Nodes carry no positions. The parser records offsets on syntax
  and limit errors. Keep lexer and source objects off native nodes.
- Keep dynamic planning and validation-rule indices within their execution
  and validation lifetimes. Reuse only the bounded structural plan for an
  eligible Document (LLP 0009).

Tie-breaker: performance. The shim offers lazy look-alike views of the AST
only where a consumer reads documents, and a full `DocumentNode` converter as
a separate opt-in export (LLP 0011). LLP 0013 covers shim benchmarks.

## Error records

Errors inside gqqql are plain records (message; a source offset for
syntax errors or explicit locations supplied by the caller;
path; the schema coordinate (Spec §2.14) of the
element involved, where there is one; extensions; and the cause for a thrown
resolver error). They are
collected in a context and returned as data. Formatting a syntax error computes its line and column
(LLP 0000). `syntaxLocation` needs only the source and UTF-16 offset.
Clamp the scan to the source bounds. Keep cause-presence and safe-error
lookups on the internal errors entry, sharing state with the formatter. Record the original cause of a
disclosure-preserving wrapper privately by identity at creation. This lets
adapters distinguish a wrapped failure from an arbitrary object carrying a
`cause` property without granting disclosure or changing the response.
The shim provides `GraphQLError`. Tie-breaker: performance.

Validation and execution errors without supplied positions omit `locations`. Spec §7.1.6 makes them
a SHOULD for errors tied to a point in the document, so this is a conscious,
maintainer-approved departure at SHOULD level (LLP 0000). A field
error keeps its response `path`, including when no schema coordinate
applies. In the response the coordinate is serialised as
`extensions.coordinate` only, with no top-level entry.
`responseErrorCause(error)` from `@gqqql/errors` or `@gqqql/runtime` reads
the original cause from the formatted error without adding it to the wire
result. `markSafeError(error, extensions?)` returns the same object and records
the disclosure decision privately, including for frozen errors (LLP 0018).
