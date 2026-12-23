---- MODULE IncrementalPublish ----
EXTENDS Integers, FiniteSets, TLC

\* LLP 0010, LLP 0012 and LLP 0023. Contract for nested @defer/@stream
\* coalescing, maxPendingIncremental dynamic inlining, containment of a failed
\* unit within its own pending ID, and delivery deadline expiry
\* in packages/execution/src/incremental.ts and packages/execution/src/engine.ts.
VARIABLES
  phase,
  cap,
  streamBounded,
  streamOpened,
  reserved,
  pending,
  announced,
  parentState,
  siblingState,
  childState,
  streamState,
  cursorOpen,
  deadline,
  succeeded,
  delivered,
  hadStagedOnTimeout,
  wireChildrenFolded,
  wireAnnouncedOnTimeout,
  wireTimedOut

Vars == <<
  phase,
  cap,
  streamBounded,
  streamOpened,
  reserved,
  pending,
  announced,
  parentState,
  siblingState,
  childState,
  streamState,
  cursorOpen,
  deadline,
  succeeded,
  delivered,
  hadStagedOnTimeout,
  wireChildrenFolded,
  wireAnnouncedOnTimeout,
  wireTimedOut
>>

StagedCount ==
  (IF childState = "staged" THEN 1 ELSE 0) +
  (IF streamState = "staged" THEN 1 ELSE 0)

HasStaged == childState = "staged" \/ streamState = "staged"

ParentReady == parentState \in {"settledOk", "settledFail", "settledTimeout"}
SiblingReady == siblingState \in {"settledOk", "settledFail"}
ChildReady == childState \in {"settledOk", "settledFail"}
StreamReady == streamState = "buffered"

Init ==
  /\ phase = "init"
  /\ cap \in {1, 2, 4}
  /\ streamBounded \in BOOLEAN
  /\ streamOpened = FALSE
  /\ reserved = 0
  /\ pending = {}
  /\ announced = {}
  /\ parentState = "init"
  /\ siblingState = "init"
  /\ childState = "none"
  /\ streamState = "none"
  /\ cursorOpen = FALSE
  /\ deadline = FALSE
  /\ succeeded = {}
  /\ delivered = {}
  /\ hadStagedOnTimeout = FALSE
  /\ wireChildrenFolded = FALSE
  /\ wireAnnouncedOnTimeout = FALSE
  /\ wireTimedOut = FALSE

\* Initial stage reserves pending slots in selection order (parent, then sibling).
\* When cap = 1, sibling overflows and dynamically inlines into the initial stage:
\* if its non-null field fails, box nulls and parent is discarded before opening a stream.
FinishInitial(inlineSiblingFail) ==
  /\ phase = "init"
  /\ inlineSiblingFail \in BOOLEAN
  /\ (cap > 1 => ~inlineSiblingFail)
  /\ IF cap = 1 THEN
       IF inlineSiblingFail THEN
         /\ phase' = "done"
         /\ streamOpened' = FALSE
         /\ reserved' = 0
         /\ pending' = {}
         /\ announced' = {}
         /\ parentState' = "discarded"
         /\ siblingState' = "inlined"
       ELSE
         /\ phase' = "running"
         /\ streamOpened' = TRUE
         /\ reserved' = 1
         /\ pending' = {"parent"}
         /\ announced' = {"parent"}
         /\ parentState' = "pending"
         /\ siblingState' = "inlined"
     ELSE
       /\ phase' = "running"
       /\ streamOpened' = TRUE
       /\ reserved' = 2
       /\ pending' = {"parent", "sibling"}
       /\ announced' = {"parent", "sibling"}
       /\ parentState' = "pending"
       /\ siblingState' = "pending"
  /\ UNCHANGED <<
       cap, streamBounded, childState, streamState, cursorOpen, deadline,
       succeeded, delivered, hadStagedOnTimeout, wireChildrenFolded,
       wireAnnouncedOnTimeout, wireTimedOut
     >>

