export default [
  {
    name: 'run item resolvers when an in-flight read resolves after cancellation',
    property: 'NoCancelledStreamExecution',
    find: '  /\\ IF aborted \\/ fieldErrorLimit THEN\n       UNCHANGED <<\n         initialState, streamOpened, fieldErrorLimit, stageCancelled,\n         pendingIds, returnedEarly, wirePatchAfterLimit,\n         wireChildAfterLimit, demand, started, aborted, deadline,\n         flushState, fatal, deferState, deferRejected,\n         deferTimedOutWithChild, streamState, streamSettledCleanEnd,\n         streamSettledSourceErr, streamBatchFailed,\n         streamResolversAfterCancel, otherState, cursorOpen, wireDone,\n         wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,\n         wireDeferChildFolded, wireStreamChildFolded\n       >>',
    replace: '  /\\ IF aborted \\/ fieldErrorLimit THEN\n       /\\ streamResolversAfterCancel\' = (streamResolversAfterCancel \\/ aborted)\n       /\\ UNCHANGED <<\n         initialState, streamOpened, fieldErrorLimit, stageCancelled,\n         pendingIds, returnedEarly, wirePatchAfterLimit,\n         wireChildAfterLimit, demand, started, aborted, deadline,\n         flushState, fatal, deferState, deferRejected,\n         deferTimedOutWithChild, streamState, streamSettledCleanEnd,\n         streamSettledSourceErr, streamBatchFailed,\n         otherState, cursorOpen, wireDone,\n         wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,\n         wireDeferChildFolded, wireStreamChildFolded\n          >>',
  },
  {
    name: 'drop a settled stream when the defer beside it fails',
    property: 'PreservesSettledStream',
    find: '(publishStream /\\ streamState = "bufEmptyEnd")',
    replace: '(publishStream /\\ deferState # "fail" /\\ streamState = "bufEmptyEnd")',
  },
  {
    name: 'drop a fatal rejection raised during between-pulls lookahead',
    property: 'NoDroppedLookaheadFatal',
    find: '       /\\ aborted\' = TRUE\n       /\\ stageCancelled\' = TRUE\n       /\\ flushState\' = "idle"\n       /\\ cursorOpen\' = FALSE\n       /\\ demand\' = FALSE\n       /\\ fatal\' = IF demand THEN "delivered" ELSE "stored"\n       /\\ wireDone\' = demand',
    replace:
      '       /\\ aborted\' = IF demand THEN TRUE ELSE aborted\n       /\\ stageCancelled\' = IF demand THEN TRUE ELSE stageCancelled\n       /\\ flushState\' = IF demand THEN "idle" ELSE flushState\n       /\\ cursorOpen\' = IF demand THEN FALSE ELSE cursorOpen\n       /\\ demand\' = FALSE\n       /\\ fatal\' = IF demand THEN "delivered" ELSE fatal\n       /\\ wireDone\' = demand',
  },
  {
    name: 'overwrite an already-completed zero-item stream with a timeout error',
    property: 'PreservesSettledStream',
    find: '         streamClean == drainStream /\\ streamState = "bufEmptyEnd"\n         streamSrcErr == drainStream /\\ streamState = "bufSourceErr"\n         streamFold == drainStream /\\ streamState = "bufItemWithChild"\n         streamTime == drainStream /\\ streamState \\in {"queued", "reading", "bufItemWithChild"}',
    replace:
      '         streamClean == FALSE\n         streamSrcErr == drainStream /\\ streamState = "bufSourceErr"\n         streamFold == drainStream /\\ streamState = "bufItemWithChild"\n         streamTime == drainStream /\\ streamState \\in {"queued", "reading", "bufEmptyEnd", "bufItemWithChild"}',
  },
  {
    name: 'drop unannounced staged children of an already-settled defer on timeout',
    property: 'FoldsSettledChildrenOnTimeout',
    find: '        /\\ wireDeferChildFolded\' = (wireDeferChildFolded \\/ deferHasChild)',
    replace: '        /\\ wireDeferChildFolded\' = wireDeferChildFolded',
  },
  {
    name: 'fold staged children of a failed stream batch on timeout',
    property: 'NoFoldAfterStreamFailure',
    find: '         streamFold == drainStream /\\ streamState = "bufItemWithChild"',
    replace:
      '         streamFold == drainStream /\\ streamState \\in {"bufItemWithChild", "bufFailedBatchWithChild"}',
  },
  {
    name: 'keep the flush window armed after the deadline expires',
    property: 'FlushWindowBounded',
    find: '  /\\ deadline\' = TRUE\n  /\\ flushState\' = "idle"',
    replace: '  /\\ deadline\' = TRUE\n  /\\ flushState\' = flushState',
  },
  {
    name: 'open an incremental stream when maxFieldErrors trips during the initial stage',
    property: 'PreInitialFieldErrorLimit',
    find: '  /\\ initialState\' = "limitAborted"\n  /\\ fieldErrorLimit\' = TRUE\n  /\\ streamOpened\' = FALSE',
    replace:
      '  /\\ initialState\' = "limitAborted"\n  /\\ fieldErrorLimit\' = TRUE\n  /\\ streamOpened\' = TRUE',
  },
  {
    name: 'leave flush timers armed when maxFieldErrors trips after initial emission',
    property: 'PostInitialFieldErrorLimitCleanup',
    find: '  /\\ fieldErrorLimit\' = TRUE\n  /\\ stageCancelled\' = TRUE\n  /\\ flushState\' = "idle"\n  /\\ cursorOpen\' = FALSE',
    replace:
      '  /\\ fieldErrorLimit\' = TRUE\n  /\\ stageCancelled\' = TRUE\n  /\\ flushState\' = flushState\n  /\\ cursorOpen\' = FALSE',
  },
  {
    name: 'leave in-flight stages uncancelled when maxFieldErrors trips after initial emission',
    property: 'PostInitialFieldErrorLimitCleanup',
    find: '  /\\ fieldErrorLimit\' = TRUE\n  /\\ stageCancelled\' = TRUE\n  /\\ flushState\' = "idle"\n  /\\ cursorOpen\' = FALSE',
    replace:
      '  /\\ fieldErrorLimit\' = TRUE\n  /\\ stageCancelled\' = stageCancelled\n  /\\ flushState\' = "idle"\n  /\\ cursorOpen\' = FALSE',
  },
  {
    name: 'leave stream cursors open when maxFieldErrors trips after initial emission',
    property: 'PostInitialFieldErrorLimitCleanup',
    find: '  /\\ fieldErrorLimit\' = TRUE\n  /\\ stageCancelled\' = TRUE\n  /\\ flushState\' = "idle"\n  /\\ cursorOpen\' = FALSE',
    replace:
      '  /\\ fieldErrorLimit\' = TRUE\n  /\\ stageCancelled\' = TRUE\n  /\\ flushState\' = "idle"\n  /\\ cursorOpen\' = cursorOpen',
  },
  {
    name: 'emit buffered patches and child announcements after maxFieldErrors trips',
    property: 'PostInitialFieldErrorLimitCleanup',
    find: '  /\\ ~aborted /\\ ~fieldErrorLimit /\\ demand /\\ ~deadline /\\ flushState # "armed" /\\ HasReady',
    replace: '  /\\ ~aborted /\\ demand /\\ ~deadline /\\ flushState # "armed" /\\ HasReady',
  },
  {
    name: 'omit an announced pending ID when completing after maxFieldErrors',
    property: 'PostInitialFieldErrorLimitCompletesAll',
    find: '  /\\ otherState\' = IF "other" \\in pendingIds THEN "limitCompleted" ELSE otherState\n  /\\ pendingIds\' = {}',
    replace:
      '  /\\ otherState\' = otherState\n  /\\ pendingIds\' = pendingIds \\ {"defer", "stream"}',
  },
  {
    name: 'leave the stream cursor open on consumer return',
    property: 'EventuallyTerminates',
    find: '  /\\ flushState\' = "idle"\n  /\\ cursorOpen\' = FALSE\n  /\\ fatal\' = IF fatal = "stored" THEN "cleared" ELSE fatal',
    replace:
      '  /\\ flushState\' = "idle"\n  /\\ cursorOpen\' = cursorOpen\n  /\\ fatal\' = IF fatal = "stored" THEN "cleared" ELSE fatal',
  },
].map(mutant => ({
  ...mutant,
  file: 'IncrementalLifecycle.tla',
  module: 'IncrementalLifecycle.tla',
}));
