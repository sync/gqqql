# LLP 0008: Validation

**Type:** Guide\
**Status:** Active\
**Systems:** Validation\
**Related:** LLP 0003, LLP 0004, LLP 0007, LLP 0012


## Scope

`@gqqql/validation` implements executable-document validation. Schema
validation stays with LLP 0007. The native validator reports error records
with schema coordinates where applicable. Admit structural schemas at the
public entry (LLP 0007). The executor passes its admitted graph directly to
the internal validator.

## Design notes

Keep a completed pass permanent for its immutable input and matching
environment. Identify a rule by function, never by the list containing it.
Retain proof only on an admitted parent (LLP 0016). An empty diagnostic list
alone proves nothing. Only the internal standard success result discharges
the executor’s standard check (LLP 0009). Test fresh arrays, subsets,
failures, interruptions and budget cutoffs separately.
Keep the standard success array and the runner's validation cache hit
distinct from each other and from the shared empty AST list. Freeze these
shared results in development before exposing them.

For default validation without options, a single parser-owned query with
no variables or directives can establish a standard pass by walking
distinct response keys on concrete objects. Require direct fields, no
declared or supplied arguments, and the matching object or leaf shape at
every position. These conditions exclude references, value checks and
merge conflicts. On any uncertainty, run the ordinary rule schedule from
the beginning so error order and limits are unchanged. Keep configured
rules, traversal observers and admission policies on that schedule.

Keep builtin dispatch descriptors weakly keyed by rule factory. Descriptors
contain static kinds and preparation functions, never validation contexts or documents.

The [rule context](../packages/validation/src/context.ts) maintains the
current schema position and indexes definitions and fragment references.
For static admission, each operation or fragment gets a fresh schema pointer
with its own stack and selected field. Share its methods across definitions.
Push the current scope even on a failed lookup so leaving an unknown field
or condition restores the exact parent scope.
Each built-in rule declares its hook and AST kinds beside its check. Default
validation routes directly to the prepared checks in specification-rule order.
Skip the standard field hooks only when every field hook in the full
schedule checks argument requirements or argument and directive uniqueness,
the schema field declares no arguments and the selection has at most one
argument and at most one directive. Continue checking field shape, admission,
merging and the child nodes themselves. Always run configured visitors.
Resolve configured factories in caller order on each call, including
groups, subsets and repeated checks. Preserve their diagnostic order and
keep configured completion distinct from standard validation.
When every active rule is built in, traverse without paths and derive
owner coordinates on demand. Built-in checks may use frames only during
their hooks. Retain schema members for deferred diagnostics and input
positions. If any external visitor participates, expose
full paths, stable frames and resolved owner coordinates. Compose visitors
in order with independent traversal control. Check argument names at the
resolved input position. A spread parameter with an invalid declared type
still defines its argument name. Index declared parameters by fragment
identity for spread inputs and local uses. Resolve the first declaration
and retain required parameters in authored order. Each call has fresh
context and rule state.

Keep the runner's additional rules separate from public replacement lists.
Prepare missing checks in one walk. Handle unknown fields and types
in external visitors. A visitor's Skip or Break must not suppress sibling
checks. Apply one error cap across the walk. Publish completed obligations
only after traversal returns normally (LLP 0016). An implicit return continues
the walk just like Next. Withhold a rule's pass on Break in either hook or
Skip in enter. Skip in leave has no effect on traversal.

Count operations and anonymous definitions while indexing fragments.
Preserve the first supplied value and report each subsequent duplicate
in authored order. Bound repeated scans of arguments and input fields
to short lists. Keep omission distinct from explicit null and count
authored entries for OneOf.

### Empty reference inputs at document exit

