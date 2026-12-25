export default [
  {
    name: 'wait for the resolver after abort',
    property: 'setupOutcome',
    find: "result = 'cancelled';",
    replace: "result = 'pending';",
  },
  {
    name: 'publish a late source',
    property: 'setupOutcome',
    find: 'disposing = true;',
    replace: "disposing = true;\n    result = 'handed';",
  },
  {
    name: 'keep listening after rejection',
    property: 'watcherLifetime',
    find: "listening = false;\n    result = 'error';",
    replace: "result = 'error';",
  },
  {
    name: 'skip disposal after cancellation',
    property: 'lateDisposal',
    find: 'returns += 1;',
    replace: 'returns += 0;',
  },
  {
    name: 'close the caller’s iterator on abort',
    property: 'lateDisposal',
    find: 'aborted = true;',
    replace: "aborted = true;\n  if (source === 'ready') returns += 1;",
  },
  {
    name: 'read a late iterator before disposal',
    property: 'noSetupPull',
    find: 'returns += 1;',
    replace: 'pulls += 1;\n    returns += 1;',
  },
];
