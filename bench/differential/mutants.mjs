// @ref LLP 0004#differential-mutation-coverage
export const mutants = [
  {
    id: 'parse-leading-zero',
    file: 'packages/query-parser/src/lexer.ts',
    find: `  if (code === 48) code = codeAt(++cursor, source);
  else {
    do {
      code = codeAt(++cursor, source);
    } while (isDigit(code));
  }`,
    replace: '  do { code = codeAt(++cursor, source); } while (isDigit(code));',
  },
  {
    id: 'parse-newline-escape',
    file: 'packages/query-parser/src/lexer.ts',
    find: String.raw`    case 110:
      return '\n';`,
    replace: "case 110: return 'n';",
  },
  {
    id: 'validate-unknown-field',
    file: 'packages/validation/src/context.ts',
    find: 'if (parent) {',
    replace: 'if (parent && !name) {',
  },
  {
    id: 'validate-subscription-root-count',
    file: 'packages/validation/src/structure.ts',
    find: `    if (typeof operation.key !== 'string') {
      context.report('A subscription must select exactly one root response field.');
    }`,
    replace: '',
  },
  {
    id: 'coerce-singleton-list',
    file: 'packages/values/src/input.ts',
    find: '    const values = new Array<unknown>(items ? items.length : 1);',
    replace: `    if (!items) {
      const unwrap = (value: unknown) => value === Fail ? state.fail(atInput(state.error!, 0)) : value;
      return depth >= maxDepth ? state.defer(coerce, raw, variables, slot, unwrap)
        : unwrap(coerce(state, depth + 1, raw, variables, slot));
    }
    const values = new Array<unknown>(items.length);`,
  },
  {
    id: 'coerce-default',
    file: 'packages/values/src/input.ts',
    find: '      if (cached !== undefined) return cached;',
    replace: '      if (raw === undefined) return undefined; if (cached !== undefined) return cached;',
  },
  {
    id: 'coerce-empty-oneof',
    file: 'packages/values/src/input.ts',
    find: '      if (oneOf) {',
    replace: '      if (oneOf && Object.keys(input).length !== 0) {',
  },
  {
    id: 'coerce-custom-output',
    file: 'packages/values/src/scalars.ts',
    find: 'const value = hooks.coerceResult(raw);',
    replace: 'const value = raw;',
  },
  {
    id: 'collect-ignore-skip',
    file: 'packages/execution/src/plan.ts',
    find: "    if (directive.name === 'skip' ? value === true : value !== true) return false;",
    replace: "    if (directive.name === 'include' && value !== true) return false;",
  },
  {
    id: 'collect-drop-merged-selections',
    file: 'packages/execution/src/plan.ts',
    find: '  const first = fields[0];',
    replace: '  const first = fields[0];\n  if (fields.length > 0) return first;\n',
  },
  {
    id: 'collect-ignore-fragment-bindings',
    file: 'packages/execution/src/plan.ts',
    find: '    prepared.set(caller, values);\n  }\n  return values;',
    replace: '    prepared.set(caller, values);\n  }\n  return caller;',
  },
  {
    id: 'null-omit-bubbling',
    file: 'packages/execution/src/engine.ts',
    find: '    while (nullable.required && nullable.parent) nullable = nullable.parent;',
    replace: '',
  },
  {
    id: 'null-drop-error-indices',
    file: 'packages/execution/src/engine.ts',
    find: `path: this.responsePath(position),
      coordinate: field.coordinate,
      cause,
      extensions`,
    replace: "path: this.responsePath(position).filter(key => typeof key !== 'number'), coordinate: field.coordinate, cause, extensions",
  },
  {
    id: 'null-retain-root-data',
    file: 'packages/execution/src/engine.ts',
    find: '    write(nullable, null);',
    replace: '    if (nullable.parent) write(nullable, null);',
  },
  {
    id: 'shim-drop-ast-alias',
    file: 'packages/graphql-js/src/language/conversion.ts',
    find: "[Kind.FIELD]: [NativeKind.Field, [['alias', 'name'], name, args, directives, selectionSet]],",
    replace: "[Kind.FIELD]: [NativeKind.Field, [name, args, directives, selectionSet], { alias: null }],",
  },
  {
    id: 'shim-drop-result-errors',
    file: 'packages/graphql-js/src/execution.ts',
    find: '    errors: records.map(record => {',
    replace: '    errors: records.slice(0, 0).map(record => {',
  },
  {
    id: 'incremental-overshoot-initial-count',
    file: 'packages/execution/src/incremental.ts',
    find: `    return {
      initialCount,
      label: typeof result.value.label === 'string' ? result.value.label : undefined,
    };`,
    replace: "    return { initialCount: initialCount + 1, label: typeof result.value.label === 'string' ? result.value.label : undefined };",
  },
];

