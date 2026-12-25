# LLP 0023: Model property index

**Type:** Guide\
**Status:** Active\
**Systems:** Verification, TLA+\
**Related:** LLP 0004, LLP 0012, LLP 0022

## Checking the index

Run `node verification/model-pairing.mjs` from the repository root.
The [pairing check](../verification/model-pairing.mjs) compares the rules
below with the [model inventory](../verification/model-inventory.mjs).
It recompiles the editable TypeScript, compares both committed artifacts,
resolves definitions and checks scenario and mutant assignments without
exploring states. Use the [model runner](0022-gqqql-verification.guide.md#model-runner)
for actual searches and isolation. Review [premises and bounds](0012-tla-verification.guide.md#pair-rules-and-properties)
separately. A scenario in this index records where a check runs. A conditional
claim still needs a witness in the scenario credited for that claim.

Use the [artifact compiler's parser](0022-gqqql-verification.guide.md#checker-versions)
for modules and configurations. Check installed imports during upgrades.
The graph parser in `tla-ts` 0.0.24 rejects the combination of `UNION` and
`\cup` in the pinned TypeSystem module's `AllArgLists` definition.

Under Rules, give each obligation a unique third-level heading using words
and spaces. Link to the behaviour it checks. List the original configured
module filename, singular configuration kind and one or more property names
in each bullet. A property has one owner. Use a single `prose-only` bullet
for a stated assumption without model evidence. Include named scenarios
below when the runner overrides the single `default` scenario.

Put the inverse link immediately above each property definition, for example
`\* @ref LLP 0023#ready-waves` in [BreadthSchedule](../packages/execution/tla/BreadthSchedule.tla)
or `/* @ref LLP 0023#iterator-cancellation */` in [cancel.ts](../packages/execution/tla/cancel.ts).
Leave helper operators unmarked. Review new hand-written predicates for
whether they need a rule. The checker cannot infer that intent from a boolean
expression. A driver inheriting an operator through `EXTENDS` lists its own
property here and uses the defining source's link. For a named `INSTANCE`,
pair the local wrapper and keep the installed operators in its body.
For the [two direct installed checks](0022-gqqql-verification.guide.md#installed-models),
put the link above each one-line property group in the local configuration.
Only those checks omit local mutants.

## Scenarios

The [execution drivers](../packages/execution/tla/oracle.checks.mjs)
and [schema drivers](../packages/schema/tla/oracle.checks.mjs) supply these
names. Each configured property runs in every listed scenario. A mutant
selects one of them, explicitly when there is more than one.

- `BreadthConformance.tla` abstract abstractList aliases booleanResult conditionalMerge_on conditionalMerge_off deepLists directives_kept directives_skipped directives_excluded directives_dropped fragmentArguments_on fragmentArguments_off fragmentArgumentsDetails fragmentArgumentsNull fragmentArgumentsScope fragments leaves listPartialNull lists merging mutation mutationRoot nestedLists noPropagation nonNullListItems nullPropagation ordering scalars subscription subscriptionAlias unions
- `IncrementalDefer.tla` defer
- `IncrementalStream.tla` nonNull nullable
- `LoaderScope.tla` success failure cancel deadline mutation defer stream event
- `StreamBatch.tla` nonNull nullable
- `SdlBuildExtensions.tla` ordered collision history repair implicit explicit interface input enum scalar cycle reserved

## Rules

### Ready waves

[Dispatch](0009-execution.guide.md#executor) starts at the shallowest ready
depth. Batch drivers take all ready peers for the same field plan.

- `Breadth.tla INVARIANT WaveOrder WholeBatch`
- `BreadthCursor.tla INVARIANT WaveOrder`
- `BreadthConformance.tla INVARIANT WaveOrder WholeBatch`

### Ordered child dispatch

The [cursor](0009-execution.guide.md#executor) respects the loader flush
and visits child groups in order.

- `BreadthCursor.tla INVARIANT AfterFlush OrderedChildren`

### Default field publication

[Early preparation](0009-execution.guide.md#default-property-scheduling-contract)
is pure. Publish at the field's turn, preserve the first failure and stop
writing below a nulled parent.

- `BreadthDefault.tla INVARIANT PreparedPurely PublicationAtFrontier FirstFailurePreserved NoWriteBelowNull`

### Response refinement

The [breadth schedule](../packages/execution/tla/README.md#scheduling-fields)
produces a response allowed by GraphQLResponse under weak fairness.

- `BreadthConformance.tla PROPERTY Refines`

### Serial mutation effects

[Mutation roots](0009-execution.guide.md#executor) take effect in document
order, preserve updates and stop starting work after a root failure nulls data.

- `Mutation.tla INVARIANT noLostUpdates responseIsSerial dataNullIffNonNullRootFailed`
- `Mutation.tla PROPERTY effectsInDocumentOrder nothingBeginsAfterDataNulled`

### Iterator cancellation

[Cancellation](../packages/execution/tla/README.md#cancellation) aborts only
affected work, closes an open iterator once and discards late values.
A live synchronous prefix runs without interruption.

- `Cancel.tla INVARIANT abortScope returnExactlyOnce noLateValue resumedPrefix`

### Cursor pruning

[Async list cursors](../packages/execution/tla/README.md#async-list-cursors)
stop after pruning, bound pulls during child failure and return at most once.
A fair drain completes with no open cursor or tickets.

- `AsyncCursor.tla INVARIANT SingleReturn NoLateItemAfterPrune NoPullAfterDead BoundedPullsAfterChildFail CleanCompletion`
- `AsyncCursor.tla PROPERTY EventuallyCompletes`

### Batch signal lifetime

[Row signals](0009-execution.guide.md#executor) track pending entries.
The shared signal aborts when all pending rows die and unregisters on
live settlement. Fair execution eventually settles the batch.

- `BatchSignals.tla INVARIANT PerRowLiveUntilSettled PerRowReleasedOnSettle SharedAbortsWhenPendingDead SharedNoPrematureAbort SharedCleanUnregister`
- `BatchSignals.tla PROPERTY EventuallyDone`

### Engine wave batch

[Wave scheduling](0009-execution.guide.md#executor) drains shallow waves before
overflow-heap depths, pops the minimum ready overflow depth and flushes pending
`objectLoaders` at the wave boundary before deeper waves. Concrete object-array
fallback preserves semantics on async and failing elements, deduplicates
`objectLoaders` keys with clean or aborted shared signals, avoids writes below
nulled parents, isolates independent sibling branches and finishes under weak
fairness.

- `EngineWaveBatch.tla INVARIANT WaveHeapOrder FlushBeforeDeeperWave BatchFallbackPreservesSemantics LoaderDedupeAndSignals NoWriteBelowNull SiblingIsolation`
- `EngineWaveBatch.tla PROPERTY EventuallyDone`

### Loader delivery

[Loaders](0009-execution.guide.md#loader-scopes-and-loadable-objects)
deduplicate keys at a ready wave and deliver the corresponding materialized
results, projections and failures to their destinations.

- `LoaderScope.tla INVARIANT Dedupe ResultOrdering ProjectionIsolation LoadableMaterialized FailureFanout WaveFrontier`

### Loader cancellation

[Loader writes](0009-execution.guide.md#loader-scopes-and-loadable-objects)
require a live destination within deadline. The batch aborts on expiry
or loss of its last live pending destination.

- `LoaderScope.tla INVARIANT NoDeadWrites DeadlineSafe SharedSignal AbandonedBatchAborts`

### Loader scope

[Memoization](0009-execution.guide.md#loader-scopes-and-loadable-objects)
reuses successes within one lifetime. Serial boundaries wait for settlement
and isolate subsequent reads.

- `LoaderScope.tla INVARIANT NoFailureCaching CacheReuse SuccessMemoization EpochIsolation SerialSettlement`

### Subscription responses

[Subscription events](../packages/execution/tla/README.md#subscription-events)
keep separate results and produce responses in source order. The installed
check also distinguishes creation failures and accounts for accepted events.

- `SubscriptionOverlap.tla INVARIANT orderedResponses eventResultsIsolated`
- `Subscription.tla INVARIANT creationFailureIsRequestError responseMatchesOutcome responsesInSourceOrder`
- `Subscription.tla PROPERTY everyEventIsAnswered`

### Subscription closure

[Unsubscribe](0009-execution.guide.md#subscription-source-failures)
cancels in-flight executions and stops new events and emissions.
The installed model checks closure causes, propagation of source errors
and eventual cleanup.

- `SubscriptionOverlap.tla INVARIANT inFlightCancelled noEmissionAfterClose noEventAfterClose`
- `Subscription.tla INVARIANT closesOnlyForCause sourceErrorIsRethrown nothingNewAfterUnsubscribe cancelCompletesNormally`
- `Subscription.tla PROPERTY nothingAfterClose completesOnceSourceEnds sourceIsCleanedUp completesOnceCancelled`

### Split source ownership

[Split setup](0011-graphql-js-shim.guide.md#subscription-boundary)
publishes the first outcome and detaches its watcher. Only a source that
arrives after cancellation needs disposal. Setup never pulls the iterator.

- `SubscriptionSource.tla INVARIANT setupOutcome watcherLifetime lateDisposal noSetupPull`

### Incremental publication

[Mixed delivery](0010-incremental-delivery.guide.md#execution-and-validation-decisions)
starts subsequent work on demand, tracks pending units under live parents
and publishes unique items. Failures terminate affected units without
retracting published data. Delivery finishes under the model's fairness.

- `Incremental.tla INVARIANT OnlyDemandStartsWork LiveParents UniqueStreamItems TerminalFailures TracksPending`
- `Incremental.tla PROPERTY PreservesPublishedData EventuallyFinishes`

### Deferred observations

[Deferred payloads](../packages/execution/tla/README.md#incremental-delivery)
meet the installed Defer checks on field and error ownership, announcements,
non-retraction and progress.

- `IncrementalDefer.tla INVARIANT Safety`
- `IncrementalDefer.tla PROPERTY Observations`

### Stream observations

[Stream payloads](../packages/execution/tla/README.md#incremental-delivery)
meet the installed Stream checks on source prefixes, errors, announcements,
non-retraction, completion and iterator cleanup.

- `IncrementalStream.tla INVARIANT Safety`
- `IncrementalStream.tla PROPERTY Observations`

### Delivery environment

[Eventual delivery](../packages/execution/tla/README.md#incremental-delivery)
assumes continued client demand and settlement by external producers.
These are environment obligations outside the scheduler's control.

- prose-only

### Incremental containment

[Failure and timeout](0010-incremental-delivery.guide.md#execution-and-validation-decisions)
stay within their unit. Cancelled reads run no resolvers, settled streams keep
their outcome, lookahead failures survive, only settled work folds and the
flush window releases.

- `IncrementalLifecycle.tla INVARIANT NoCancelledStreamExecution NoDroppedLookaheadFatal PreservesSettledStream FoldsSettledChildrenOnTimeout NoFoldAfterStreamFailure FlushWindowBounded`

### Incremental termination

[A limit trip](0010-incremental-delivery.guide.md#execution-and-validation-decisions)
prevents initial streaming or closes outstanding work and pending IDs.
Under weak fairness delivery terminates.

- `IncrementalLifecycle.tla INVARIANT PreInitialFieldErrorLimit PostInitialFieldErrorLimitCleanup PostInitialFieldErrorLimitCompletesAll`
- `IncrementalLifecycle.tla PROPERTY EventuallyTerminates`

### Incremental publish

[Nested publication](0010-incremental-delivery.guide.md#execution-and-validation-decisions)
keeps pending reservations within `maxPendingIncremental`, dynamically inlines
overflow defers and bounded streams while rejecting unbounded overflow streams,
hides staged children until their parent publishes, drops the staged children of
a failed parent, delivers every unit that settled beside a failure, folds staged
children on deadline expiry and closes stream cursors under fair completion.

- `IncrementalPublish.tla INVARIANT PendingWithinCap ReservationBalanced OverflowInlinesOrRejects StagedHiddenUntilParentPublishes NoChildAnnouncedAfterParentFailure FailureStaysInItsUnit DeadlineFoldsStagedChildren CursorClosedAtEnd`
- `IncrementalPublish.tla PROPERTY EventuallyDone`

### Incremental overlap

[Overlapping fragments](0010-incremental-delivery.guide.md#overlapping-fragments)
share each field they both select. It runs once, arrives with or before the
first completed fragment that selects it and survives until its last live
fragment fails. Nested fragments stay hidden until their parent completes and
are skipped when nothing is left to deliver.

- `IncrementalOverlap.tla INVARIANT SharedFieldsRunOnce SharedFieldsArriveOnce CompletedFragmentsAreWhole FailureKeepsSharedWork FailedFieldsNeverArrive NestedFragmentsWaitForTheirParent CoveredFragmentsStayHidden`
- `IncrementalOverlap.tla PROPERTY EveryFragmentSettles`

### Stream batch boundary

[A required item failure](0010-incremental-delivery.guide.md#verification-and-completion),
including a null loader result, preserves the prefix and cancels the suffix.
Check that premise in `nonNull`. Both configurations check the emitted batch
and eventual settlement.

- `StreamBatch.tla INVARIANT LoaderNullEnforcesBoundary PrefixPreservedOnFailure SuffixCancelledOnFailure ValidBatchEmission`
- `StreamBatch.tla PROPERTY EventuallyFinishes`

### Absolute deadline

[Delivery deadlines](0018-runner-security.guide.md#execution-and-delivery)
retain the start time. Expiry reports timeout, stops late delivery and
closes once.

- `DeliveryDeadline.tla INVARIANT deadlineAfterStart keepsOriginDeadline deadlineEmitsTimeout observesAbsoluteDeadline noLateDelivery closesOnce`

### Timeout response

[Input expiry](0018-runner-security.guide.md#rejection-and-delivery) omits
data. Execution expiry preserves completed work and reports an unfinished path.

- `DeliveryDeadline.tla INVARIANT inputTimeoutOmitsData executionTimeoutKeepsCompleted executionTimeoutHasUnfinishedPath`

### List admission timeout

[Expiry during list admission](../packages/execution/tla/README.md#delivery-deadlines)
belongs to the list. Discard queued descendants while preserving previously
recorded child timeouts and unrelated pending errors.

- `DeliveryDeadline.tla INVARIANT listAdmissionOwnsExpiry listExpiryCutsOffQueuedDescendants listExpiryKeepsRecordedChildTimeout listExpiryKeepsCapturedPending`

### Field policy grouping

[Slice grouping](0018-runner-security.guide.md#before-execution) scales
equivalent implementers by parent page size when returning abstract child
groups and falls back soundly when `DERIVED_GROUP_CAP` is reached.

- `FieldPolicyGrouping.tla INVARIANT ParentSizePropagates NarrowedSliceAgrees CapFallbackSound UnmergedSliceAgrees`

### Batch dispatch

[HTTP batching](0016-runner.guide.md#http-batching) checks all envelopes
before dispatch, limits concurrency, freezes on disconnect and fills result
slots in input order under fair settlement.

- `HttpBatch.tla INVARIANT AllChecked Bounded OneBeforeYield Stopped Ordered`
- `HttpBatch.tla PROPERTY Progress`

### Registered operations

[Registration](0015-trusted-documents.guide.md#runner-admission-policy)
requires planning and a matching digest. Serve only a known ID against its
registered schema. Prepared and cached hits require the corresponding entry.

- `Registration.tla INVARIANT requiresPlan requiresMatchingDigest usesCurrentSchema acceptsOnlyKnownId preparedRequiresCached servedCachedRequiresServed servedPreparedRequiresServed`

### Admission identity

[Reuse](0018-runner-security.guide.md#reuse-proof) requires the right owner,
source, schema, profile, policy and operation for the work being reused.
Skipped counts and schema checks require valid evidence.

- `AdmissionProof.tla INVARIANT exactParserProof exactOwner exactValidationStamp exactRecipe safeBoundSkip exactSchemaValidation`

### Admission passes

[Admission](0018-runner-security.guide.md#reuse-proof) runs missing checks
and bindings, retains independent successes and requires complete evidence.

- `AdmissionProof.tla INVARIANT exactBinding onlyMissingBinding successfulBindings onlyMissing permanentPasses completeAdmission`

### Schema slots

[Reservation](../packages/schema/tla/README.md#resolving-a-cycle) leaves
placeholders empty and resolves references to the reserved slots.

- `SdlBuild.tla INVARIANT placeholdersAreEmpty referencesAgree`
- `SdlBuildTypeSystem.tla INVARIANT placeholdersAreEmpty referencesAgree`

### Schema publication

[Published fields and roots](../packages/schema/tla/README.md#comparing-the-result-with-typesystem)
agree with document order and the installed TypeSystem projection.

- `SdlBuild.tla INVARIANT orderedFieldsAgree rootsAgree`
- `SdlBuildTypeSystem.tla INVARIANT OrderedFieldsAgreeWithTypeSystem RootsAgreeWithTypeSystem`

### Schema extension batches

[Each batch](0007-schema.guide.md#extension-validation) preserves members,
roots and verdicts. Local validation depends on eligibility and native proof.

- `SdlBuildExtensions.tla INVARIANT RouteAgrees MembersAgree RootsAgree VerdictAgrees ProofAgrees`

### Validation traversal

[A shared traversal](0008-validation.guide.md#design-notes) preserves each
rule's callback trace and descends only for active rules.

- `Composition.tla INVARIANT ruleTracesAgree descentHasActiveRule`

### Validation cutoffs

[Budgets](0018-runner-security.guide.md#validation) count shared fragment
expansions, charge before comparisons and stop at the error limit.

- `BudgetCutoff.tla INVARIANT boundedExpansion boundedComparisons boundedErrors`

### Merge reuse

[Field merging](0008-validation.guide.md#field-merge-scope-visitation)
charges authored scopes and repeat scans, groups by binding and preserves
ordered conflicts across reuse and shape-only comparisons.

- `MergeVisit.tla INVARIANT repeatScanBounded firstIssueAgrees`
- `MergeReuse.tla INVARIANT selectionChargesAgree groupingCountsAgree orderedConflictsAgree shapeReplayAgrees`

### Fragment binding

[Fragment arguments](0008-validation.guide.md#fragment-argument-scopes)
respect substitution depth, reuse interned bindings and preserve the first
conflict through forwarding.

- `MergeReuse.tla INVARIANT substitutionResolved forwardingAgrees`