\* Parent @defer executes while still holding its own pending reservation.
\* Nested @stream (sub.items) reserves first and nested @defer (sub.childObj) reserves second;
\* overflow defers inline, overflow bounded streams inline, and overflow unbounded streams
\* report OPERATION_LIMIT_EXCEEDED and close their cursor.
SettleParent(outcome) ==
  /\ phase = "running"
  /\ ~deadline
  /\ parentState = "pending"
  /\ outcome \in {"ok", "fail", "timeout"}
  /\ IF outcome = "fail" THEN
       /\ parentState' = "settledFail"
       /\ UNCHANGED <<
            phase, cap, streamBounded, streamOpened, reserved, pending, announced,
            siblingState, childState, streamState, cursorOpen, deadline,
            succeeded, delivered, hadStagedOnTimeout, wireChildrenFolded,
            wireAnnouncedOnTimeout, wireTimedOut
          >>
     ELSE
       LET streamReserved == reserved < cap
           resAfterStream == IF streamReserved THEN reserved + 1 ELSE reserved
           childReserved == resAfterStream < cap
           resAfterChild == IF childReserved THEN resAfterStream + 1 ELSE resAfterStream
           nextStream ==
             IF streamReserved THEN "staged"
             ELSE IF streamBounded THEN "inlined"
             ELSE "limitErr"
           nextChild == IF childReserved THEN "staged" ELSE "inlined"
       IN /\ parentState' = IF outcome = "ok" THEN "settledOk" ELSE "settledTimeout"
          /\ streamState' = nextStream
          /\ childState' = nextChild
          /\ reserved' = resAfterChild
          /\ cursorOpen' = streamReserved
          /\ deadline' = IF outcome = "timeout" THEN TRUE ELSE deadline
          /\ succeeded' = succeeded \cup {"parent"}
          /\ announced' = announced
          /\ UNCHANGED <<
               phase, cap, streamBounded, streamOpened, pending, siblingState,
               delivered, hadStagedOnTimeout, wireChildrenFolded,
               wireAnnouncedOnTimeout, wireTimedOut
             >>

SettleSibling(outcome) ==
  /\ phase = "running"
  /\ ~deadline
  /\ siblingState = "pending"
  /\ outcome \in {"ok", "fail"}
  /\ siblingState' = IF outcome = "ok" THEN "settledOk" ELSE "settledFail"
  /\ succeeded' = IF outcome = "ok" THEN succeeded \cup {"sibling"} ELSE succeeded
  /\ UNCHANGED <<
       phase, cap, streamBounded, streamOpened, reserved, pending, announced,
       parentState, childState, streamState, cursorOpen, deadline, delivered,
       hadStagedOnTimeout, wireChildrenFolded, wireAnnouncedOnTimeout, wireTimedOut
     >>

\* A unit that fails completes its own ID with errors and releases its own
\* reservation. Units beside it keep running, buffered items included.
PublishRoots(units) ==
  LET parentOk == "parent" \in units /\ parentState = "settledOk"
      siblingOk == "sibling" \in units /\ siblingState = "settledOk"
      newAnnounced ==
        IF parentOk THEN
          (IF childState = "staged" THEN {"child"} ELSE {}) \cup
          (IF streamState = "staged" THEN {"stream"} ELSE {})
        ELSE {}
      nextPending == (pending \ units) \cup newAnnounced
  IN /\ parentState' =
          IF "parent" \in units THEN IF parentOk THEN "published" ELSE "failed" ELSE parentState
     /\ siblingState' =
          IF "sibling" \in units THEN IF siblingOk THEN "published" ELSE "failed" ELSE siblingState
     /\ childState' = IF "child" \in newAnnounced THEN "pending" ELSE childState
     /\ streamState' = IF "stream" \in newAnnounced THEN "pending" ELSE streamState
     /\ pending' = nextPending
     /\ announced' = announced \cup newAnnounced
     /\ reserved' = reserved - Cardinality(units)
     /\ delivered' =
          delivered \cup (IF parentOk THEN {"parent"} ELSE {}) \cup
          (IF siblingOk THEN {"sibling"} ELSE {})
     /\ phase' = IF nextPending = {} THEN "done" ELSE "running"
     /\ UNCHANGED <<
          cap, streamBounded, streamOpened, cursorOpen, deadline, succeeded,
          hadStagedOnTimeout, wireChildrenFolded, wireAnnouncedOnTimeout, wireTimedOut
        >>

