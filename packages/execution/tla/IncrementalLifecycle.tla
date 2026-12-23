---- MODULE IncrementalLifecycle ----
EXTENDS Integers, FiniteSets, TLC

\* LLP 0010 and LLP 0012. Contract for contained failures, cancelled async
\* stream reads, lookahead fatal propagation, deadline folding, flush-window
\* release, and execution limit termination in packages/execution/src/incremental.ts.
\* fieldErrorLimit abstracts maxFieldErrors, maxNestedListExpansion and maxResponseNodes.
\* The trigger is nondeterministic. Position accounting is outside this model.
VARIABLES
  initialState,
  streamOpened,
  fieldErrorLimit,
  stageCancelled,
  pendingIds,
  returnedEarly,
  wirePatchAfterLimit,
  wireChildAfterLimit,
  demand,
  started,
  aborted,
  deadline,
  flushState,
  fatal,
  deferState,
  deferRejected,
  deferTimedOutWithChild,
  streamState,
  streamInFlight,
  streamSettledCleanEnd,
  streamSettledSourceErr,
  streamBatchFailed,
  streamResolversAfterCancel,
  otherState,
  cursorOpen,
  wireDone,
  wireStreamTimedOut,
  wireStreamCleanEnd,
  wireStreamSourceErr,
  wireDeferChildFolded,
  wireStreamChildFolded

Vars == <<
  initialState,
  streamOpened,
  fieldErrorLimit,
  stageCancelled,
  pendingIds,
  returnedEarly,
  wirePatchAfterLimit,
  wireChildAfterLimit,
  demand,
  started,
  aborted,
  deadline,
  flushState,
  fatal,
  deferState,
  deferRejected,
  deferTimedOutWithChild,
  streamState,
  streamInFlight,
  streamSettledCleanEnd,
  streamSettledSourceErr,
  streamBatchFailed,
  streamResolversAfterCancel,
  otherState,
  cursorOpen,
  wireDone,
  wireStreamTimedOut,
  wireStreamCleanEnd,
  wireStreamSourceErr,
  wireDeferChildFolded,
  wireStreamChildFolded
>>

DeferReady == deferState \in {"ok", "fail", "timeout"}
StreamBuffered ==
  streamState \in {"bufEmptyEnd", "bufSourceErr", "bufItemWithChild", "bufFailedBatchWithChild"}
OtherReady == otherState = "ok"
HasReady == DeferReady \/ StreamBuffered \/ OtherReady

DeferSettled == deferState \in {"ok", "fail", "timeout", "published", "limitCompleted"}
StreamSettled ==
  streamState \in {"bufEmptyEnd", "bufSourceErr", "bufItemWithChild", "bufFailedBatchWithChild", "published", "limitCompleted"}
OtherSettled == otherState \in {"ok", "published", "limitCompleted"}
AllActiveSettled == DeferSettled /\ StreamSettled /\ OtherSettled

HasFailure ==
  deferState = "fail" \/
  deferState = "timeout" \/
  streamState \in {"bufSourceErr", "bufFailedBatchWithChild"}

Init ==
  /\ initialState = "running"
  /\ streamOpened = FALSE
  /\ fieldErrorLimit = FALSE
  /\ stageCancelled = FALSE
  /\ pendingIds = {}
  /\ returnedEarly = FALSE
  /\ wirePatchAfterLimit = FALSE
  /\ wireChildAfterLimit = FALSE
  /\ demand = FALSE
  /\ started = FALSE
  /\ aborted = FALSE
  /\ deadline = FALSE
  /\ flushState = "idle"
  /\ fatal = "none"
  /\ deferState = "queued"
  /\ deferRejected = FALSE
  /\ deferTimedOutWithChild = FALSE
  /\ streamState = "queued"
  /\ streamInFlight = FALSE
  /\ streamSettledCleanEnd = FALSE
  /\ streamSettledSourceErr = FALSE
  /\ streamBatchFailed = FALSE
  /\ streamResolversAfterCancel = FALSE
  /\ otherState = "queued"
  /\ cursorOpen = TRUE
  /\ wireDone = FALSE
  /\ wireStreamTimedOut = FALSE
  /\ wireStreamCleanEnd = FALSE
  /\ wireStreamSourceErr = FALSE
  /\ wireDeferChildFolded = FALSE
  /\ wireStreamChildFolded = FALSE