Reference checks reuse shared empty inputs when there are no references
to collect. Per-document operation and fragment relationships are computed
when the selected validation path needs them.
Share an empty fragment index only between built-in traversals of
fragment-free documents. Give external visitors a fresh index per call.
When admission owns fragment summaries, reference checks share their ordered
spread arrays within that validation call. Preserve repeated and unknown targets;
admission counts each spread while reference rules retain their diagnostic order.
Record spreads and variable positions together. Include lexical binding
information for variables when fragment arguments are in use.
In built-in validation under standard grammar, read each operation’s
recorded variable uses directly when there are no named fragments.
Find used fragments by following spreads from all operations in one traversal,
then report unused fragments in definition order. Compute per-operation
closures only when variable checks need them. With no variable uses, report
unused definitions directly and skip reachability. Resolve each operation's
variable definitions and reachable usages once for the selected checks.
Check operation uses before following spreads. Group repeated uses within
each fragment by binding, input type, default presence and OneOf requirement.
Merge groups by each operation’s ordered unique defined spread roots. Keep links
between fragments local to the closure and preserve first-use order for
undefined names. For each compatibility rule, merge only the failing groups by
authored position. Keep duplicate failures and their original coordinates. Stop
at the rule's remaining error cap without scanning compatible repeats.
Cache merged closure groups in a bounded least-recently-used map keyed by root
signature so alternating operations reuse closures while distinct forwarding
fragments stay within bounded memory. Bound pending diagnostics by the error cap
and format them only at their reporting hook.
Leave fragment-name uniqueness, unused-fragment and fragment-cycle rules
out of the standard fragment-free schedule. Keep checks for unknown
spread targets and inline-fragment conditions in that schedule.

### Field merge scope visitation

Build scopes from resolved fields and spreads as the validator visits them.
For fragment-free input, start at the first selection set with a possible
collision or spread. Include all children of participating fields.
For selection sets containing only leaf fields with distinct response
keys, preserve resolved types and encounter order. Defer occurrence records
until a parent signature or spread needs them. Finish admission before grouping
occurrences. Use deterministic traversal order.

Field merging follows Spec §5.3.2. The specification collects fields by
unfolding every fragment spread path, then compares every pair of fields
that share a response name. Unfolding repeats a fragment once per path,
and pairing grows with the square of the occurrences of one name.

This check walks the authored spread DAG. Build each scope's summary once
per lexical binding. Use explicit work lists for spread walks and merged
child sets, independent of the host call stack. Group one response name by a
signature: field name, interned arguments, return-type wrapper shape and
overlap class. One signature unions the child selection sets and groups
that union once. Two signatures in one overlapping class produce one
conflict for that response name and stop it. The message remains
`Fields with response name "…" conflict because …`.

For one response name, occurrences whose parents are different concrete
object types form separate buckets. A non-object parent overlaps every
concrete object. Its signature can witness name and argument comparisons
with each object. Include its children in each bucket's merged selection
set without merging the different objects' children with one another.
Across buckets, compare return-type shape only, including child selections.
Check all known return types for that name before reporting a field-name
or argument mismatch. Check the merged union in first-occurrence order
before checking its roots independently. Include repeated names contributed
by only one root so that an earlier local conflict retains its position. A missing type matches every type at that position.
Keep its child set because a descendant type condition can resolve known
shapes again. The same named type matches. Two different composite named
types match.
Scalars and enums match only when their names match. List and non-null
wrappers stay in order. Identical type references match immediately. For
distinct wrapped references, intern the wrapper sequence and leaf shape
once per reference and charge each wrapper on that first walk.

Classify leaves in a single pass over the buckets. For nested fields,
retain each child root's encounter position and merge each object's roots
with the shared roots in that order. In ordinary documents, two objects
with the same single argument-free child path impose the same constraint
on the shared roots. Compare that path once. Include the resolved parent,
return type, field name, response name and remaining path in its identity.
Follow single spreads and leave branching, missing and cyclic paths out of
this shortcut. The shape check still includes all concrete roots.

Arguments are interned by structure, so equal values share one object and
no serialized key is kept. Named fields that are already in name order are
interned without sorting. For wide unordered field lists, use an explicit
work list to order the names by UTF-16 code unit in linear time over the
name text. Preserve authored order for a malformed argument or object
field list with duplicate names; sorting it can erase a conflict.
A wide object or list has one candidate per hash. Compare at most that
one record within the charged input walk. On a mismatch, use the exact
structural trie for that value kind, as for shorter values. No lookup
scans a chain of candidates. Lists keep item order. An omitted argument differs from an
explicit value. Each occurrence
of argument text is charged, including a repeated copy of the same text.