\* Sibling publishes on its own. Success releases its reservation, which frees
\* capacity for parent's stream when cap = 2.
PublishSingleSibling ==
  /\ phase = "running"
  /\ ~deadline
  /\ SiblingReady
  /\ ~ParentReady
  /\ PublishRoots({"sibling"})

\* Parent publishes on its own (when sibling is inlined, already published, or still pending).
PublishSingleParent ==
  /\ phase = "running"
  /\ ~deadline
  /\ parentState \in {"settledOk", "settledFail"}
  /\ ~SiblingReady
  /\ PublishRoots({"parent"})

\* Parent and sibling settle together and publish in one coalesced batch.
PublishCoalesced ==
  /\ phase = "running"
  /\ ~deadline
  /\ parentState \in {"settledOk", "settledFail"}
  /\ SiblingReady
  /\ PublishRoots({"parent", "sibling"})

SettleChild(outcome) ==
  /\ phase = "running"
  /\ ~deadline
  /\ childState = "pending"
  /\ outcome \in {"ok", "fail"}
  /\ childState' = IF outcome = "ok" THEN "settledOk" ELSE "settledFail"
  /\ succeeded' = IF outcome = "ok" THEN succeeded \cup {"child"} ELSE succeeded
  /\ UNCHANGED <<
       phase, cap, streamBounded, streamOpened, reserved, pending, announced,
       parentState, siblingState, streamState, cursorOpen, deadline, delivered,
       hadStagedOnTimeout, wireChildrenFolded, wireAnnouncedOnTimeout, wireTimedOut
     >>

\* The nested stream reads beside unsettled and failed defers.
BufferStream ==
  /\ phase = "running"
  /\ ~deadline
  /\ streamState = "pending"
  /\ streamState' = "buffered"
  /\ succeeded' = succeeded \cup {"stream"}
  /\ UNCHANGED <<
       phase, cap, streamBounded, streamOpened, reserved, pending, announced,
       parentState, siblingState, childState, cursorOpen, deadline, delivered,
       hadStagedOnTimeout, wireChildrenFolded, wireAnnouncedOnTimeout, wireTimedOut
     >>

\* Publishes ready announced children. A failed child leaves the stream beside it running.
PublishChildren ==
  /\ phase = "running"
  /\ ~deadline
  /\ (ChildReady \/ StreamReady)
  /\ LET childOk == childState = "settledOk"
         removed ==
           (IF ChildReady THEN {"child"} ELSE {}) \cup
           (IF StreamReady THEN {"stream"} ELSE {})
         nextPending == pending \ removed
     IN /\ childState' =
             IF ChildReady THEN IF childOk THEN "published" ELSE "failed" ELSE childState
        /\ streamState' = IF StreamReady THEN "published" ELSE streamState
        /\ cursorOpen' = IF StreamReady THEN FALSE ELSE cursorOpen
        /\ pending' = nextPending
        /\ reserved' = reserved - Cardinality(removed)
        /\ delivered' =
             delivered \cup (IF childOk THEN {"child"} ELSE {}) \cup
             (IF StreamReady THEN {"stream"} ELSE {})
        /\ phase' = IF nextPending = {} THEN "done" ELSE "running"
        /\ UNCHANGED <<
             cap, streamBounded, streamOpened, announced, parentState,
             siblingState, deadline, succeeded, hadStagedOnTimeout,
             wireChildrenFolded, wireAnnouncedOnTimeout, wireTimedOut
           >>

DeadlineExpire ==
  /\ phase = "running"
  /\ ~deadline
  /\ deadline' = TRUE
  /\ UNCHANGED <<
       phase, cap, streamBounded, streamOpened, reserved, pending, announced,
       parentState, siblingState, childState, streamState, cursorOpen,
       succeeded, delivered, hadStagedOnTimeout, wireChildrenFolded,
       wireAnnouncedOnTimeout, wireTimedOut
     >>