InitialEmit ==
  /\ initialState = "running"
  /\ initialState' = "emitted"
  /\ streamOpened' = TRUE
  /\ pendingIds' = {"defer", "stream", "other"}
  /\ UNCHANGED <<
       fieldErrorLimit, stageCancelled, returnedEarly, wirePatchAfterLimit,
       wireChildAfterLimit, demand, started, aborted, deadline, flushState,
       fatal, deferState, deferRejected, deferTimedOutWithChild,
       streamState, streamInFlight, streamSettledCleanEnd,
       streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, otherState, cursorOpen, wireDone,
       wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
       wireDeferChildFolded, wireStreamChildFolded
     >>

TripFieldErrorLimitPreInitial ==
  /\ initialState = "running"
  /\ initialState' = "limitAborted"
  /\ fieldErrorLimit' = TRUE
  /\ streamOpened' = FALSE
  /\ stageCancelled' = TRUE
  /\ cursorOpen' = FALSE
  /\ aborted' = TRUE
  /\ wireDone' = TRUE
  /\ pendingIds' = {}
  /\ UNCHANGED <<
       returnedEarly, wirePatchAfterLimit, wireChildAfterLimit, demand,
       started, deadline, flushState, fatal, deferState, deferRejected,
       deferTimedOutWithChild, streamState, streamInFlight,
       streamSettledCleanEnd, streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, otherState, wireStreamTimedOut,
       wireStreamCleanEnd, wireStreamSourceErr, wireDeferChildFolded,
       wireStreamChildFolded
     >>

TripFieldErrorLimitPostInitial ==
  /\ initialState = "emitted"
  /\ ~aborted /\ ~fieldErrorLimit /\ ~wireDone /\ started
  /\ fieldErrorLimit' = TRUE
  /\ stageCancelled' = TRUE
  /\ flushState' = "idle"
  /\ cursorOpen' = FALSE
  /\ UNCHANGED <<
       initialState, streamOpened, pendingIds, returnedEarly,
       wirePatchAfterLimit, wireChildAfterLimit, demand, started, aborted,
       deadline, fatal, deferState, deferRejected, deferTimedOutWithChild,
       streamState, streamInFlight, streamSettledCleanEnd,
       streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, otherState, wireDone, wireStreamTimedOut,
       wireStreamCleanEnd, wireStreamSourceErr, wireDeferChildFolded,
       wireStreamChildFolded
     >>

Request ==
  /\ initialState = "emitted"
  /\ \/ /\ ~aborted /\ ~demand /\ ~wireDone
        /\ demand' = TRUE
        /\ started' = TRUE
        /\ UNCHANGED <<
             initialState, streamOpened, fieldErrorLimit, stageCancelled,
             pendingIds, returnedEarly, wirePatchAfterLimit,
             wireChildAfterLimit, aborted, deadline, flushState, fatal,
             deferState, deferRejected, deferTimedOutWithChild, streamState,
             streamInFlight, streamSettledCleanEnd, streamSettledSourceErr,
             streamBatchFailed, streamResolversAfterCancel, otherState,
             cursorOpen, wireDone, wireStreamTimedOut, wireStreamCleanEnd,
             wireStreamSourceErr, wireDeferChildFolded,
             wireStreamChildFolded
           >>
     \/ /\ aborted /\ fatal = "stored"
        /\ fatal' = "delivered"
        /\ wireDone' = TRUE
        /\ UNCHANGED <<
             initialState, streamOpened, fieldErrorLimit, stageCancelled,
             pendingIds, returnedEarly, wirePatchAfterLimit,
             wireChildAfterLimit, demand, started, aborted, deadline,
             flushState, deferState, deferRejected, deferTimedOutWithChild,
             streamState, streamInFlight, streamSettledCleanEnd,
             streamSettledSourceErr, streamBatchFailed,
             streamResolversAfterCancel, otherState, cursorOpen,
             wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
             wireDeferChildFolded, wireStreamChildFolded
           >>