Each scope keeps the response-name map of its direct fields. Summaries
link this map to the binding and child summaries. Traverse interleaved
fields and spreads in authored order, including for diagnostic operands
and coordinates. When a flat fragment precedes direct fields, rank the
parent's names by their first occurrence, using the fragment's index for
names it supplies. Group contributors by response name in one walk of the
children or merged roots. Compare the parent's own names and those
shared across branches. A single-child chain can skip a probe when none
of the parent's names repeat and its binding cannot vary. Keep contributor
lists local to the grouping: each summary retains only its own direct
names and the field occurrences already read for them.

Check the head of a forwarding chain before its covered suffixes, even
when the definitions appear in reverse. A successful full grouping of a
parent and its only child checks the same names in any single-child
descendant of that binding. Reuse it only when the parent's direct names
cover all of that descendant's direct names and no conflict has occurred.
Keep independent checks for uncovered names and failed groups.

A repeated spread of the same fragment and substitution is one child.
Without fragment arguments, another selection with the same spread list
and no fields of its own reuses that grouping after paying its own
selection charge. Names shared only by the same children are grouped
once, even if an earlier parent declared that name itself. Record a name
for a later child-only check only if two child branches supplied it.
When a later parent adds direct fields to the same spread list, probe
the leaf indexes for those direct and outstanding child names. Process
matches in the fragment's order. The signature
budget does not count reused lookups. A scope with no
spread and no repeated response name needs no independent grouping.
Materialize distinct leaf records only for compared names. Once a leaf in a
fragment matches a parent leaf, a later parent made of those same leaves
under the same substitution pays its selection charge and its own field
charges without building another summary. Unrelated parameterized fragments
do not affect reuse.

Charge each participating field occurrence once per binding: one
comparison unit, costing two native work units. Charge the argument walk
when full comparison first needs it. Reuse both across merged sets and
shape-only checks. A response name with one occurrence is not charged.
Charge one native work unit plus the number of authored selections once
per non-leaf scope when first grouped, including repeated spreads of a
fragment already grouped. Distinct leaf-only sets need no selection charge.
A shared body pays this selection charge once. The default schedule uses
a selection-shape gate where the document can prove there are no
conflicting response keys.

Bound additional traversal with the same native fuse. Charge one unit per
root of each new merged visit and per new scope indexed for path equality.
A repeated spread scan costs one plus its spread count. Track contributor
scans by authored scope across bindings and comparison modes. Reserve one
plus the selection count before each repeated scan, including direct
groups and probes against a flat child. Before ordering `k` direct names
against that child, reserve `k × ceil(log2(k + 1))` for the sort.
For indexed leaves, reserve one plus `k × ceil(log2(k + 1))` for the `k`
candidate names and ordering the matches. Use the full scan when it
costs less or the same. These
charges leave the runner's signature count unchanged. A memo hit skips the
walk. Every descent into merged children on an acyclic path consumes a
distinct authored scope. Abort a fresh visit deeper than the number of
scopes, so independent cycles cannot force enumeration of their joint period.
Fragment arguments use the scoped rules of LLP 0017.

### Fragment argument scopes

The fragment-aware check indexes the authored selection sets once. Check
each authored set independently and follow lexical substitutions in one
response scope or across fields with matching response keys. Intern each
invocation by fragment name and the complete canonical argument set.
Each fragment variable has its own identity within this binding. Equal
values in different fragments stay distinct. Two calls of the same
fragment that agree on one variable but differ on another also have
distinct variable identities. Forwarding a local retains the caller's
identity. Repeating the same substitution reuses the binding across paths.
A fragment without parameters shares its authored binding with its
argument-free spreads. An acyclic call chain cannot be longer than the
number of named fragments. Reuse a known substitution at the bound. If a
known fragment needs a new substitution beyond it, abort validation without
publishing a completion proof. A missing target belongs to the reference rule.