export const surfaceMutants = [
  {
    id: 'introspection-hide-deprecated-entries',
    suite: 'introspection.test.ts',
    file: 'packages/schema/src/introspection.ts',
    find: '  const result: U[] = [];',
    replace: '  includeDeprecated = false;\n  const result: U[] = [];',
  },
  {
    id: 'introspection-drop-specified-by',
    suite: 'introspection.test.ts',
    file: 'packages/schema/src/introspection.ts',
    find: "stringArgument(record, 'specifiedBy', 'url')",
    replace: 'null',
  },
  {
    id: 'sdl-ignore-extension-fields',
    suite: 'sdl.test.ts',
    file: 'packages/schema/src/build.ts',
    find: 'if (!fields) result.fields.push(field);',
    replace: 'if (!fields) continue;',
  },
  {
    id: 'sdl-print-without-input-defaults',
    suite: 'sdl.test.ts',
    file: 'packages/printer/src/index.ts',
    find: `    renderType(node.type) +
    defaultValue(node.defaultValue, indent) +`,
    replace: `    renderType(node.type) +`,
  },
  {
    id: 'subscription-reuse-setup-root-for-events',
    suite: 'subscription.test.ts',
    file: 'packages/execution/src/execute.ts',
    find: `).runSubscriptionEvent(event, eventFields);`,
    replace: `).runSubscriptionEvent(request.root, eventFields);`,
  },
  {
    id: 'subscription-close-after-first-event',
    suite: 'subscription.test.ts',
    file: 'packages/execution/src/stream.ts',
    find: 'current.resolve(result);',
    replace: 'current.resolve(result); abort();',
  },
  {
    id: 'subscription-hide-source-failure',
    suite: 'subscription.test.ts',
    file: 'packages/execution/src/stream.ts',
    find: 'current.reject(result.error);',
    replace: 'current.resolve(done);',
  },
  {
    id: 'subscription-cleanup-overrides-source-error',
    suite: 'subscription.test.ts',
    file: 'packages/execution/src/stream.ts',
    find: `      try {
        current.reject(result.error);
      } finally {
        abort();
      }`,
    replace: 'void close().then(() => current.reject(result.error), current.reject);',
  },
];