Return ==
  /\ initialState = "emitted"
  /\ ~wireDone
  /\ (~aborted \/ fatal = "stored")
  /\ aborted' = TRUE
  /\ stageCancelled' = TRUE
  /\ returnedEarly' = TRUE
  /\ demand' = FALSE
  /\ flushState' = "idle"
  /\ cursorOpen' = FALSE
  /\ fatal' = IF fatal = "stored" THEN "cleared" ELSE fatal
  /\ wireDone' = TRUE
  /\ UNCHANGED <<
       initialState, streamOpened, fieldErrorLimit, pendingIds,
       wirePatchAfterLimit, wireChildAfterLimit, started, deadline,
       deferState, deferRejected, deferTimedOutWithChild, streamState,
       streamInFlight, streamSettledCleanEnd, streamSettledSourceErr,
       streamBatchFailed, streamResolversAfterCancel, otherState,
       wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
       wireDeferChildFolded, wireStreamChildFolded
     >>

StartDeferA ==
  /\ initialState = "emitted"
  /\ ~aborted /\ ~deadline /\ ~fieldErrorLimit /\ (demand \/ started)
  /\ deferState = "queued"
  /\ deferState' = "running"
  /\ UNCHANGED <<
       initialState, streamOpened, fieldErrorLimit, stageCancelled,
       pendingIds, returnedEarly, wirePatchAfterLimit, wireChildAfterLimit,
       demand, started, aborted, deadline, flushState, fatal, deferRejected,
       deferTimedOutWithChild, streamState, streamInFlight,
       streamSettledCleanEnd, streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, otherState, cursorOpen, wireDone,
       wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
       wireDeferChildFolded, wireStreamChildFolded
     >>

StartOther ==
  /\ initialState = "emitted"
  /\ ~aborted /\ ~deadline /\ ~fieldErrorLimit /\ (demand \/ started)
  /\ otherState = "queued"
  /\ otherState' = "running"
  /\ UNCHANGED <<
       initialState, streamOpened, fieldErrorLimit, stageCancelled,
       pendingIds, returnedEarly, wirePatchAfterLimit, wireChildAfterLimit,
       demand, started, aborted, deadline, flushState, fatal, deferState,
       deferRejected, deferTimedOutWithChild, streamState, streamInFlight,
       streamSettledCleanEnd, streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, cursorOpen, wireDone, wireStreamTimedOut,
       wireStreamCleanEnd, wireStreamSourceErr, wireDeferChildFolded,
       wireStreamChildFolded
     >>

StartStream ==
  /\ initialState = "emitted"
  /\ ~aborted /\ ~deadline /\ ~fieldErrorLimit /\ (demand \/ started)
  /\ streamState = "queued" /\ ~streamInFlight
  /\ streamState' = "reading"
  /\ streamInFlight' = TRUE
  /\ UNCHANGED <<
       initialState, streamOpened, fieldErrorLimit, stageCancelled,
       pendingIds, returnedEarly, wirePatchAfterLimit, wireChildAfterLimit,
       demand, started, aborted, deadline, flushState, fatal, deferState,
       deferRejected, deferTimedOutWithChild, streamSettledCleanEnd,
       streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, otherState, cursorOpen, wireDone,
       wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
       wireDeferChildFolded, wireStreamChildFolded
     >>