For a standalone parameterized fragment made entirely of calls to one
named fragment, follow the chain while each caller has that form. If the
chain ends in a selection set without spreads, every level targets a
different fragment. Only calls at the same level can disagree. Renaming
the caller's distinct lexical variables preserves that equality. Compare
those calls once per definition and reuse the suffix's first conflict or
success. A deeper disagreement precedes a later sibling. Check the
terminal fields separately. Cycles and branching chains use the general
walk. Operations and merged parents still use the actual substitutions.

Check spread arguments depth first before grouping fields in a response
set. Visit a nested spread before its next sibling. Key merged visits by
mode and the ordered sequence of scope and binding identities.
Keep each target's first argument identity local to that walk. Reuse
argument reads by authored spread position and caller binding. A mismatch
stops that walk before reading later siblings. It does not stop other
authored sets. A completed conflict-free closure proves every reachable
scope consistent alone. Cache a failure only for its own standalone
root and through a single forwarding path that adds no argument constraint.
Repeated edges to one argument-free target still form one forwarding path.
Never inherit a prefix-dependent failure or retain a map of every suffix.

Across child selections of exclusive fields, compare return shapes only.
A spread conflict in a full bucket stops that response name before the
shape walk, including on a memo hit. Otherwise check each root's spreads
independently before using its resolved bindings. The fields inside
a binding use the same signature grouping as ordinary selections.

## Validation API

Use native indexed membership for subscription root fragment conditions.
Within one validation, summarize shared subscription selections once.
Keep only whether they contribute no response key, one particular key or
multiple keys. Propagate key changes and the presence of diagnostics
back to callers until stable, including around cycles. Share the traversal
stack and release parent links after propagation. Fold inline selections
into the enclosing operation or fragment. Keep only local failures and
the first spread of each reporting target. Reserve targets in encounter
order and expand them in stack order.
Stream failures directly to the reporter so the error cap ends replay.
Merge aliases by response key and stop at fields. Check
directives on spreads even when the target was already visited. Preserve
the order and multiplicity of directive and meta-field errors for each
operation, visiting each named fragment at most once per operation.
Keep the field merge budget independent of this rule.

`validate(schema, document, options?)` returns native error records. The
public options accept `maxErrors`, `scalars` and mutually exclusive rule lists.
Use `rules` to replace the schedule or `additionalRules` to append to the
standard checks. Keep `specifiedRules` public for explicit selection.
An empty replacement list or zero limit returns no errors. The count
must be a non-negative safe integer or `Infinity` (the default).
Hosts can also append rules through `additionalRules` on `createRunner` (LLP 0016).
Pass the same resolved limits to bounded parsing and standard validation
for client-authored source (LLP 0018). Check labels and variable types
even when no field admission analysis is needed.

Shorten long document names in generated messages. In built-in structure
and reference visitors, use `documentName` for names and type conditions.
Preserve lookup keys, schema names, coordinates and custom rule messages.
Apply the same name and scalar excerpts in the shim, where GraphQL.js may show the
full name or embedded message. Keep explicitly thrown GraphQL errors
intact in the shim. Count all native messages and coordinates, including
custom rules and scalar rejections, against the text budget independently
of `maxErrors`.
Reserve space for `Validation aborted.` and stop at the first overflow,
even when every preceding error is distinct. Never certify interrupted
checks. The shim applies its own error count policy (LLP 0011).

