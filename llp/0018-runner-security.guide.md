# LLP 0018: Runner security defaults

**Type:** Guide\
**Status:** Active\
**Systems:** Parser, Schema, Validation, Execution, Runner, Shim\
**Related:** LLP 0002, LLP 0005, LLP 0006, LLP 0007, LLP 0008, LLP 0009, LLP 0010, LLP 0011, LLP 0013, LLP 0015, LLP 0016, LLP 0017

## Construction and scope

Accept one optional `security` object at `createRunner` and
`createWebSocketRunner`. Resolve both with the same internal policy
constructor. Fetch, Node and `run` use the same normalized policy
when they use the same runner. A decoded caller supplies an envelope,
invocation metadata and an optional abort signal. Policy and validation callbacks are fixed at
construction.

The policy contains `limits` for source and document work, `introspection`
for schema introspection, `deadlines` for live work and `maskErrors` for emitted GraphQL errors. Default omitted
properties individually. Compile readonly policy values and coordinate overrides once and
keep mutable interfaces private. Reject unknown coordinates and configuration
keys. Numeric ceilings accept positive safe integers and `Infinity`.
Execution deadlines (`queryMs`, `mutationMs` and `subscriptionEventMs`) default
to `Infinity` across `createRunner`, HTTP, decoded `run` and
`createWebSocketRunner`, including subscription events. Passing `0` or
`Infinity` disables a deadline: no timer is armed and no deadline
`performance.now()` sampling runs. Passing a positive safe integer enables the
deadline. Within `limits`, zero forbids aliases,
directives, incremental directives, pending incremental deliveries or field
re-entry at the corresponding ceiling, including coordinate overrides for
self-reference. Reject zero on all other numeric settings, and reject
negative, fractional and non-numeric values at construction. An
infinite ceiling disables its policy check. The parser’s stack ceiling still applies. For
a pagination default, infinity means supply no runner default and requires
an independently finite effective size before I/O when a maximum is set.

Apply defaults whenever a native runner accepts client-authored text. Use
the trusted manifest for first-party IDs. A trusted runner admits the matching
registered source under its schema and profile at construction, with
standard validation, configured admission callbacks and plannability checks as in
LLP 0015. Manifest entries control which first-party operations can
introspect. Trusted source skips open-text demand ceilings. Apply the
native merge work and diagnostic text budgets during trusted registration.
Reject an invalid entry at construction with its first validation error.
Transport limits, explicit introspection denial, configured execution deadlines,
`maxFieldErrors`, response field and list limits, input policies and masking still apply. Unknown IDs follow the existing rejection path.
Resolve the introspection mode to `bounded` for open source and `manifest`
for trusted admission. Accept `deny` for either. Reject `manifest` on an
open runner and `bounded` on a trusted-only runner at construction.
Leave standalone parsing and validation free of runner policy by default.
The structural stack guard applies independently (LLP 0006). Use
rule factories for static host additions under LLP 0016. This policy is shared internally across
entry points in [the runner](../packages/runtime/src/runner.ts) and
[WebSocket adapter](../packages/runtime/src/websocket.ts).

`validateSchema: false` skips only the startup full schema validator (LLP 0016).
Typed builder provenance also skips that pass; structural native schemas do not.
It does not disable request-document validation, trusted-source parsing,
validation and planning, policy resolution or any security check. CI must
validate schemas deployed with this option; skipping startup validation gives
no runtime guarantee for invalid schemas.

## Admission pipeline

### Adapter

Resolve and snapshot `http` independently when binding each Fetch or Node
handler. Reject `security.http` at runner construction. Wire policy applies
only at the HTTP boundary. Use one set of operation limits and deadlines
across all bindings. Each endpoint opts into array admission separately.