SettleDeferA(outcome) ==
  /\ initialState = "emitted"
  /\ ~aborted /\ ~fieldErrorLimit /\ deferState = "running"
  /\ outcome \in (IF deferRejected THEN {"ok", "fail", "timeout"} ELSE {"ok", "fail", "timeout", "reject"})
  /\ IF outcome = "reject" THEN
       /\ deferRejected' = TRUE
       /\ deferState' = "queued"
       /\ aborted' = TRUE
       /\ stageCancelled' = TRUE
       /\ flushState' = "idle"
       /\ cursorOpen' = FALSE
       /\ demand' = FALSE
       /\ fatal' = IF demand THEN "delivered" ELSE "stored"
       /\ wireDone' = demand
       /\ UNCHANGED <<
            initialState, streamOpened, fieldErrorLimit, pendingIds,
            returnedEarly, wirePatchAfterLimit, wireChildAfterLimit,
            started, deadline, deferTimedOutWithChild, streamState,
            streamInFlight, streamSettledCleanEnd, streamSettledSourceErr,
            streamBatchFailed, streamResolversAfterCancel, otherState,
            wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
            wireDeferChildFolded, wireStreamChildFolded
          >>
     ELSE
       LET allSettled == StreamSettled /\ OtherSettled
       IN /\ deferState' = outcome
          /\ flushState' = IF outcome \in {"fail", "timeout"} \/ allSettled THEN "idle" ELSE flushState
          /\ UNCHANGED <<
               initialState, streamOpened, fieldErrorLimit, stageCancelled,
               pendingIds, returnedEarly, wirePatchAfterLimit,
               wireChildAfterLimit, demand, started, aborted, deadline,
               fatal, deferRejected, deferTimedOutWithChild, streamState,
               streamInFlight, streamSettledCleanEnd,
               streamSettledSourceErr, streamBatchFailed,
               streamResolversAfterCancel, otherState, cursorOpen, wireDone,
               wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
               wireDeferChildFolded, wireStreamChildFolded
             >>

SettleOther ==
  /\ initialState = "emitted"
  /\ ~aborted /\ ~fieldErrorLimit /\ otherState = "running"
  /\ otherState' = "ok"
  /\ flushState' = IF DeferSettled /\ StreamSettled THEN "idle" ELSE flushState
  /\ UNCHANGED <<
       initialState, streamOpened, fieldErrorLimit, stageCancelled,
       pendingIds, returnedEarly, wirePatchAfterLimit, wireChildAfterLimit,
       demand, started, aborted, deadline, fatal, deferState, deferRejected,
       deferTimedOutWithChild, streamState, streamInFlight,
       streamSettledCleanEnd, streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, cursorOpen, wireDone, wireStreamTimedOut,
       wireStreamCleanEnd, wireStreamSourceErr, wireDeferChildFolded,
       wireStreamChildFolded
     >>

SettleStream(outcome) ==
  /\ initialState = "emitted"
  /\ streamInFlight
  /\ outcome \in {"bufEmptyEnd", "bufSourceErr", "bufItemWithChild", "bufFailedBatchWithChild"}
  /\ streamInFlight' = FALSE
  /\ IF aborted \/ fieldErrorLimit THEN
       UNCHANGED <<
         initialState, streamOpened, fieldErrorLimit, stageCancelled,
         pendingIds, returnedEarly, wirePatchAfterLimit,
         wireChildAfterLimit, demand, started, aborted, deadline,
         flushState, fatal, deferState, deferRejected,
         deferTimedOutWithChild, streamState, streamSettledCleanEnd,
         streamSettledSourceErr, streamBatchFailed,
         streamResolversAfterCancel, otherState, cursorOpen, wireDone,
         wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
         wireDeferChildFolded, wireStreamChildFolded
       >>
     ELSE
       LET terminal == outcome \in {"bufEmptyEnd", "bufSourceErr", "bufFailedBatchWithChild"}
           failing == outcome \in {"bufSourceErr", "bufFailedBatchWithChild"}
           allSettled == DeferSettled /\ OtherSettled
       IN /\ streamState' = outcome
          /\ cursorOpen' = IF terminal THEN FALSE ELSE cursorOpen
          /\ streamSettledCleanEnd' = (streamSettledCleanEnd \/ outcome = "bufEmptyEnd")
          /\ streamSettledSourceErr' = (streamSettledSourceErr \/ outcome = "bufSourceErr")
          /\ flushState' = IF failing \/ allSettled THEN "idle" ELSE flushState
          /\ UNCHANGED <<
               initialState, streamOpened, fieldErrorLimit, stageCancelled,
               pendingIds, returnedEarly, wirePatchAfterLimit,
               wireChildAfterLimit, demand, started, aborted, deadline,
               fatal, deferState, deferRejected, deferTimedOutWithChild,
               streamBatchFailed, streamResolversAfterCancel, otherState,
               wireDone, wireStreamTimedOut, wireStreamCleanEnd,
               wireStreamSourceErr, wireDeferChildFolded,
               wireStreamChildFolded
             >>

