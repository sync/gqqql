export default [
  {
    name: 'ignore maxPendingIncremental cap when staging a nested defer child',
    property: 'PendingWithinCap',
    find: '           childReserved == resAfterStream < cap',
    replace: '           childReserved == TRUE',
  },
  {
    name: 'leak the reservation of a failed unit',
    property: 'ReservationBalanced',
    find: "     /\\ reserved' = reserved - Cardinality(units)",
    replace:
      "     /\\ reserved' = reserved - Cardinality(units) + (IF siblingState = \"settledFail\" THEN 1 ELSE 0)",
  },
  {
    name: 'blindly inline an unbounded nested stream when maxPendingIncremental overflows',
    property: 'OverflowInlinesOrRejects',
    find: '             IF streamReserved THEN "staged"\n             ELSE IF streamBounded THEN "inlined"\n             ELSE "limitErr"',
    replace: '             IF streamReserved THEN "staged"\n             ELSE "inlined"',
  },
  {
    name: 'announce a nested defer child before its parent stage publishes',
    property: 'StagedHiddenUntilParentPublishes',
    find: '          /\\ announced\' = announced',
    replace:
      '          /\\ announced\' = announced \\cup (IF childReserved THEN {"child"} ELSE {})',
  },
  {
    name: 'announce children of a parent that failed',
    property: 'NoChildAnnouncedAfterParentFailure',
    find: "     /\\ announced' = announced \\cup newAnnounced",
    replace:
      "     /\\ announced' = announced \\cup newAnnounced \\cup (IF \"parent\" \\in units /\\ ~parentOk THEN {\"child\"} ELSE {})",
  },
  {
    name: 'discard a settled parent when its sibling fails in the same batch',
    property: 'FailureStaysInItsUnit',
    find: '          delivered \\cup (IF parentOk THEN {"parent"} ELSE {})',
    replace:
      '          delivered \\cup (IF parentOk /\\ siblingState # "settledFail" THEN {"parent"} ELSE {})',
  },
  {
    name: 'discard a buffered nested stream when the defer beside it fails',
    property: 'FailureStaysInItsUnit',
    find: '             (IF StreamReady THEN {"stream"} ELSE {})\n        /\\ phase\'',
    replace:
      '             (IF StreamReady /\\ childState # "settledFail" THEN {"stream"} ELSE {})\n        /\\ phase\'',
  },
  {
    name: 'discard settled results when the deadline expires',
    property: 'FailureStaysInItsUnit',
    find: "  /\\ delivered' = delivered \\cup (succeeded \\cap pending)",
    replace: "  /\\ delivered' = delivered",
  },
  {
    name: 'drop unannounced staged children of a settled parent on deadline expiry instead of folding',
    property: 'DeadlineFoldsStagedChildren',
    find: "  /\\ wireChildrenFolded' = HasStaged",
    replace: "  /\\ wireChildrenFolded' = wireChildrenFolded",
  },
  {
    name: 'leave the nested stream cursor open when the deadline folds it',
    property: 'CursorClosedAtEnd',
    find: "  /\\ reserved' = 0\n  /\\ cursorOpen' = FALSE\n  /\\ wireTimedOut' = TRUE",
    replace: "  /\\ reserved' = 0\n  /\\ cursorOpen' = cursorOpen\n  /\\ wireTimedOut' = TRUE",
  },
  {
    name: 'stall deadline completion when parent is still pending',
    property: 'EventuallyDone',
    find: 'CompleteTimedOut ==\n  /\\ phase = "running"\n  /\\ deadline',
    replace:
      'CompleteTimedOut ==\n  /\\ phase = "running"\n  /\\ deadline\n  /\\ parentState # "pending"',
  },
].map(mutant => ({
  ...mutant,
  file: 'IncrementalPublish.tla',
  module: 'IncrementalPublish.tla',
}));