Check the HTTP request target before parsing parameters. Reject relative Fetch
URLs with a plain bad request response even when the target limit is disabled.
Count bytes in the
path and query, including percent escapes. Count the original target as
received by Node and the serialized target visible to the Fetch Request.
Raw wire enforcement before Fetch URL normalization stays with the host.
Use the [public contract](#public-contract) ceilings: reject an oversized
target with HTTP 414 and declared body with HTTP 413 before reading it.
For bodies with unproved framing, count actual bytes as chunks arrive and return HTTP 413
on the first chunk that crosses the ceiling. Cancel the Fetch reader or
discard unread Node data while preserving the reply. Check the ceiling
before decoding JSON.

For [HTTP batching](0016-runner.guide.md#http-batching), count the whole
upload once. Apply the configured GraphQL limits independently to each
member. Aggregate cost and buffered output can grow with the member count
even at concurrency one. Operation deadlines start after selection and
validation for each dispatched member, excluding queue time. Hosts must
budget aggregate work and response bytes, enforce endpoint and principal
quotas across requests, and propagate a request-wide deadline as cancellation.
Count operations when rate limiting. Cancellation cannot undo writes or
preempt synchronous host code.

Apply the Node runner's body ceiling before admitting the operation for
every method, including GET and HEAD. Count unproved framing as bytes
arrive even if the method will not use the body. Do not decode an ignored
body as GraphQL input. A Fetch Request can expose bodies on other methods
but its constructor rejects bodies on GET and HEAD. A host that receives
raw HTTP before constructing a Fetch Request owns limits on bytes it
discards there.

Require a nonempty `GraphQL-Require-Preflight` request header on GET and
HEAD, including trusted IDs. Validate any configured replacement as a
browser-settable, non-CORS-safelisted HTTP header name. Reject an absent
header with HTTP 400 before GraphQL work. HEAD can execute a query and
suppresses the response body. Existing method and media admission still
apply, including HTTP 405 for mutations via GET or HEAD. Hosts set CORS
and handle preflight OPTIONS. Decoded callers own checks on the wire
request they decoded. WebSocket hosts own origin checks and frame and
connection quotas. The WebSocket runner enforces the same operation policy
on accepted envelopes. See HTTP §4 and §5.4 and LLP 0016.

Use the Node adapter’s parsed Content-Length for the declared-size check.
When the raw HTTP/1 header view confirms one matching Content-Length
and no Transfer-Encoding, Node bounds the body before it reaches the
reader. Use that framing proof to skip counting each chunk. Keep actual
byte counting when the raw header view may be truncated, framing is
ambiguous or the request uses chunked transfer coding. For HTTP/2, a stream
that ends with the initial headers has no body. Otherwise count DATA with
or without a declared length, including on ignored bodies. A declared
empty body gives Fetch a null body. For lengthless HTTP/2 streams, apply
Fetch method normalization when deciding whether to supply a body.
Reuse the accumulated bytes when concatenating a counted body. Fetch Requests
can pair an independent body stream with the header, so count their actual bytes
unless a native `Bun.serve` server argument proves fixed wire framing:
`requestIP` confirms a direct wire request, `Content-Length` is a single decimal
safe integer within `maxBodyBytes` and `Transfer-Encoding` is absent. With that
proof, read POST bodies via `arrayBuffer()`, still verify the received byte
length against `maxBodyBytes`, and skip draining unread bodies within the limit.
Keep counting stream bytes for generic, synthetic, cloned, Unix-socket, chunked,
lengthless or ambiguous-length Fetch Requests. See
[HTTP body framing](references.md#body-framing).
Validate the Host before native dispatch. Resolve an origin-form target
against the validated origin only when a consumer needs the URL. Parse
absolute-form targets at entry to reject credentials.

### Parser

Check exact decoded source length during parsing. A private FIFO hit
already proves the source passed. Keep this UTF-16 code-unit limit separate
from transport byte limits and the retained UTF-8 budget. Check length before probing a
host-supplied cache.
Use the [public contract](#public-contract) source, token, name and nesting ceilings.
Count significant tokens as the shared cursor advances to its next lookahead.
Ignore whitespace, comments, BOM, commas and end of input. A complete string or
block string is one token. Bound syntactic nesting by simultaneously
active grammar constructs. Charge a recognized opening delimiter
before descent, and release its nesting slot when consuming the closer.
Include selection sets, argument and variable lists, value lists and
objects, and nested type references. Apply the smaller of the configured
limit and the structural ceiling (LLP 0006). Report `maxSyntaxNesting` at the first excess opener.
If syntax fails with an unconsumed
opener in lookahead, apply its nesting ceiling before reporting the
syntax error. If that lookahead exceeds both budgets, report the token
ceiling at its position. GraphQL output depth is a separate validation
measure.

Bound every Name token by its UTF-16 length in any grammatical role:
aliases, field, argument, input field, variable, directive, fragment,
operation and type names, enum values and keywords. An alias is the response key
and is serialized once for each completed record, and names are quoted
in validation diagnostics. One unbounded name would therefore multiply a
request into output many times its size without spending another
budget. Compare the scanned length once when the name ends, and report
the ceiling at the name's first code unit. A name
is charged as a token when it becomes the lookahead, so the token
ceiling takes precedence at the same position. The parse itself
discharges this ceiling. Packed admission bounds carry no name measure,
and reuse requires the same policy identity ([reuse proof](#reuse-proof)).

Use a distinct limit rejection from syntax failure. Apply the same token, name
and nesting ceilings in both grammars, including at fragment argument
openers. Keep the successful bounded parse as the source of reusable
proof. See LLP 0006 and LLP 0017.

### Validation

For a runner-owned standard parse without fragment definitions or spread
syntax, use the cursor's token count, peak syntactic nesting and largest
directive group to rule out static limit violations before the walk.
A terminal lookahead may add one to the token upper bound. The parser
ceiling still counts significant tokens only.
A selection uses at least one token, an alias at least three and a
directive at least two. Nesting bounds field depth, bounds repeat count
by one less and bounds list depth when multiplied by the greatest schema
field list width. Compare these depth bounds against the strictest
applicable default or coordinate override. Without spread syntax, the
authored root selection count bounds distinct response keys. Use exact
counters where a bound cannot rule out a violation, including for
fragment-bearing documents, bounds that exceed the
parser's packed representation and documents without owned parser facts.
Always enforce introspection denial, the incremental label ceiling, the
field-merge comparison budget, the validation error cap and the fixed
native merge work and diagnostic text budgets independently of these bounds.

Count directives and selections that require exact checks during the
standard validation walk, using its resolved fields and schema
coordinates. Count
directives across the source document, including definitions and unused
fragments. Apply the document and attachment-site ceilings in the public contract.
Keep an authored count for each definition and record named spread edges as the
walker visits them. Keep standard diagnostics for cycles, missing targets and
independent validation errors within the cap. Skip document-wide merging when the
spread graph contains a cycle or missing target.

Under an incremental profile, bound expanded `@defer` and `@stream` directive
occurrences per operation (and per unselected fragment definition) by
`maxIncrementalDirectives` (default 16; `0` forbids incremental directives on
an open runner sharing an incremental-enabled schema; `Infinity` disables the
check). Count every `@defer` and `@stream` directive on fields, inline
fragments and fragment spreads statically, including conditional or disabled
directives, using the same bottom-up saturated DAG sum on named fragment
spreads as `maxExpandedSelections` so fragment reuse cannot bypass the ceiling.
On runner-owned fragment-free parses without `@defer` or `@stream`, discharge
this check using the parser's incremental-delivery flag before the validation
walk; when incremental directives are present without spreads, the token upper
bound (`tokens >>> 1`) still discharges counts below the ceiling. Leave custom
directives of the same name outside an incremental profile untouched.

Also bound live pending incremental deliveries on open runners with
`maxPendingIncremental` (default 256; `0` inlines all eligible deliveries;
`Infinity` disables the ceiling). When reached during execution, dynamically
inline excess `@defer` branches and bounded-array `@stream` fields into their
enclosing payload, and reject excess unbounded non-array `@stream` cursors
with `OPERATION_LIMIT_EXCEEDED` instead of draining them inline (LLP 0010).

Under an incremental profile, bound every `@defer` and `@stream` label
literal by the label ceiling in the public contract. Delivery repeats a
label in one `pending` entry for each live position its directive reaches,
so label size multiplies with result size while the general directive ceilings
count only authored occurrences. Measure the decoded string value of a
quoted or block string in UTF-16 code units. Cover the source document,
including disabled directives, unselected operations and unused fragments.
Check length before looking up label uniqueness in the standard
incremental rule on every standard validation of client-authored source.
Parser bounds carry no string lengths and cannot discharge it. Carry the
ceiling apart from the admission walk so that an otherwise unlimited policy
still applies it. A variable label stays a validation error (LLP 0010).

For each operation, sum expanded selection occurrences across its
reachable fragment graph. Charge fields, inline fragments and spreads,
with repeated spreads charged at each use, including occurrences guarded
by directives. Use a bottom-up saturated sum on the DAG, with an overflow
sentinel, and stop above the expansion ceiling. Keep counters and traversal
scratch request-local. Never materialize the expanded tree. Finish the graph
checks before field merging. Apply the same ceiling to any unselected
fragment definition that validation processes independently.
See Spec §5.5.2.2 and LLP 0008.

Apply static limits to every operation in a client document. Compute
field depth, list depth, and repeat counts on the existing validation
frame for each nested field. When a document contains named fragments, propagate caller budgets
through the authored graph after the occurrence count. For ordinary and
introspection paths separately, combine the maximum depth, list depth
and repeat count for each coordinate before processing a shared fragment.
Each coordinate check is independent, so it uses its own maximum even
when the maxima come from different operations. Do not replay expansion
when the occurrence ceiling is disabled.
Count every expanded alias before merging, even if its response key
duplicates another or a directive skips it; apply the per-operation ceiling.
Count distinct root response keys after root fragments, before runtime
directives, with separate query and mutation ceilings. Keep the spec rule
for subscriptions. Union bounded sets of distinct fragment root keys
bottom-up without expanding the graph. When the authored root fits the ceiling, start collecting only
on reaching a root inline fragment and seed the preceding field keys.
Use schema output types to measure height along each selection
path. Count fields for depth, list wrappers for list depth and subsequent
occurrences of the same schema field coordinate for self-reference.
The ordinary default allows the initial occurrence and a single re-entry.
The next occurrence along that path fails admission. Count
the first field as depth one. Non-null wrappers, fragment boundaries and
aliases do not increase those counts; defaults are in the public contract.
Validate coordinate overrides on every runner. Only open runners with
static admission checks compile field scopes. Count list wrappers and
resolve the next scope from the same walk of the return type. Resolve
the field and its policy in one field-name lookup in the current parent
type's compiled scope. Use
separate scope entries when parent types share a field definition. Index overrides
by parent and field during construction and reuse their readonly limits in those entries.
Carry inherited list depth and introspection state on the walk frame.
Evaluate applicable branches for abstract types conservatively without
executing a runtime type resolver or reading request variables.
Use the admitted walk result to hold the policy counters. Size nested
validation frames for their path fields when the frames are created.
Allocate error storage when validation first reports an issue.

Bound the list wrappers of every variable definition, including fragment
variables, by the public contract's variable list ceiling. Default it to
the deepest list nesting of any schema input position across field
arguments, input object fields and directive arguments, or to one wrapper
when the schema declares no list input. Derive this default once when constructing an open
runner without an override. Keep this check independent of compiled field
policies. A variable used directly at a schema-defined position must
match its list nesting (Spec §5.8.5). Allow for deeper declarations inside
custom scalar literals when configuring the ceiling. This includes variables
forwarded through fragment parameters, whose types come from the document. List input coercion wraps a non-list entry
once per remaining wrapper (Spec §3.11), which multiplies the retained
size of every supplied entry before the operation deadline is checked.
Check each definition during the outstanding standard pass on client-authored
documents, whatever the parser bounds prove. Non-null wrappers add no
depth. A host ceiling replaces the schema-derived default.

For permitted `__schema` and `__type` subtrees on open endpoints, apply
the public contract's introspection depth, list depth and self-reference
ceilings, including its `__Type.ofType` override. Count depth from the
introspection root field. Keep general document budgets in force. `deny` rejects
`__schema` and `__type` even at manifest admission. Always allow
`__typename` under ordinary validity and resource limits. Use schema
field identity so aliases cannot bypass the rule.

Charge each new field-merge signature before its group is reused. A reused
signature does not spend the comparison budget. Share the comparison budget
across the entire validation of a client document. Keep one error budget
across native policy, standard and configured checks. Stop at the cap. Return the limit diagnostic
for a work-limit rejection, within the same cap. Use `OPERATION_LIMIT_EXCEEDED`
for both fixed native budgets, even when configurable ceilings are disabled.
On merge work exhaustion return only the rejection. On text exhaustion
retain earlier diagnostics and end with the rejection. Run missing callbacks
alongside the standard checks, even on invalid documents. Keep their
control flow independent of admission and preserve trusted registration. See Spec §5.3.2 and LLP 0008.

### Before execution

Select the operation and, when a finite deadline is configured, start its
applicable operation deadline before input preparation. Coerce variables and apply request-dependent input
policy with request-local state. Declare pagination and bulk-ID policies
against schema field coordinates at schema construction. Check declaration
coordinates, option keys, argument types and bounds once. A page declaration names the
integer size argument. Keep explicit declarations separate from inherited effective
policies. Recompute inheritance on extension and on profile import of a
replacement map or type graph. Share a verified effective map when the same
policies still apply (LLP 0007). Keep the base schema unchanged and never
promote inherited policies to explicit overrides.
Preserve GraphQL coercion and its declared defaults.
Apply a service default of 20 to a page size absent or null after coercion.
Clamp a nonnegative effective page size to 100 before invoking the
resolver. An explicit zero size stays zero and a negative size is an input
error. A bulk-ID declaration names its list argument. Reject a list above
50 entries without truncating it. Use per-field overrides. Ensure declared
policies cover every input controlling the backend page size for that
field. Resolvers receive the effective values using existing signatures.
A field with no declaration keeps its usual arguments.

A finite `limits.maxOperationCost` is an inclusive admission budget for
the selected operation. Evaluate the estimate after variable coercion
on every invocation, including trusted documents and warm plans. Give each
batch member its own budget. Charge a subscription once before opening the
source, using the selection for one event. Include deferred and streamed
selections in full, regardless of delivery grouping or initial count.
Evaluate inclusion directives, merge fields by response key and charge
distinct aliases separately. Count introspection like other selections.

By default charge one unit per field and one extra per unknown list
wrapper, including scalar lists, inner wrappers and introspection. Count
the children once. Do not infer sizes from argument names or return
shapes. A list type gives no cardinality. Leave actual expansion to
`maxNestedListExpansion` and `maxResponseNodes`.

For field weight W (default 1), multiplicity M (default 1), unknown list
wrappers U on that field and child total C, charge
`W * max(1, M) + M * (U + C)`. An effective page size after pagination
defaults and clamps or an argument-based size covers the outer list
wrapper. A fixed multiplier covers all wrappers of that field. A zero-sized
list pays only its field weight. Non-list fields such as connections
multiply the whole subtree by at least one, even for a zero page, since
the resolver can still return metadata. A child list such as edges still
pays its own flat wrapper charge. Avoid applying the same page size twice.

Use `costMultiplier` to estimate size without changing resolver arguments.
Accept a positive safe integer for a fixed size across all list layers or
a nonempty array of Int argument names. For alternatives such as first
and last, take the largest non-null value. Read only those validated
integer literals, coerced variable bindings and concrete schema defaults.
Omission, including a missing variable, uses the argument default.
Explicit null bypasses it. If no value remains, charge the field as unsized.
Reject negative sizes as input errors. Reject simultaneous pagination and
cost multipliers on one field. Never coerce unrelated arguments for an
estimate.

Use nonnegative integer additions and multiplications. Stop above the safe
integer ceiling, including on overflow. Keep zero-multiplicity paths out
of the total even when their theoretical products would overflow.
An infinite cost ceiling disables estimation. A finite ceiling allows
partial annotations and gives no upper bound on actual fanout, resolver
calls, I/O, event count or time. Services requiring complete list coverage
must enforce it separately at schema construction or document admission.
Keep document limits, input controls, actual response budgets, deadlines
and cancellation independent. The static checks lack request values and
field prices. Actual output checks may occur after I/O.

For each selection scope and binding, sum the costs of all possible
objects once per abstract return type. Reuse that sum before enumerating
objects again. Index where adjacent possible objects differ for each
selected field or fragment condition. Tie these facts weakly to the schema
and retain only schema types, schema names and positions in its possible
type lists. Combine boundaries for the current selection within the request.
Stop indexing the scope as soon as every object has its own group.
Collect fields together for adjacent objects that agree on field presence,
return-type compatibility, list nesting, effective policy, fragment applicability
and, for argument-dependent policies, concrete argument definitions
(argument names, types and default values). Index field boundaries and
narrowed returns separately for finite and unlimited cost ceilings. With
an unlimited ceiling ignore differences in weights, multipliers and
arguments used only for costing. Share fragment condition boundaries
and the schema's derived-group capacity across both modes.
Group adjacent concrete object return types narrowed from an abstract field within a bounded per-schema
derived-group cache (reusing identical possible-type lists such as
self-narrowing), and evaluate narrowed child scopes through the same grouping
and memoization rules while keeping separate totals whenever an implementation
narrows an abstract return type to a concrete object, overrides a child policy
or distinguishes a fragment condition. Deduplicate walk-local argument checks
by field node, argument signature, policy signature and variable binding so
equivalent concrete definitions across separated groups are checked once.
Finish the first object in traversal order before charging the rest of
its group. Preserve deadline checks and input error order. Check the
deadline when indexing a new field or condition and on each newly opened
concrete scope. Charge the sum at every use with its own list multiplicity.
With an unlimited ceiling and only cost declarations, skip the walk
when the selected operation has no applicable deadline. A mutation or
subscription event deadline alone cannot activate checks on a query.
Apply the event deadline to subscription input as before. With an unlimited ceiling a fixed recipe can omit the walk
when no selected concrete field has a pagination or bulk ID policy.
Without an exact scope count, use the walk to learn the recurring checks.
Record completed input-only walks that encountered no live input policies under
the same bounded inclusion tests as structural costs. Store them separately
because input-only grouping and deadline counts can differ. Never use an
input-only result to authorize a finite ceiling.

With a finite ceiling, fold structural costs into the existing bounded
[operation recipe](0009-execution.guide.md#operation-recipes) only after a
complete successful walk. This uses the same merged fields, concrete
groups and list multiplicities as fresh execution. Record the variable
names tested by inclusion directives, including tests that excluded a
selection. Branch on the same strict Boolean comparison against current
coerced variables. Build only the reached path, with at most four distinct
tests per path. Store an exact estimate and the number of recurring deadline
checks. Keep checks for each opened scope, abstract peers, uncached
boundaries without a schema name and the final input check. An indexed
boundary needs its first check only during construction.

Compare the estimate with the active ceiling before dispatch. Walk again
for a tighter ceiling below the estimate to preserve early cutoff and
deadline precedence. Fold fixed weights, positive fixed multipliers and
literal or default argument sizes with positive multiplicity. For a sole
root with live input checks or a variable size, keep its coercion, input
checks and charge live. After a successful positive page, the difference
between the safe integer total and the root charge is exactly divisible
by the page size. Store only the child cost per item and child checkpoint
count. Multiply by the current positive page after charging the root.
Reuse the child estimate only when the sum fits. Failing that, continue
the same walk without repeating root coercion.

For a positive nested page whose only declared argument is the Int size,
a successful check of a literal or omitted value is independent of request
bindings. Under a fixed root, record that the branch requires pagination
during dispatch. Keep no arguments. Reapply the default and clamp during
field coercion on every execution. Do not fold a bulk check, a zero page,
a variable argument or a field with additional arguments this way.

When the full recipe does not fit, an admitted operation can retain
only its structural estimate under the same document and schema checks.
The ordinary root collector does not trace directive tests. Restrict this
fallback to operations without variables or with direct, directive-free
root fields. Keep the ordinary walk for live root policies on this route.

Use the ordinary walk for missing branches, exhausted budgets, fragment
bindings, zero list sizes, and live policies or sizes below the root or
among multiple roots. Check every input even under zero multiplicity. Never
retain request variables, argument values, selected fields from a walk,
an admission decision or a deadline on a recipe.

Check the operation deadline during policy traversal. Where cost is
charged, visit each ordered merged selection scope, fragment binding and
concrete type combination once per request. Charge its subtree cost at
each use with the incoming list multiplicity. Keep the first whole-type
or group total directly on the walk-local scope record. Allocate a map
only for additional keys and keep partial abstract slices separate.
For a validated nested object with positive multiplicity, a finite ceiling,
no field policies and no fragment bindings, charge one small selection set
directly when it contains only directive-free fields with distinct response
keys. Bound the duplicate scan to twelve selections. Charge the default
field weight plus each list layer, then visit children on the ordinary
stack. Use ordinary collection for merged scopes, spreads and directives.
Check input policies even when the multiplicity is zero. Each charged
field adds cost, so the charged walk does work in proportion to the
ceiling.
Validation merges only fields with equal names and effective arguments,
so a validated selection set has the same input checks in every merged
scope that reaches it. Where a validated walk charges no cost, without a
finite ceiling or below a zero multiplicity, walk each merged set alone.
Open each set, fragment binding and concrete type combination once.
Apply the same reuse rule to abstract return types when no cost is charged.
Share operation variables and equivalent fragment inputs within the
request (LLP 0017). For validated fragment-argument operations, restrict
policy-walk fragment coercion and binding deduplication to the fixed-point
subset of fragment variables relevant to inclusion directives, cost size arguments
under a finite ceiling, pagination or bulk-ID field arguments, custom-scalar
scopes and fallible spread coercions.
Retain full binding checks on unvalidated documents. Charge every path even
when it shares a binding.
Check the deadline throughout traversal, including for trusted
documents. Do not reuse subtree costs from
below a zero multiplicity. Walk a set first checked there once more when
a charged path reaches it. The runner marks its requests as validated.
Documents that the runner did not mark as validated keep ordered merged
scopes.
Resolve costs and applicable input policies before invoking any field
resolver, including before the first mutation write. Include declared
fields reached via fragments and incremental selections. Keep nested policy
traversal walk-local so it does not populate `operation.scopes` or retain
walk-only `applied` records, traversal maps or fragment-binding preparation
caches once the walk finishes, including on error or deadline expiry, across
pagination and bulk-ID policies alike. Replace the request's fragment-binding
`WeakMap`s with fresh maps holding only collected root fields so in-flight
operations and open subscriptions do not retain bindings or grown ephemeron
tables from unexecuted spread paths (LLP 0017). Return a lightweight coercion
wrapper that retains only prepared results for collected query or mutation
`coercion.rootFields` (omitted when empty and always absent for subscriptions)
and re-applies declared policies on demand during execution or subscription
delivery without caching deeper fields. Leave subscription root collection
separate from `coercion.rootFields` (LLP 0009). Keep schema-owned declarations
separate from AST proofs. See LLP 0007, LLP 0009 and LLP 0010.

### Execution and delivery

Keep deadlines opt-in because acceptable resolver latency depends on the
application. Recommend finite deadlines for public endpoints, chosen from
observed operation latency, and propagation of cancellation to downstream work.

By default, execution deadlines are disabled (`Infinity`) across `createRunner`,
HTTP, decoded `run` and `createWebSocketRunner` (including subscription
events). When disabled (`Infinity` or `0`), skip deadline `performance.now()`
sampling and timer arming entirely and pass through caller or transport
cancellation only. Leave optional phase measurements at their own boundaries.

When a positive safe integer is configured for `queryMs`, `mutationMs` or
`subscriptionEventMs`, enforce a monotonic deadline (`performance.now()`) and
compose its `AbortSignal` with the caller or transport signal, covering defer
and stream from the originating query or mutation. Check expiry before starting context even when observers are absent,
then again on context return and settlement, including on failure.
Preserve the ordering of context adoption, cancellation and resolver
dispatch so a queued abort can still prevent a mutation write. This
includes untimed HTTP requests and the separate adoption step for batch
members. Pass the adopted context promise directly to the deadline wait
without probing it for thenability again. Retain the settlement turn even
when the factory returns a synchronous context. Keep the context deadline
active through execution so it takes precedence over
equal-time cancellation scheduled by a resolver.
For timed context creation, keep an own enumerable signal on the factory
input. On first read, return a stable dependent signal that follows the
private deadline signal. Keep the runner's listeners private so a context
listener that stops abort propagation cannot strand context creation,
execution or delivery. Preserve the first abort reason even when the
factory retains the input and reads the signal after completion.

For inline execution with a parent signal, transfer the context watcher
to the executor before the first resolver. Watch the private deadline
signal if the factory read its signal, otherwise watch a private dependent
of the parent and materialize the deadline signal on first read or timeout.
A batch worker already owns a private dependent signal when no callback
can receive it directly. Even without a deadline, observe a pending context
through a private dependent so stopped propagation cannot strand the wait.
Detach the watcher and clear its callback when the operation ends.
Preserve the original expiry when a transport or executor takes ownership
of it. Arm the timeout signal (`setTimeout` plus the composed `AbortSignal`)
lazily only when asynchronous work suspends or requests a watched deadline
signal; synchronous requests without context preparation allocate no deadline
`AbortController` or timer. For ordinary execution that suspends with
only a numeric expiry, notify the engine from the timer directly. Keep
the independent cancellation watcher and defer the deadline signal until
expiry. Shared delivery stages continue to observe the delivery's signal.
Check the same absolute monotonic clock whenever pending work
fulfills or rejects so a continuation cannot beat an expired timer.

With a finite deadline, enforce the per-depth deadline model by checking the
monotonic clock synchronously at depth-wave boundaries (before
depth 0, before each breadth wave or prepared depth, and before each loader
flush and batch dispatch), before each serial mutation root field so a late
mutation write cannot start after a long synchronous block or promise
continuation, after field argument coercion when arguments exist, on each
opened concrete scope during input policy traversal, and before publication,
rather than per row or per array element. For synchronous iterables
(generic iterables, custom-iterator arrays and synchronous list cursors),
check the clock every 1,024 items so an unbounded synchronous iterable still
terminates cooperatively. Take the entry sample before input preparation and
the exit sample after synchronous execution for a direct scalar root without
cancellation; for a cancellable scalar root, check at dispatch, completion
and publication. Honor cancellation during resolution or coercion before
adopting a result. Because synchronous sampling is bounded by level
boundaries, synchronous work can overrun the deadline by the synchronous
duration of the widest active level: synchronous resolvers already in that
level may still start after expiry, and a flat single-level query that
finishes synchronously after expiry reports `OPERATION_TIMEOUT` at
publication (HTTP 294 alongside its completed `data`), except on the direct
scalar root path above, which nulls the scalar with a field-path timeout when
expiry is observed at exit or completion (retaining completed `data` only when
a cancellable direct scalar root expires at its later publication sample).
No payload or patch restarts that deadline. When `subscriptionEventMs` is
finite and subscription input policies or cost checks apply, give input
preparation its own `subscriptionEventMs` budget and report expiry as a
request error before opening the source. When `subscriptionEventMs` is finite,
start a fresh deadline when a subscription source yields an event and carry
it through that event's incremental work. The caller signal covers source
startup and idle time between events. Forward HTTP disconnects during
startup and let the response writer own cancellation after handoff.
When the Fetch reader or Node writer cancels the response stream, abort
the subscription signal before iterator cleanup.
Leave the caller's signal untouched. Observe source cleanup failures without
blocking the reader on a pending pull. Use event-local signals where events
overlap. Keep backpressure and cancellation through iterator cleanup.
On timeout abort in-flight work, suppress its late results, finish the
affected operation or subscription once and clear timers. Cancellation of a
caller that has disconnected requires no reply. Deadline delivery is
cooperative and does not preempt synchronous JavaScript or reverse writes.
Return deadline errors without `data` only before execution starts, during
context creation, variable coercion or input-policy preparation. Treat
argument coercion at field dispatch as execution, including for the first
field. Once streaming has started, use
the existing incremental framing rather than rewriting the response status.
On execution expiry keep already completed values, including before the
first payload. Give each unfinished field a timeout error with its response
path and null it using ordinary non-null propagation. Close unfinished
deferred work and list sources, and retain the data already delivered.
Capture unfinished positions from the request's pending work only on
expiry. Do not retain timeout state across executions.

On open and trusted runners, `maxResponseNodes` bounds the sum of
executed fields and list items. Include root fields, every list level, null
positions and introspection in a single total. Exclude the response envelope,
unselected fields and the contents of opaque scalar values. Treat the total
as a separate opt-in ceiling so applications can continue serving flat lists
of any size by default. Apply the total first when one reservation would
exceed both limits. This check cannot bound allocation inside a resolver.

Apply `maxNestedListExpansion` independently of the total. Keep
separate counters for application and introspection fields. Classify by the
concrete parent type, so aliases and selections of `__typename` on application
objects cannot move charges into introspection. Accept positive safe integers
and `Infinity`. Reset all counters for each operation or subscription event.
Share them across all siblings and delivery stages.

With an unlimited total, omit nested accounting on a complete recipe
without introspection if every list returns a non-list leaf directly.
There is then no list ancestor of any field or second item layer.
If only the introspection counter is finite, proof that every concrete
parent is an application type suffices. Cover all conditional alternatives
and possible concrete types. Keep accounting on incomplete or staged
plans, and whenever the total is finite.

For nested expansion, exempt the first list on each path and ordinary fields beneath it.
Start counting at each position introducing another list, even for an empty
or null result. This includes an inner list at an index of a list of lists.
Count that position and every descendant field and item once. Object fields
preserve list ancestry. Count merged fields once and distinct aliases separately.
Reserve live positions before dispatch, including one per batch destination.
Reserve array items before completion storage and iterable items as pulled.
Do not refund work on null propagation. A failed reservation terminates the
operation through the same cancellation and publication path as the field error
ceiling. This bounds multiplicative expansion. Hosts still own flat list sizes,
work inside resolvers and response bytes.

Bound live field errors per execution (and per subscription event) with
`security.limits.maxFieldErrors` (default `1,000`; positive safe integer or
`Infinity`; rejects `0`, negative, fractional and non-numeric values). When the
field error count exceeds `maxFieldErrors`, abort execution immediately—cancelling
in-flight resolver signals, closing active list cursors and stopping further
waves, loaders and serial mutations—and return `{ data: null, errors: [OPERATION_LIMIT_EXCEEDED] }`
so no unexplained field nulls appear. Preserve that safe `OPERATION_LIMIT_EXCEEDED`
error through `maskErrors: true`. When `maxFieldErrors` is exceeded in a
subsequent incremental stage after the initial payload has been flushed, abort
remaining in-flight stages and complete all remaining pending IDs with that
safe error and `hasNext: false` (LLP 0010).
See LLP 0009 and LLP 0010.

Classify errors where they enter the runner. Engine-controlled syntax,
validation, input and runtime limit diagnostics can be sent to clients,
including field-argument coercion failures (such as a null variable supplied to
a non-null or `@oneOf` input field), `@stream` directive argument and negative
`initialCount` failures, and `OPERATION_LIMIT_EXCEEDED` rejections when excess
unbounded `@stream` cursors exhaust `maxPendingIncremental`. An unexpected
resolver, scalar hook, context or downstream failure gets a generic
message when masking is enabled. For example, an invalid scalar literal
retains its validation phase. Keep supplied locations and use coordinates
for ordinary rejection. A thrown unmarked hook error
can supply a cause to the host. Use the generic `Invalid GraphQL input.`
message for unmarked scalar failures in validation or input coercion.
For subscriptions over SSE and WebSocket, classify variable coercion as
input and opening the source as execution. Both failures produce request
errors without data. Mask unexpected source failures as `Internal server error.`
and preserve the transport’s request-error framing.
Treat application-supplied errors as exposable only when
explicitly marked by trusted application code. A GraphQLError class or an
extension code conveys no permission. Mark only the individual error with
`markSafeError(error)` and authorize its message and deliberately safe
extensions. With `markSafeError(error, extensions)`, expose only the supplied
extensions alongside the message. Preserve the original object's identity.
When a custom scalar's `coerceResult` throws, carry the thrown object's
disclosure decision privately on the rejection record created by the
[output coercer](../packages/values/src/scalars.ts). Keep the scalar
diagnostic and coordinate for formatters and unmasked results.
`responseErrorCause` still returns the rejection record with the original
thrown value as its cause. Never follow application-supplied `cause` links
or infer permission from the shape of a rejection record.

Keep the engine's fixed `Execution was aborted.` diagnostic through masking.
An abort reason stays private even when it carries a safe marker. Keep raw
causes, stack traces and arbitrary extensions out of default wire errors.

Give host formatters and diagnostics access to the original GraphQLError
and originalError where those exist, or the native record and its cause.
Retain that cause through the native error-access mechanism. Apply masking
after host formatting at the output boundary, including formatter-created
errors, and before serialization. Cloned errors need their own
`markSafeError` call for disclosure. Borrow the readonly result across
formatting. Compare original errors by identity even after reordering or
duplication. Index a large list only on the first positional mismatch. Pass successful results and patches
through without a masking copy. Keep the default mask on decoded results
too. Classify formatter exceptions as host failures. A host can opt out
explicitly. Preserve partial data, locations and error paths, envelopes
and patch indices. Cover initial results, deferred and streamed patches,
completion entries, subscription events and WS operation errors.
[Native errors](../packages/errors/src/index.ts) and the
[shim bridge](../packages/graphql-js/src/error.ts) define the existing
host-side cause boundary.

## Static limit checks

Use the [test-only limit checker](../packages/runtime/src/__tests__/limit-checker.ts)
to validate parsed native documents against open-runner limits. Bind
the schema and its feature profile, startup check, security settings,
scalar hooks, enum mappings and additional rules once. Check each distinct
schema view required by the operations, in definition order, stopping at
the first failing view. Use ordinary validation masking. Keep host callbacks,
resolvers and execution out of the check. Configured static rules and
literal coercion still run.

```ts
const check = createLimitChecker(runnerOptions);
const document = graphql.parse('query Sample { left: value right: value }');
const report = check(document);
expect(report.errors).toEqual([]);
expect(report.operations.get('Sample')?.aliases).toBe(2);
```

After successful validation, count authored directives once. Compute depth,
expanded selections and aliases per operation name (`null` for anonymous).
Combine fragment summaries once per spread, including conditional spreads,
without building the expanded tree. On validation errors or counts outside
the safe integer range, return `complete: false`, undefined directives and
an empty operation map. Keep measurements in test support only. Use fixture
runners for source limits, trusted registration, operation selection, variable
coercion, costs and actual execution limits. The [parity suite](../packages/runtime/src/__tests__/security.limit-checker.test.ts)
compares static errors under small budgets.

## Reuse proof

Apply both FIFO caps in LLP 0016. Rejecting a parse or bypassing the cache
for an oversized source leaves no reusable proof and evicts nothing.
Give the first cacheable parse a private proof of exact source, effective
parser profile and normalized policy identity. Require hosts to respect the
readonly document contract. Freeze the tree only in development (LLP 0016).
Its packed lexical bounds, when present, stay on the
parser root. Reuse it without reparsing or retaining encoded source. A host cache lookup can only
reuse an AST if its private proof matches all three. Reparse supplied
source on a missing or foreign proof. Tokens and source lengths cannot be
recovered from a host-provided AST.

Attach a positive static validation stamp only after successful standard
validation and all static policy checks. Bind it to the parser proof and
the exact schema identity, held weakly. Treat a different policy identity,
source, profile or schema as a miss for the corresponding proof. Record
completed static callbacks independently by function identity. Require
all requested checks to pass before execution. A static pass alone cannot
supply scalar results. Bind validated constants to the input plan under the
same document, schema and readonly scalar registry. On a registry miss,
check literals independently of completed static rules. Replace the plan
only after successful admission. Keep variable coercion and cost checks
request-specific. Keep trusted registration separate. Do not stamp failed
or partial checks. Store no request values, mutable counters, deadline,
input-policy outcome or masking outcome in either proof.

Require the admission proof for the active mode before sharing a structural
plan (LLP 0016). For a trusted ID, await registry readiness and resolve its
exact source on every request. Keep registration proof separate from
request-time validation stamps. Check the selected operation and schema in
the executor (LLP 0009). A plan proves neither admission nor scalar coercion.
Bind the current scalar registry at execution.
Measure admission separately from reuse. Recompute variable
coercion, conditional inclusion, abstract resolution, input and cost
policy, signals and delivery per request. Neither the policy nor its
proofs introduce a second document cache. See LLP 0005, LLP 0009,
LLP 0015 and LLP 0016.

## Rejection and delivery

| Check | Native phase and shape | HTTP and WebSocket delivery |
|---|---|---|
| Oversized target or body, missing preflight header | Adapter rejection. Name the required header when missing. No GraphQL result. | Plain 414, 413 or 400 respectively. HEAD has no body. |
| Source, token, name or syntax nesting ceiling | `parse`. Request error with `errors` and no `data`. Include a location when the parser has one. | 400 for a single HTTP reply. WS operation error. |
| Document budgets, introspection denial or validation | `validation`. Request error with source locations where available and no `data`. | 422 for a single HTTP reply under the default runner status contract. WS operation error. |
| Input policy or weighted cost rejection | `input`. Request error with no `data` and no resolver execution. | Default 422 for a single HTTP reply. WS operation error. |
| Deadline after selection, before execution starts | `input`. Request error with no `data`. | 408 for a single HTTP reply. WS operation error. |
| Execution deadline or unexpected field failure | `execution`. Keep completed values, null unfinished fields with their response paths on timeout, and apply normal null propagation. | Existing single-result status of 294 when data and errors are present. Once streaming starts, use its payload and terminal messages. Subscription events with errors use the execution-result channel. |
| Execution ceilings (`maxFieldErrors`, `maxNestedListExpansion`, `maxResponseNodes`) | `execution`. Abort execution immediately and return `{ data: null, errors: [OPERATION_LIMIT_EXCEEDED] }` (safe under masking). | Existing single-result status of 294. Once incremental streaming starts, complete remaining pending IDs with the safe `OPERATION_LIMIT_EXCEEDED` error and `hasNext: false`. Subscription events apply the ceiling per event. |
| Host failure without a GraphQL result | Transport failure, or a rejected decoded promise for a host programming failure. Preserve host cause. | Generic 500 before a reply. After output starts, close through the transport's failure path. |

Keep LLP 0016 media negotiation, accepted SSE and multipart framing for
request errors, and protocol-specific completion. Once headers are sent,
do not rewrite their status. For policy rejections use stable
`errors[].extensions.code` values from the public contract. Keep public
messages bounded and avoid echoing untrusted source or downstream text.
A limit rejection names its ceiling and never the offending token. The
name ceiling bounds the names that validation diagnostics quote. Omit
unknown operation selectors and unknown raw variable keys because those
arrive outside the source. Retain the path to the containing input.
A truncation at the validation error budget needs no extra error entry.
Validation bounds the rejected custom scalar literal that a diagnostic
quotes (LLP 0008).

## Shim boundary

Add `MaxIntrospectionDepthRule` to the shim's `specifiedRules` at the
pinned GraphQL.js 17.1.0 position, with that rule's traversal semantics,
message and any supplied field location. Use the introspection coordinate
when available. Preserve explicit rule replacement and parser and
validation options, including their current defaults.
Check parser-owned native documents for schema introspection fields when
a copied rule list leaves the depth rule as its sole shim visitor. When
neither field is present, omit the public AST traversal.
Keep native service ceilings, masking, input policy and deadlines out of
implicit shim behavior. See LLP 0011 and
[shim validation](../packages/graphql-js/src/validation.ts).

## Benchmark and release checks

Use [LLP 0013's policy comparison procedure](0013-benchmark-harness.guide.md#security-policy-comparisons)
and the normal conformance, model and workspace-built shim gates. Keep these
security-specific probes:

### Release corpus

Probe representative production codegen-heavy manifests with validated schemas
and transitive fragments, both as open source and registered IDs under the
same policy. Separate authored/server text when client-only directives differ.
Run tooling introspection with fragments, optional metadata and full type-reference
nesting, bounded/denied introspection, manifest controls and `__typename`.
Record headroom and which defaults reject real operations before adopting them.

### Corpus limit headroom

Probe below, at and above each budget independently and together so one
rejection cannot hide another. Include wide operations, repeated fragments,
merge conflicts, distinct directives, aliases, names at the name ceiling in
each grammatical role, nested list wrappers and large chunked bodies.
Measure counts/heap for bounded DAG work and timely cutoff.
Test ordinary list depth and deeper overrides, introspection depth and
`__Type.ofType` recurrence overrides, including undersized overrides.
Corpus headroom is not a universal safe minimum: wire and resolver bounds
need separate measurements.

### Policy costs on hits and misses

Measure the first parse, first validation-stamp hit and warm recipe separately,
including no-cache, unique valid streams larger than the FIFO, host caches
and trusted IDs. Reuse eligibility follows [reuse proof](#reuse-proof); stamp
hits skip token/selection accounting and field-merge checks. Resolve decoded
execution schemas and operation deadlines at runner construction.
A standard owned parse also proves fragment arguments unnecessary; pass the
selected operation through ordinary execution to reuse those facts.
Standalone validation/execution still check caller-supplied documents.

### Parser throughput

Include invalid syntax, error-cap documents and valid large single tokens
below/at/above the source ceiling. Exercise proposal success and limit
rejection at early and late argument lists. Measure token-only, name-only, nesting-only and
combined ceilings against the same complete parser/source baseline on each
supported Node runtime; leave the other ceilings infinite for isolated arms.

### Admission allocations

Compare default and static-admission-off routes in both orders. Skip admission
walk allocation when owned packed parser bounds discharge its checks, including
on `run` and the first cache insertion. Fresh ASTs carry packed bounds
without a separate proof allocation. For exact walks use one result
object for policy state and compiled field information. Carry repeat counts
from matching ancestors and derive diagnostic coordinates on demand (LLP 0008).
Allocate named-fragment facts/scratch only for named fragments, distinct root
keys only when the authored shape can exceed the ceiling, and the comparison
counter only when merging runs; carry the merge limit as a number. Error storage/cutoff belongs on the error path;
use the validator's private empty fragment index until needed.

### Policy control measurements

Exercise pagination/bulk success and rejection before resolver I/O, masking
for initial/incremental/WS subscription results, and deadline/disconnect races
for defer, stream and subscriptions, including late results and iterator cleanup.
Keep the default disabled-deadline path (`Infinity`) free of timers and deadline
`performance.now()` sampling. When a finite deadline is configured, preserve
monotonic clock sampling at entry, depth-wave boundaries, serial mutation
steps, field argument coercion, policy-walk scopes, 1,024-item synchronous
iterable strides and publication: synchronous work may never yield to a timer,
and a synchronous request without context preparation needs no deadline abort
controller, timer or masking copy. Continue to monitor transport cancellation.

### Deep 18 host policy

Compare the same successful workload with and without this opt-in policy.
The fixture traverses `Widget.child` 17 times and selects `Widget.id` at field
depth 19; its recursive coordinate admits 16 re-entries and the terminal
selection needs its own depth override.

```ts
security: {
  limits: {
    coordinateOverrides: {
      'Widget.child': { maxDepth: 18, maxSelfReferences: 16 },
      'Widget.id': { maxDepth: 19 },
    },
  },
}
```

### Default-on benchmark results

Apply LLP 0013's per-row comparison procedure; record cache, stamp and recipe
eligibility. Fresh text and random pools are independent controls.

### Shim scoreboard

Run the workspace-built scoreboard in both orders on each supported runtime. Record
major collections and p99 for tree-in-list HTTP. Measure copied `specifiedRules`
first-validation and retained heap separately using the workspace-built HTTP row's
native AST provenance.

## Public contract

| Surface | Name and default |
|---|---|
| Constructor option | `security` |
| Policy type | `RunnerSecurityPolicy` |
| Static group | `limits` |
| Source ceiling | `maxSourceCodeUnits` · 262,144 UTF-16 code units |
| Lexical ceiling | `maxTokens` · 5,000 significant tokens |
| Name ceiling | `maxNameCodeUnits` · 256 UTF-16 code units in one Name token |
| Parser depth | `maxSyntaxNesting` · 128 active grammar constructs, hard ceiling 256 |
| Output depth | `maxDepth` · 12 fields |
| List depth | `maxListDepth` · 4 list wrappers |
| Coordinate recurrence | `maxSelfReferences` · 1 re-entry |
| Coordinate override map | `coordinateOverrides` · schema field coordinate keys with `maxDepth`, `maxListDepth` and `maxSelfReferences` overrides |
| Alias ceiling | `maxAliasesPerOperation` · 30 expanded alias occurrences |
| Document directive ceiling | `maxDirectivesPerDocument` · 50 AST directive occurrences |
| Site directive ceiling | `maxDirectivesPerLocation` · 8 occurrences at one attachment site |
| Incremental directive ceiling | `maxIncrementalDirectives` · 16 expanded `@defer`/`@stream` occurrences per operation under an incremental profile (`0` forbids) |
| Incremental label ceiling | `maxIncrementalLabelCodeUnits` · 256 UTF-16 code units in one `@defer` or `@stream` label |
| Runtime pending incremental ceiling | `maxPendingIncremental` · 256 active pending incremental deliveries before dynamic inlining (`0` inlines all) |
| Query root ceiling | `maxQueryRootKeys` · 50 distinct response keys |
| Mutation root ceiling | `maxMutationRootKeys` · 10 distinct response keys |
| Expansion ceiling | `maxExpandedSelections` · 100,000 occurrences per operation |
| Merge ceiling | `maxFieldMergeComparisons` · 100,000 signature charges per document |
| Variable list ceiling | `maxVariableListDepth` · list wrappers per variable definition, default the deepest schema input list nesting and at least 1 |
| Validation error ceiling | `maxValidationErrors` · 20 returned errors |
| Field error ceiling | `maxFieldErrors` · 1,000 field errors per execution (or subscription event) |
| Total response fields and items | `maxResponseNodes` · `Infinity` by default |
| Nested list expansion | `maxNestedListExpansion` · 50,000 positions per execution or subscription event |
| Introspection group | `introspection` |
| Introspection expansion | `maxNestedListExpansion` · 300,000 positions, independent of application fields |
| Introspection selector | `mode` |
| Open mode value | `'bounded'` · default on open endpoints |
| Trusted mode value | `'manifest'` · default for registered-ID endpoints |
| Denial mode value | `'deny'` · reject schema meta-fields, allow `__typename` |
| Introspection ceilings | Reuse `maxDepth`, `maxListDepth`, `maxSelfReferences`, `coordinateOverrides` · 15 fields, 3 wrappers, 2 re-entries and `__Type.ofType` 9 re-entries |
| Deadline group | `deadlines` |
| Query deadline | `queryMs` · default `Infinity` (disabled; `0` disables, positive safe integer enables) |
| Mutation deadline | `mutationMs` · default `Infinity` (disabled; `0` disables, positive safe integer enables) |
| Subscription deadline | `subscriptionEventMs` · default `Infinity` (disabled; `0` disables; when finite, applies independently to input policy preparation and each event) |
| Adapter group | `http` |
| Body ceiling | `maxBodyBytes` · 1,048,576 bytes |
| URL ceiling | `maxRequestTargetBytes` · 8,192 encoded bytes |
| Header option | `preflightHeader` · fixed at construction |
| Default header | `GraphQL-Require-Preflight` |
| Masking switch | `maskErrors` · true |
| Safe-error marker | `markSafeError(error, extensions?)` · returns an exposable error for the host to throw |
| Schema builder declaration | `fieldPolicies` · coordinate-keyed immutable metadata |
| Page declaration | `pagination` |
| Page size argument | `sizeArgument` · schema argument name |
| Default page size | `defaultSize` · 20 items |
| Maximum page size | `maxSize` · 100 items |
| Bulk declaration | `bulkIds` |
| Bulk list argument | `argument` · schema argument name |
| Bulk list ceiling | `maxIds` · 50 list entries |
| Cost weight | `costWeight` · integer units per field occurrence before list multiplication, omitted means unit weight |
| Cost multiplier | `costMultiplier` · fixed positive safe integer or nonempty array of Int argument names |
| Cost ceiling | `maxOperationCost` · weighted units, default `Infinity` |
| Work-limit error code | `OPERATION_LIMIT_EXCEEDED` |
| Introspection error code | `INTROSPECTION_DISABLED` |
| Input policy error code | `INPUT_LIMIT_EXCEEDED` |
| Deadline error code | `OPERATION_TIMEOUT` |
| Masked error code | `INTERNAL_SERVER_ERROR` |
| Shim rule export | `MaxIntrospectionDepthRule` matches the pinned compatibility surface |

## Model coverage

- [Admission proof](../packages/runtime/tla/admission-proof.ts) also separates typed
  builder provenance from structural native origin for schema validation. Preserve
  proof on an intentional profile variant and reject transfer to a foreign
  profile, a copied owner or a replacement map. The model also isolates
  ownership and the exact-source, profile, policy, schema and selected
  operation requirements. It checks that a skipped counter has an owned,
  conservative bound within the ceiling, without fragment expansion.
  Check that each required identity has completed in this environment,
  missing rules run once and failures cannot revoke independent passes.
  [Registration](../packages/runtime/tla/registration.ts) still requires a
  matching digest, plannability of every operation and the current schema.
- [Budget cutoff](../packages/validation/tla/budget-cutoff.ts) checks shared
  fragment expansion, spending before a comparison and the final validation
  error. [Composition](../packages/validation/tla/composition.ts) retains
  independent-rule traversal equivalence for uncapped validation.
- [Delivery deadlines](../packages/execution/tla/delivery-deadline.ts)
  check expiry after work starts, terminal error delivery, interaction
  with disconnect, suppression of late output and exactly-once close.
  [Cancellation](../packages/execution/tla/cancel.ts),
  [AsyncCursor](../packages/execution/tla/AsyncCursor.tla),
  [BatchSignals](../packages/execution/tla/BatchSignals.tla),
  [IncrementalLifecycle](../packages/execution/tla/IncrementalLifecycle.tla)
  (including pre- and post-initial `maxFieldErrors` termination),
  [IncrementalOverlap](../packages/execution/tla/IncrementalOverlap.tla) and
  [SubscriptionOverlap](../packages/execution/tla/subscription-overlap.ts)
  retain subtree, cursor liveness, batch signal, limit termination, ordering
  and accepted-event invariants. Check stream
  byte counting and protocol error shapes in the runner suite.