ArmFlushWindow ==
  /\ initialState = "emitted"
  /\ ~aborted /\ ~fieldErrorLimit /\ demand /\ ~deadline /\ flushState = "idle"
  /\ HasReady /\ ~AllActiveSettled /\ ~HasFailure
  /\ flushState' = "armed"
  /\ UNCHANGED <<
       initialState, streamOpened, fieldErrorLimit, stageCancelled,
       pendingIds, returnedEarly, wirePatchAfterLimit, wireChildAfterLimit,
       demand, started, aborted, deadline, fatal, deferState, deferRejected,
       deferTimedOutWithChild, streamState, streamInFlight,
       streamSettledCleanEnd, streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, otherState, cursorOpen, wireDone,
       wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
       wireDeferChildFolded, wireStreamChildFolded
     >>

FlushFire ==
  /\ flushState = "armed"
  /\ flushState' = "fired"
  /\ UNCHANGED <<
       initialState, streamOpened, fieldErrorLimit, stageCancelled,
       pendingIds, returnedEarly, wirePatchAfterLimit, wireChildAfterLimit,
       demand, started, aborted, deadline, fatal, deferState, deferRejected,
       deferTimedOutWithChild, streamState, streamInFlight,
       streamSettledCleanEnd, streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, otherState, cursorOpen, wireDone,
       wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
       wireDeferChildFolded, wireStreamChildFolded
     >>

DeadlineExpire ==
  /\ initialState = "emitted"
  /\ ~aborted /\ ~deadline /\ ~fieldErrorLimit /\ ~wireDone /\ started
  /\ deadline' = TRUE
  /\ flushState' = "idle"
  /\ UNCHANGED <<
       initialState, streamOpened, fieldErrorLimit, stageCancelled,
       pendingIds, returnedEarly, wirePatchAfterLimit, wireChildAfterLimit,
       demand, started, aborted, fatal, deferState, deferRejected,
       deferTimedOutWithChild, streamState, streamInFlight,
       streamSettledCleanEnd, streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, otherState, cursorOpen, wireDone,
       wireStreamTimedOut, wireStreamCleanEnd, wireStreamSourceErr,
       wireDeferChildFolded, wireStreamChildFolded
     >>