Use the same document-wide merge work budget for standalone validation,
the runner and the shim (LLP 0011). Charge signature construction, grouped
scopes and fragment substitutions as described under
[field merge scope visitation](#field-merge-scope-visitation).
The runner's comparison ceiling applies to signature charges, independently
of the native work fuse. On work exhaustion return only `Validation aborted.`
and publish no completion proof.

Respect the schema's feature profile in native default traversal.
Adapt rule hooks and result shapes at the shim boundary. Define the
shim's `@defer` and `@stream` checks independently for every schema
and match native incremental validation (LLP 0011).

The runner's admission policy also bounds the list wrappers of each
variable definition (LLP 0018).

Keep the document and request inputs stable through validation, coercion and
execution. Reuse a runner-owned document's successful standard-validation
stamp only at the exact schema and rule boundary in LLP 0016.
Keep reference analysis on the rule context for that walk. Discard it
after validation.

## Unspecified readings

The pinned kit submits 13 unspecified vectors and records the validator's
readings separately from its graded verdicts.

| Vectors | Reading |
|---|---|
| `FieldSelectionMerging-valid-11` | Compare the string literal values, so quoted and block strings with identical values merge. |
| `FieldSelectionMerging-107` through `-110` | Compare literal kinds and values before coercion. An omitted argument differs from an explicit value. List structure and numeric kind are significant. |
| `FragmentSpreadIsPossible-19` through `-23`, and `-36` | Apply the formal possible-object intersection. An interface with no concrete implementations cannot overlap another condition or its own scope. |
| `AllVariableUsagesAreAllowed-valid-30` and `-64` | Require a non-null variable in a OneOf field position, with or without a default. The rule's text says such variables “must be non-nullable”. The formal algorithm would accept a non-null default, but a request can still supply null. GraphQL.js 17.1 agrees with the text. |

## Published example readings

Spec §5.5.2.3.4 Example 169 describes an interface spread and omits
concrete implementations. The formal rule requires at least one common
possible object. The section test checks rejection without that object and
acceptance after adding an object that implements both interfaces. This is
the same reading applied to the unspecified intersection vectors.

Spec §5.8.5 Counter Example 198 uses a field omitted from the chapter's
schema examples. The section test supplies its non-null list argument so the
variable-usage rule can reject the nullable variable at that position.

Field merging groups a response name by signature and does not unfold
spread paths into a selection tree. One signature unions those children
and groups the union once. An exclusive pair of concrete objects compares
return shape only, including the grouped children. A parent reuses the
fragment's response-name map and probes the names it declares and the
names shared by two or more fragments. Fragment-name uniqueness is a
separate validation rule.

Check singleton coercion through nested list types. Compare variable and
position wrappers iteratively, including implicit list promotion.
Unknown types are handled by the rules for the enclosing position.
SDL-only custom scalar values have no known coercion implementation.

### Custom scalar literals

Apply Spec §5.6.1 to constant literals when a scalar coercion hook is
configured. Validate the scalar at its input position, including nested
fields, list items, singleton list coercion and variable defaults. A hook
that throws or returns `undefined` produces a request error. A literal
containing variable references remains dependent on runtime inputs.
The graphql-tla SDL-only validation vectors accept arbitrary custom scalar
literals. Hook-backed validation is covered by separate native and shim tests.

Bind each successful constant to its typed position in the enclosing field,
fragment spread or variable default. Match object fields by name and list
items by index. Never index results by literal identity. Share the input
plan with execution only under the same scalar implementation. Keep static
rule completion independent of these bindings (LLP 0018). Independent
validation and execution calls have separate lifetimes.
On rejection, use the input coordinate or the scalar type for an
unattributed default. Derive coordinates on demand and use the ordinary
printer for visible literals. Skip formatting when the host masks a thrown
error, the shim returns the original GraphQL error, or a rejection only
signals that the error budget was exceeded. Preserve supplied locations. Never replay
source to locate an input. The shim may capture bounded typed occurrences
on a successful walk for subsequent live validation (LLP 0011). Replay
them through the same rejection, masking and diagnostic limits.

Bound the quoted literal and the embedded hook message independently.
End each shortened prefix with `... (truncated)`. A
rendering within the bound is complete and unchanged. Render lazily and stop
before splitting a surrogate pair. The printer's internal value prefix
writer stops at the first excess code unit. A block string may need a
scan of the whole value to choose delimiters and indentation. Escape
only the visible prefix with lookahead for a triple quote or surrogate
pair. Never reprint a child for each enclosing list or object. The bound belongs to the
diagnostic, so standalone validation, execution, the runner and the shim
share it (LLP 0011, LLP 0018). Preserve the original cause.

## Verification and completion

The strict kit checks rule verdicts. The
[validation models](../packages/validation/tla/README.md) cover shared
traversal, independent rule control, ordered merge keys, authored spread-list
charges, grouping counts by binding, repeated contributor scans, merged
diagnostic order, the substitution depth cutoff and separate full and
shape-only visits. Source and published-example tests cover error caps, merging, reference checks and
experimental scopes.
