# @gqqql/graphql-js

## 0.2.0

### Minor Changes

- Expose `validateSubscriptionArgs`, `createSourceEventStream` and `executeSubscriptionEvent` in the GraphQL.js shim so servers can supply fresh loaders for each event. Reuse native subscription preparation across calls, by [@kitten](https://github.com/kitten) (See [#21](https://github.com/kitten/gqqql/pull/21) and [`fc86b5a`](https://github.com/kitten/gqqql/commit/fc86b5af0b6e39442835eaa26989e7c19588734b))

### Patch Changes

- Coerce programmatic `default.value` as external input and apply both `default.value` and `default.literal` to omitted field and directive arguments, by [@kitten](https://github.com/kitten) (See [#23](https://github.com/kitten/gqqql/pull/23) and [`38e64ef`](https://github.com/kitten/gqqql/commit/38e64ef953ab6342731142992ee2bbffd279d815))
- ⚠️ Fix TypeScript inference for `getNullableType` and `isNonNullType` so input and output types stay distinct even when `isListType` runs first (See [#20](https://github.com/kitten/gqqql/pull/20))
- Updated dependencies (See [#23](https://github.com/kitten/gqqql/pull/23), [`38e64ef`](https://github.com/kitten/gqqql/commit/38e64ef953ab6342731142992ee2bbffd279d815), [#24](https://github.com/kitten/gqqql/pull/24), [#21](https://github.com/kitten/gqqql/pull/21), and [`fc86b5a`](https://github.com/kitten/gqqql/commit/fc86b5af0b6e39442835eaa26989e7c19588734b))
  - @gqqql/printer@0.1.1
  - @gqqql/values@0.1.1
  - @gqqql/execution@0.1.1
  - @gqqql/schema@0.1.1
  - @gqqql/validation@0.1.1

## 0.1.0

### Minor Changes

- Initial release, by [@kitten-agent](https://github.com/kitten-agent) (See [`bfe6f12`](https://github.com/kitten/gqqql/commit/bfe6f12a7790b7592119e691ae30c1b8ed80407e))

### Patch Changes

- Updated dependencies (See [`bfe6f12`](https://github.com/kitten/gqqql/commit/bfe6f12a7790b7592119e691ae30c1b8ed80407e))
  - @gqqql/ast@0.1.0
  - @gqqql/errors@0.1.0
  - @gqqql/execution@0.1.0
  - @gqqql/printer@0.1.0
  - @gqqql/query-parser@0.1.0
  - @gqqql/schema@0.1.0
  - @gqqql/schema-parser@0.1.0
  - @gqqql/validation@0.1.0
  - @gqqql/values@0.1.0