Publish ==
  /\ initialState = "emitted"
  /\ ~aborted /\ ~fieldErrorLimit /\ demand /\ ~deadline /\ flushState # "armed" /\ HasReady
  /\ LET deferTimed == deferState = "timeout"
         publishStream == StreamBuffered
         nextDefer == IF DeferReady THEN "published" ELSE deferState
         nextStream == IF publishStream THEN "published" ELSE streamState
         nextOther == IF OtherReady THEN "published" ELSE otherState
         nextPending ==
           {id \in pendingIds :
             /\ ~(id = "defer" /\ nextDefer = "published")
             /\ ~(id = "stream" /\ nextStream = "published")
             /\ ~(id = "other" /\ nextOther = "published")}
         done == nextDefer = "published" /\
                 nextStream = "published" /\
                 nextOther = "published"
     IN /\ deferState' = nextDefer
        /\ streamState' = nextStream
        /\ otherState' = nextOther
        /\ pendingIds' = nextPending
        /\ cursorOpen' = IF publishStream \/ done THEN FALSE ELSE cursorOpen
        /\ deferTimedOutWithChild' = (deferTimedOutWithChild \/ deferTimed)
        /\ wireDeferChildFolded' = (wireDeferChildFolded \/ deferTimed)
        /\ wireStreamCleanEnd' = (wireStreamCleanEnd \/ (publishStream /\ streamState = "bufEmptyEnd"))
        /\ wireStreamSourceErr' = (wireStreamSourceErr \/ (publishStream /\ streamState = "bufSourceErr"))
        /\ wirePatchAfterLimit' = (wirePatchAfterLimit \/ fieldErrorLimit)
        /\ wireChildAfterLimit' = (wireChildAfterLimit \/ (fieldErrorLimit /\ (DeferReady \/ publishStream)))
        /\ demand' = FALSE
        /\ flushState' = "idle"
        /\ wireDone' = done
        /\ aborted' = done
        /\ stageCancelled' = (stageCancelled \/ done)
        /\ UNCHANGED <<
             initialState, streamOpened, fieldErrorLimit, returnedEarly,
             started, deadline, fatal, deferRejected, streamInFlight,
             streamSettledCleanEnd, streamSettledSourceErr,
             streamBatchFailed, streamResolversAfterCancel,
             wireStreamTimedOut, wireStreamChildFolded
           >>

CompleteTimedOut ==
  /\ initialState = "emitted"
  /\ ~aborted /\ ~fieldErrorLimit /\ demand /\ deadline /\ ~wireDone
  /\ LET deferHasChild == deferState \in {"ok", "timeout"}
         drainStream == streamState # "published"
         batchInv == drainStream /\ streamState = "bufFailedBatchWithChild"
         streamClean == drainStream /\ streamState = "bufEmptyEnd"
         streamSrcErr == drainStream /\ streamState = "bufSourceErr"
         streamFold == drainStream /\ streamState = "bufItemWithChild"
         streamTime == drainStream /\ streamState \in {"queued", "reading", "bufItemWithChild"}
     IN /\ deferState' = "published"
        /\ streamState' = "published"
        /\ otherState' = "published"
        /\ pendingIds' = {}
        /\ deferTimedOutWithChild' = (deferTimedOutWithChild \/ deferHasChild)
        /\ streamBatchFailed' = (streamBatchFailed \/ batchInv)
        /\ wireDeferChildFolded' = (wireDeferChildFolded \/ deferHasChild)
        /\ wireStreamChildFolded' = (wireStreamChildFolded \/ streamFold)
        /\ wireStreamCleanEnd' = (wireStreamCleanEnd \/ streamClean)
        /\ wireStreamSourceErr' = (wireStreamSourceErr \/ streamSrcErr)
        /\ wireStreamTimedOut' = (wireStreamTimedOut \/ streamTime)
        /\ demand' = FALSE
        /\ flushState' = "idle"
        /\ cursorOpen' = FALSE
        /\ wireDone' = TRUE
        /\ aborted' = TRUE
        /\ stageCancelled' = TRUE
        /\ UNCHANGED <<
             initialState, streamOpened, fieldErrorLimit, returnedEarly,
             wirePatchAfterLimit, wireChildAfterLimit, started, deadline,
             fatal, deferRejected, streamInFlight, streamSettledCleanEnd,
             streamSettledSourceErr, streamResolversAfterCancel
           >>