\* Deadline completion keeps settled results and completes every other ID with its own
\* timeout. Staged children of a settled parent are folded into its patch, never announced.
Expired(state) ==
  CASE state = "settledFail" -> "failed"
    [] state \in {"pending", "settledOk", "settledTimeout", "buffered"} -> "published"
    [] state = "staged" -> "folded"
    [] OTHER -> state

CompleteTimedOut ==
  /\ phase = "running"
  /\ deadline
  /\ parentState' = Expired(parentState)
  /\ siblingState' = Expired(siblingState)
  /\ childState' = Expired(childState)
  /\ streamState' = Expired(streamState)
  /\ delivered' = delivered \cup (succeeded \cap pending)
  /\ hadStagedOnTimeout' = HasStaged
  /\ wireChildrenFolded' = HasStaged
  /\ wireAnnouncedOnTimeout' = wireAnnouncedOnTimeout
  /\ pending' = {}
  /\ reserved' = 0
  /\ cursorOpen' = FALSE
  /\ wireTimedOut' = TRUE
  /\ phase' = "done"
  /\ UNCHANGED <<
       cap, streamBounded, streamOpened, announced, deadline, succeeded
     >>

Next ==
  \/ (\E fail \in BOOLEAN : FinishInitial(fail))
  \/ (\E o \in {"ok", "fail", "timeout"} : SettleParent(o))
  \/ (\E o \in {"ok", "fail"} : SettleSibling(o))
  \/ PublishSingleSibling
  \/ PublishSingleParent
  \/ PublishCoalesced
  \/ (\E o \in {"ok", "fail"} : SettleChild(o))
  \/ BufferStream
  \/ PublishChildren
  \/ DeadlineExpire
  \/ CompleteTimedOut

Spec == Init /\ [][Next]_Vars /\ WF_Vars(Next)

\* @ref LLP 0023#incremental-publish
PendingWithinCap ==
  reserved <= cap /\ Cardinality(pending) <= cap

\* @ref LLP 0023#incremental-publish
ReservationBalanced ==
  /\ (phase # "done" => reserved = Cardinality(pending) + StagedCount)
  /\ (phase = "done" => reserved = 0)

\* @ref LLP 0023#incremental-publish
OverflowInlinesOrRejects ==
  /\ (siblingState = "inlined" => "sibling" \notin announced)
  /\ (childState = "inlined" => "child" \notin announced)
  /\ (streamState \in {"inlined", "limitErr"} => "stream" \notin announced)
  /\ (streamState = "inlined" => streamBounded)
  /\ (streamState = "limitErr" => ~streamBounded)

\* @ref LLP 0023#incremental-publish
StagedHiddenUntilParentPublishes ==
  parentState \in {"init", "pending", "settledOk", "settledTimeout"} =>
    ("child" \notin announced /\ "stream" \notin announced)

\* @ref LLP 0023#incremental-publish
NoChildAnnouncedAfterParentFailure ==
  parentState \in {"settledFail", "failed", "discarded"} =>
    ("child" \notin announced /\ "stream" \notin announced)

\* @ref LLP 0023#incremental-publish
FailureStaysInItsUnit ==
  phase = "done" => succeeded \subseteq delivered

\* @ref LLP 0023#incremental-publish
DeadlineFoldsStagedChildren ==
  (wireTimedOut /\ hadStagedOnTimeout) => (wireChildrenFolded /\ ~wireAnnouncedOnTimeout)

\* @ref LLP 0023#incremental-publish
CursorClosedAtEnd ==
  /\ (phase = "done" => ~cursorOpen)
  /\ (streamState \in {"none", "inlined", "limitErr", "published", "folded"} => ~cursorOpen)

\* @ref LLP 0023#incremental-publish
EventuallyDone ==
  <>(phase = "done" /\ pending = {})
====
