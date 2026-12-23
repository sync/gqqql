---- MODULE IncrementalOverlap ----
EXTENDS Integers, FiniteSets, TLC

\* @ref LLP 0010#overlapping-fragments
\* Contract for fields that several deferred fragments select in
\* packages/execution/src/incremental.ts. F and G are siblings and N is nested in F.
\* Each part holds the fields that exactly its owners select.
VARIABLES part, runs, fragment, announced, deliveries, wasted

Vars == <<part, runs, fragment, announced, deliveries, wasted>>

Fragments == {"F", "G", "N"}
Parts == {"f", "g", "n", "fg", "gn"}
Owners(p) ==
  CASE p = "f" -> {"F"}
    [] p = "g" -> {"G"}
    [] p = "n" -> {"N"}
    [] p = "fg" -> {"F", "G"}
    [] OTHER -> {"G", "N"}
PartsOf(f) == {p \in Parts : f \in Owners(p)}
Children(f) == IF f = "F" THEN {"N"} ELSE {}

\* Overlaps vary by request, so a part can be absent. An absent part has nothing to deliver.
Present(p) == part[p] # "absent"
Live(f) == fragment[f] \in {"hidden", "pending"}
Undelivered(f) == {p \in PartsOf(f) : Present(p) /\ deliveries[p] = 0}

Init ==
  /\ part \in [Parts -> {"idle", "absent"}]
  /\ \A f \in {"F", "G"} : \E p \in PartsOf(f) : part[p] = "idle"
  /\ runs = [p \in Parts |-> 0]
  /\ fragment = [f \in Fragments |-> IF f = "N" THEN "hidden" ELSE "pending"]
  /\ announced = {"F", "G"}
  /\ deliveries = [p \in Parts |-> 0]
  /\ wasted = FALSE

Start(p) ==
  /\ part[p] = "idle"
  /\ \E f \in Owners(p) : fragment[f] = "pending"
  /\ part' = [part EXCEPT ![p] = "running"]
  /\ runs' = [runs EXCEPT ![p] = @ + 1]
  /\ UNCHANGED <<fragment, announced, deliveries, wasted>>

Settle(p, outcome) ==
  /\ part[p] = "running"
  /\ outcome \in {"ok", "fail"}
  /\ part' = [part EXCEPT ![p] = outcome]
  /\ UNCHANGED <<runs, fragment, announced, deliveries, wasted>>

\* A failed fragment completes at once. Work that a live fragment selects keeps running.
Fail(f) ==
  /\ fragment[f] = "pending"
  /\ \E p \in PartsOf(f) : part[p] \in {"fail", "cancelled"}
  /\ LET next == [g \in Fragments |->
           IF g = f THEN "failed" ELSE IF g \in Children(f) THEN "dropped" ELSE fragment[g]]
         needed(p) == \E g \in Owners(p) : next[g] \in {"hidden", "pending"}
     IN /\ fragment' = next
        /\ part' = [p \in Parts |->
             IF part[p] \in {"idle", "running"} /\ ~needed(p) THEN "cancelled" ELSE part[p]]
  /\ UNCHANGED <<runs, announced, deliveries, wasted>>

\* The first fragment to complete delivers a shared part.
Complete(f) ==
  /\ fragment[f] = "pending"
  /\ \A p \in PartsOf(f) : part[p] \in {"ok", "absent"}
  /\ LET sent == Undelivered(f)
         nextDeliveries == [p \in Parts |-> IF p \in sent THEN deliveries[p] + 1 ELSE deliveries[p]]
         left(g) == {p \in PartsOf(g) : Present(p) /\ nextDeliveries[p] = 0}
         shown == {g \in Children(f) : left(g) # {}}
     IN /\ deliveries' = nextDeliveries
        /\ fragment' = [g \in Fragments |->
             IF g = f THEN "done"
             ELSE IF g \in shown THEN "pending"
             ELSE IF g \in Children(f) THEN "covered"
             ELSE fragment[g]]
        /\ announced' = announced \cup shown
        /\ wasted' = (wasted \/ \E g \in shown : left(g) = {})
  /\ UNCHANGED <<part, runs>>

Next ==
  \/ \E p \in Parts : Start(p)
  \/ \E p \in Parts, o \in {"ok", "fail"} : Settle(p, o)
  \/ \E f \in Fragments : Fail(f)
  \/ \E f \in Fragments : Complete(f)

Spec == Init /\ [][Next]_Vars /\ WF_Vars(Next)

\* @ref LLP 0023#incremental-overlap
SharedFieldsRunOnce == \A p \in Parts : runs[p] <= 1

\* @ref LLP 0023#incremental-overlap
SharedFieldsArriveOnce == \A p \in Parts : deliveries[p] <= 1

\* @ref LLP 0023#incremental-overlap
CompletedFragmentsAreWhole ==
  \A f \in Fragments : fragment[f] \in {"done", "covered"} => Undelivered(f) = {}

\* @ref LLP 0023#incremental-overlap
FailureKeepsSharedWork ==
  \A p \in Parts : part[p] = "cancelled" => \A f \in Owners(p) : fragment[f] \in {"failed", "dropped"}

\* @ref LLP 0023#incremental-overlap
FailedFieldsNeverArrive == \A p \in Parts : part[p] = "fail" => deliveries[p] = 0

\* @ref LLP 0023#incremental-overlap
NestedFragmentsWaitForTheirParent == "N" \in announced => fragment["F"] = "done"

\* @ref LLP 0023#incremental-overlap
CoveredFragmentsStayHidden == ~wasted

\* @ref LLP 0023#incremental-overlap
EveryFragmentSettles == <>(\A f \in Fragments : ~Live(f))
====