CompleteFieldErrorLimit ==
  /\ initialState = "emitted"
  /\ fieldErrorLimit /\ ~aborted /\ demand /\ ~wireDone
  /\ deferState' = IF "defer" \in pendingIds THEN "limitCompleted" ELSE deferState
  /\ streamState' = IF "stream" \in pendingIds THEN "limitCompleted" ELSE streamState
  /\ otherState' = IF "other" \in pendingIds THEN "limitCompleted" ELSE otherState
  /\ pendingIds' = {}
  /\ demand' = FALSE
  /\ flushState' = "idle"
  /\ cursorOpen' = FALSE
  /\ wireDone' = TRUE
  /\ aborted' = TRUE
  /\ stageCancelled' = TRUE
  /\ UNCHANGED <<
       initialState, streamOpened, fieldErrorLimit, returnedEarly,
       wirePatchAfterLimit, wireChildAfterLimit, started, deadline, fatal,
       deferRejected, deferTimedOutWithChild, streamInFlight,
       streamSettledCleanEnd, streamSettledSourceErr, streamBatchFailed,
       streamResolversAfterCancel, wireStreamTimedOut, wireStreamCleanEnd,
       wireStreamSourceErr, wireDeferChildFolded, wireStreamChildFolded
     >>

Next ==
  \/ InitialEmit
  \/ TripFieldErrorLimitPreInitial
  \/ TripFieldErrorLimitPostInitial
  \/ Request
  \/ Return
  \/ StartDeferA
  \/ StartOther
  \/ StartStream
  \/ (\E o \in {"ok", "fail", "timeout", "reject"} : SettleDeferA(o))
  \/ SettleOther
  \/ (\E o \in {"bufEmptyEnd", "bufSourceErr", "bufItemWithChild", "bufFailedBatchWithChild"} : SettleStream(o))
  \/ ArmFlushWindow
  \/ FlushFire
  \/ DeadlineExpire
  \/ Publish
  \/ CompleteTimedOut
  \/ CompleteFieldErrorLimit

Spec == Init /\ [][Next]_Vars /\ WF_Vars(Next)

\* @ref LLP 0023#incremental-containment
NoCancelledStreamExecution == ~streamResolversAfterCancel

\* @ref LLP 0023#incremental-containment
NoDroppedLookaheadFatal ==
  deferRejected => (aborted /\ fatal \in {"stored", "delivered", "cleared"})

\* @ref LLP 0023#incremental-containment
PreservesSettledStream ==
  (wireDone /\ streamState = "published") =>
    /\ (streamSettledCleanEnd => (~wireStreamTimedOut /\ wireStreamCleanEnd))
    /\ (streamSettledSourceErr => (~wireStreamTimedOut /\ wireStreamSourceErr))

\* @ref LLP 0023#incremental-containment
FoldsSettledChildrenOnTimeout ==
  (wireDone /\ deferTimedOutWithChild) => wireDeferChildFolded

\* @ref LLP 0023#incremental-containment
NoFoldAfterStreamFailure ==
  streamBatchFailed => ~wireStreamChildFolded

\* @ref LLP 0023#incremental-containment
FlushWindowBounded ==
  flushState = "armed" => (~aborted /\ ~deadline /\ ~AllActiveSettled /\ ~HasFailure)

\* @ref LLP 0023#incremental-termination
PreInitialFieldErrorLimit ==
  initialState = "limitAborted" =>
    (fieldErrorLimit /\ ~streamOpened /\ ~cursorOpen /\ wireDone /\ pendingIds = {})

\* @ref LLP 0023#incremental-termination
PostInitialFieldErrorLimitCleanup ==
  (initialState = "emitted" /\ fieldErrorLimit) =>
    (stageCancelled /\ ~cursorOpen /\ flushState # "armed" /\ ~wirePatchAfterLimit /\ ~wireChildAfterLimit)

\* @ref LLP 0023#incremental-termination
PostInitialFieldErrorLimitCompletesAll ==
  (initialState = "emitted" /\ fieldErrorLimit /\ wireDone /\ ~returnedEarly) =>
    (pendingIds = {})

\* @ref LLP 0023#incremental-termination
EventuallyTerminates ==
  <>(wireDone /\ ~streamInFlight /\ ~cursorOpen /\ flushState # "armed" /\ fatal # "stored")
====
