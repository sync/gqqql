# @dblechoc/gqqql

This is a fork of [gqqql](https://github.com/kitten/gqqql), a GraphQL engine for
TypeScript by [Phil Pluckthun](https://github.com/kitten). It carries changes that
upstream does not have.

**This fork is being retired. Use the
[`@gqqql/*` packages](https://github.com/kitten/gqqql#packages).** gqqql 0.1.2 has the
fixes that upstream wanted. The remaining differences are deliberate choices upstream,
and no new versions of this package are planned.

Report problems with this package to
[sync/gqqql](https://github.com/sync/gqqql/issues), not upstream.

## Differences from gqqql 0.1.1

- **Overlapping `@defer`.** gqqql 0.1.1 also defers a fragment that shares fields
  with its parent or another fragment
  ([#24](https://github.com/kitten/gqqql/pull/24)). This package keeps its own
  version, which it had first. Each shared field still runs once. Patches can come in
  a different order and be split differently.
- **Failed fragments and streams.** One that fails no longer completes its
  siblings without their data. Upstream drops them on purpose
  ([#26](https://github.com/kitten/gqqql/issues/26)). At a deadline, each unfinished
  fragment or stream reports its own timeout. A nullable field that several still
  wait for reports it once.
- **Defer around a list.** `rows { id } ... @defer { rows { id price } }` calls the
  batch resolver or loader of `price` once. gqqql 0.1.1 calls it once per row. Both
  call it once per row when the `@defer` is inside `rows`.
- **Limits.** The overlapping fragments of an object arrive with their parent when
  there are 64 or more of them or when `maxPending` has no room for all of them.
  gqqql 0.1.1 has no limit of 64 and still defers the ones that fit.
- **Null conditions.** A variable that supplies null for the `if` of `@skip` or
  `@include` fails the selection set that holds it. gqqql counts a null as
  false on purpose ([#28](https://github.com/kitten/gqqql/issues/28)).
- **OneOf variables.** Validation refuses a nullable variable in a `@oneOf` field,
  also when it has a default.
- **Own arguments.** Rows of a list share one arguments object, as in gqqql 0.1.1.
  Set `[ownedArguments]: true` on a request, with the symbol from
  `/execution/internal`, to give each resolver call its own. Values that come from
  variables and defaults stay shared, as in GraphQL.js.
- **Cleanup.** A list source that opens after an abort is closed. The `return()` of an
  incremental or subscription stream waits until its open sources have closed, and
  rejects with the first cleanup failure. Loader values that arrive late are not
  closed.
- **Opening subscriptions.** `subscribe()` settles when its signal aborts, even if the
  source is still opening. Errors from opening one have the field's `path`.
- **Late subscription sources.** Set `[sourceCleanup]` on a request, with the symbol
  from `/execution/internal`, to receive the close of a source that opened after the
  request was aborted: `(cleanup: Promise<void>) => void`. The promise rejects with the
  original error. Runners do not pass it on. List sources that open after `execute()` was
  aborted are closed without such a report.
- **Rule errors.** The `report()` of a validation rule takes `extensions` as its
  third argument.
- **One package.** Upstream publishes thirteen packages. This one bundles eleven
  of them, without dependencies. The GraphQL.js shim (`@gqqql/graphql-js`) and the
  schema builder (`@gqqql/builder`) are left out.
- **ES modules only.** Node 22.12 and later can load them with `require` too.

## Install

```sh
npm install --save-exact @dblechoc/gqqql
```

Replace `@gqqql/` in an import with `@dblechoc/gqqql/`. Everything else, `internal`
entries included, keeps its upstream path. `internal` entries can change in any release.

```ts
import { createGraphQL } from '@dblechoc/gqqql/runtime';

const graphql = createGraphQL({ features: { incrementalDelivery: true } });
const schema = graphql.schemaFromSDL(`
  type Query { product: Product }
  type Product { name: String reviews: [String!] }
`);
const document = graphql.parse(`{
  product { name ... @defer { name reviews } }
}`);

const result = await graphql.executeIncrementally({
  schema,
  document,
  root: { product: { name: 'Pen', reviews: async () => ['Writes well'] } },
});
if (Symbol.asyncIterator in result) {
  for await (const payload of result) console.log(JSON.stringify(payload));
}
```

| Entry | Upstream documentation |
| --- | --- |
| `/runtime`, `/runtime/fetch`, `/runtime/node`, `/runtime/response`, `/runtime/runner`, `/runtime/websocket` | [runtime](https://github.com/kitten/gqqql/tree/main/packages/runtime#readme) |
| `/execution` | [execution](https://github.com/kitten/gqqql/tree/main/packages/execution#readme) |
| `/schema` | [schema](https://github.com/kitten/gqqql/tree/main/packages/schema#readme) |
| `/validation` | [validation](https://github.com/kitten/gqqql/tree/main/packages/validation#readme) |
| `/query-parser`, `/schema-parser`, `/printer`, `/visitor` | [query-parser](https://github.com/kitten/gqqql/tree/main/packages/query-parser#readme), [schema-parser](https://github.com/kitten/gqqql/tree/main/packages/schema-parser#readme), [printer](https://github.com/kitten/gqqql/tree/main/packages/printer#readme), [visitor](https://github.com/kitten/gqqql/tree/main/packages/visitor#readme) |
| `/ast`, `/errors`, `/values` | [ast](https://github.com/kitten/gqqql/tree/main/packages/ast#readme), [errors](https://github.com/kitten/gqqql/tree/main/packages/errors#readme), [values](https://github.com/kitten/gqqql/tree/main/packages/values#readme) |

## Versions

The number after `fork` counts releases on the same upstream version.

- `0.1.1-fork.2` adds `sourceCleanup`.
- `0.1.1-fork.1` takes in gqqql 0.1.1, except for its `@defer` change.
- `0.1.0-fork.3` fails on a null condition also when a resolver has read the selection
  first, and makes `ownedArguments` cheaper.
- `0.1.0-fork.2` adds everything from null conditions to rule errors above.
- `0.1.0-fork.1` was the first release.

## License

MIT, copyright Phil Pluckthun. See `LICENSE.md`.
