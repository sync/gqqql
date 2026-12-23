export default [
  {
    name: 'run shared fields again for the second fragment',
    property: 'SharedFieldsRunOnce',
    find: '  /\\ UNCHANGED <<part, runs>>',
    replace:
      "  /\\ runs' = [p \\in Parts |-> IF p \\in PartsOf(f) /\\ deliveries[p] > 0 THEN runs[p] + 1 ELSE runs[p]]\n  /\\ UNCHANGED part",
  },
  {
    name: 'deliver shared fields with every fragment that selects them',
    property: 'SharedFieldsArriveOnce',
    find: '  /\\ LET sent == Undelivered(f)',
    replace: '  /\\ LET sent == {p \\in PartsOf(f) : Present(p)}',
  },
  {
    name: 'complete a fragment without its undelivered shared fields',
    property: 'CompletedFragmentsAreWhole',
    find: '  /\\ LET sent == Undelivered(f)',
    replace: '  /\\ LET sent == {p \\in Undelivered(f) : Cardinality(Owners(p)) = 1}',
  },
  {
    name: 'cancel shared work when the first fragment fails',
    property: 'FailureKeepsSharedWork',
    find: '/\\ ~needed(p) THEN',
    replace: '/\\ (f \\in Owners(p) \\/ ~needed(p)) THEN',
  },
  {
    name: 'deliver the fields of a failed part',
    property: 'FailedFieldsNeverArrive',
    find: '  /\\ \\A p \\in PartsOf(f) : part[p] \\in {"ok", "absent"}',
    replace: '  /\\ \\A p \\in PartsOf(f) : part[p] \\in {"ok", "fail", "absent"}',
  },
  {
    name: 'announce a nested fragment before its parent completes',
    property: 'NestedFragmentsWaitForTheirParent',
    find: "  /\\ part' = [part EXCEPT ![p] = outcome]\n  /\\ UNCHANGED <<runs, fragment, announced, deliveries, wasted>>",
    replace:
      "  /\\ part' = [part EXCEPT ![p] = outcome]\n  /\\ announced' = announced \\cup UNION {Children(f) : f \\in Owners(p)}\n  /\\ UNCHANGED <<runs, fragment, deliveries, wasted>>",
  },
  {
    name: 'announce a nested fragment with nothing left to deliver',
    property: 'CoveredFragmentsStayHidden',
    find: 'shown == {g \\in Children(f) : left(g) # {}}',
    replace: 'shown == Children(f)',
  },
  {
    name: 'leave the children of a failed fragment waiting',
    property: 'EveryFragmentSettles',
    find: 'IF g \\in Children(f) THEN "dropped" ELSE fragment[g]]',
    replace: 'fragment[g]]',
  },
].map(mutant => ({
  ...mutant,
  file: 'IncrementalOverlap.tla',
  module: 'IncrementalOverlap.tla',
}));