export const deliveryProtocolMutants = [
  {
    id: 'delivery-offset-pending-ids',
    suite: 'incremental.test.ts',
    file: 'packages/execution/src/incremental.ts',
    find: 'const id = String(this.nextId++);',
    replace: 'const id = String(++this.nextId);',
  },
  {
    id: 'delivery-drop-completion',
    suite: 'incremental.test.ts',
    file: 'packages/execution/src/incremental.ts',
    find: '    value.completed = completed;',
    replace: '    if (completed.some(item => item.errors)) value.completed = completed;',
  },
  {
    id: 'delivery-move-deferred-error-to-completion',
    suite: 'incremental.test.ts',
    file: 'packages/execution/src/incremental.ts',
    find: '      patch = errors ? { id, data, errors } : { id, data };\n      completed = [{ id }];',
    replace: '      patch = { id, data };\n      completed = [errors ? { id, errors } : { id }];',
  },
  {
    id: 'delivery-offset-stream-index',
    suite: 'incremental.test.ts',
    file: 'packages/execution/src/incremental.ts',
    find: 'return errors?.length ? { id, subPath: [start], items, errors } : { id, subPath: [start], items };',
    replace: 'return errors?.length ? { id, subPath: [start + 1], items, errors } : { id, subPath: [start + 1], items };',
  },
  {
    id: 'delivery-leak-stream-on-return',
    suite: 'incremental.test.ts',
    file: 'packages/execution/src/incremental.ts',
    find: '    for (const source of this.activeSources) this.release(source);',
    replace: '    this.activeSources.clear();',
  },
  {
    id: 'delivery-retain-invalidated-work',
    suite: 'incremental.test.ts',
    file: 'packages/execution/src/incremental.ts',
    find: '    if (next === true) return true;\n    if (!next) return false;',
    replace: '    if (next === true) return false;\n    if (!next) return false;',
  },
  {
    id: 'http-wrong-get-mutation-status',
    suite: 'http.test.ts',
    file: 'packages/runtime/src/runner.ts',
    find: `single(formatted, 405, 'POST'),
              )
            : single(result, 405, 'POST');`,
    replace: `single(formatted, 400, 'POST'),
              )
            : single(result, 400, 'POST');`,
  },
  {
    id: 'http-send-legacy-type-for-modern',
    suite: 'http.test.ts',
    file: 'packages/runtime/src/runner.ts',
    find: "(legacyFailure ? modern : media) + '; charset=utf-8'",
    replace: "(legacyFailure ? modern : legacy) + '; charset=utf-8'",
  },
  {
    id: 'http-execute-without-variables',
    suite: 'http.test.ts',
    file: 'packages/runtime/src/operation.ts',
    find: `      variables: parameters.variables,`,
    replace: `      variables: undefined,`,
  },
  {
    id: 'http-partial-as-ok',
    suite: 'http.test.ts',
    file: 'packages/runtime/src/response.ts',
    find: '  return result.errors?.length ? 294 : 200;',
    replace: '  return 200;',
  },
  {
    id: 'http-accept-non-json-body',
    suite: 'http.test.ts',
    file: 'packages/runtime/src/request.ts',
    find: "acceptsJSON(request.headers.get('content-type') ?? '')",
    replace: "acceptsJSON('application/json')",
  },
  {
    id: 'ws-send-pong-instead-of-ack',
    suite: 'websocket.test.ts',
    file: 'packages/runtime/src/websocket.ts',
    find: `send('{"type":"connection_ack"}')`,
    replace: `send('{"type":"pong"}')`,
  },
  {
    id: 'ws-complete-before-result',
    suite: 'websocket.test.ts',
    file: 'packages/runtime/src/websocket.ts',
    find: `              const sent = send(
                nextPrefix +
                  JSON.stringify(security.maskErrors ? maskResult(result) : result) +
                  '}',
              );`,
    replace: "              terminal('complete');\n              const sent = send(nextPrefix + JSON.stringify(security.maskErrors ? maskResult(result) : result) + '}');",
  },
  {
    id: 'ws-wrong-duplicate-operation-close',
    suite: 'websocket.test.ts',
    file: 'packages/runtime/src/websocket.ts',
    find: "if (active.has(id)) return close(4409, 'Operation ID already subscribed');",
    replace: "if (active.has(id)) return close(4400, 'Operation ID already subscribed');",
  },
  {
    id: 'ws-client-complete-leaks-source',
    suite: 'websocket.test.ts',
    file: 'packages/runtime/src/websocket.ts',
    find: '            active.delete(id);\n            cancel(operation);',
    replace: '            active.delete(id);',
  },
];
