import { ruleCompletion, standardPass } from './integration';
// @ref LLP 0008#design-notes
import {
  EMPTY,
  Kind,
  type Document,
  type ExecutableDefinition,
  type Node,
  type SelectionSet,
  type TypeSystemDefinition,
  type Value,
} from '@gqqql/ast';
import { ParsedRoot, requiresFragmentArguments } from '@gqqql/ast/internal';
import type { ErrorRecord } from '@gqqql/errors';
import { printValuePrefix } from '@gqqql/printer/internal';
import {
  getField,
  rootType,
  schemaProfile,
  unwrapType,
  type Object as ObjectType,
  type Schema,
} from '@gqqql/schema/internal';
import { type ScalarHooks } from '@gqqql/values';
import { checkLiteral, inputPlan, type InputPlan, type InputSlot } from '@gqqql/values/internal';
import {
  Break,
  Next,
  Skip,
  compose,
  visit,
  visitAll,
  visitorsOf,
  type Visitor,
} from '@gqqql/visitor';
import {
  configured,
  createContext,
  onDocumentEnd,
  type BuiltInRule,
  type Frame,
  type ValidationRule,
} from './context';
import { AdmissionRejection, type AdmissionPolicy } from './admission';
import { incrementalDelivery } from './incremental';
import { configuredRules, configuredSchedule, indexRules } from './rules';
import { createMerging, mayMergeFields } from './merge';
import {
  allVariableUsagesAreAllowed,
  allVariableUsesDefined,
  allVariablesUsed,
  fragmentNameUniqueness,
  fragmentSpreadIsPossible,
  fragmentSpreadTargetDefined,
  fragmentSpreadTypeExistence,
  fragmentSpreadsMustNotFormCycles,
  fragmentsMustBeUsed,
  fragmentsOnCompositeTypes,
  recordReferences,
  singletonListVariableUsages,
  strictVariableUsages,
  variablesAreInputTypes,
} from './references';
import {
  argumentNames,
  argumentUniqueness,
  directivesAreDefined,
  directivesAreInValidLocations,
  directivesAreUniquePerLocation,
  executableDefinitions,
  fieldSelections,
  leafFieldSelections,
  loneAnonymousOperation,
  operationNameUniqueness,
  operationTypeExistence,
  requiredArguments,
  singleRootField,
  variableUniqueness,
} from './structure';
import {
  inputObjectFieldNames,
  inputObjectFieldUniqueness,
  inputObjectRequiredFields,
  valuesOfCorrectType,
} from './values';

export type { Frame, InputPosition, RuleContext, ValidationRule } from './context';
export { singletonListVariableUsages, strictVariableUsages };
/** A document that can contain both executable and type system definitions. */
export type ValidationDocument = Document<ExecutableDefinition | TypeSystemDefinition>;

function inputSlot(
  inputs: InputPlan,
  frames: readonly Frame[],
  index: number,
): InputSlot | undefined {
  const { node, item } = frames[index];
  if (node.kind === Kind.VariableDefinition) return inputs.program(node);
  if (node.kind === Kind.Object) return inputSlot(inputs, frames, index - 1);

  let parent: InputSlot | undefined;
  if (node.kind === Kind.Argument) {
    const owner = frames[index - 1].node;
    if (owner.kind !== Kind.Field && owner.kind !== Kind.FragmentSpread) return;
    parent = inputs.program(owner);
  } else if (node.kind === Kind.List || node.kind === Kind.ObjectField) {
    parent = inputSlot(inputs, frames, index - 1);
  } else return;
  if (parent) {
    return ((parent.children ??= Object.create(null))[
      node.kind === Kind.List ? item! : node.name
    ] ??= {});
  }
}

export interface ValidationOptions {
  readonly rules?: readonly ValidationRule[];
  readonly maxErrors?: number;
  readonly scalars?: ReadonlyMap<string, ScalarHooks>;
  readonly [inputPlan]?: InputPlan;
  readonly maskLiteralErrors?: boolean | ((cause: unknown, reported: number) => boolean);
  readonly literalError?: (issue: ErrorRecord, literal: Value) => ErrorRecord;
  readonly onMergeLimit?: () => never;
  readonly workLimitError?: (message: string) => ErrorRecord;
  readonly admission?: AdmissionPolicy;
  readonly documentLimits?: {
    readonly maxDiagnosticCodeUnits?: number;
    readonly maxIncrementalLabelCodeUnits?: number;
    readonly maxVariableListDepth?: number;
  };
  readonly additionalRules?: readonly ValidationRule[];
  readonly [ruleCompletion]?: { standard: boolean; readonly rules: WeakSet<ValidationRule> };
}

// @ref LLP 0008#custom-scalar-literals
const scalarTextLimit = 1024;
const nativeDiagnosticLimit = 65_536;

function prefix(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit) + '... (truncated)';
}

function causeMessage(cause: unknown): string {
  if (
    cause !== null &&
    typeof cause === 'object' &&
    'message' in cause &&
    typeof cause.message === 'string' &&
    cause.message
  ) {
    return cause.message;
  }
  return String(cause);
}

const fieldSelectionMerging = onDocumentEnd(context => {
  context.merging = true;
  return () => {
    if (context.merging && context.merging !== true) context.merging.finish();
  };
});

const registrations = {
  executableDefinitions,
  operationTypeExistence,
  operationNameUniqueness,
  loneAnonymousOperation,
  singleRootField,
  fieldSelections,
  fieldSelectionMerging,
  leafFieldSelections,
  argumentNames,
  argumentUniqueness,
  requiredArguments,
  fragmentNameUniqueness,
  fragmentSpreadTypeExistence,
  fragmentsOnCompositeTypes,
  fragmentsMustBeUsed,
  fragmentSpreadTargetDefined,
  fragmentSpreadsMustNotFormCycles,
  fragmentSpreadIsPossible,
  valuesOfCorrectType,
  inputObjectFieldNames,
  inputObjectFieldUniqueness,
  inputObjectRequiredFields,
  directivesAreDefined,
  directivesAreInValidLocations,
  directivesAreUniquePerLocation,
  variableUniqueness,
  variablesAreInputTypes,
  allVariableUsesDefined,
  allVariablesUsed,
  allVariableUsagesAreAllowed,
};

/** Built-in checks for executable documents, indexed by name. */
export const specifiedRules = Object.fromEntries(
  Object.entries(registrations).map(([name, rule]) => [name, configured(rule)]),
) as Readonly<Record<keyof typeof registrations, ValidationRule>>;

const specifiedFactories = Object.values(specifiedRules);

function schedule(routes: readonly BuiltInRule[], fragmentFree: boolean) {
  const rules = fragmentFree
    ? routes.filter(
        rule =>
          rule !== fragmentNameUniqueness &&
          rule !== fragmentsMustBeUsed &&
          rule !== fragmentSpreadsMustNotFormCycles,
      )
    : routes;
  return indexRules(rules);
}

const standardRoutes = Object.values(registrations).filter(
  rule => rule !== fieldSelections && rule !== leafFieldSelections,
);
const incrementalRoutes = [...standardRoutes, incrementalDelivery];
// @ref LLP 0008#design-notes
const onlyArgumentAndDirectiveChecks = incrementalRoutes.every(
  rule =>
    !rule.kinds.includes(Kind.Field) ||
    rule === argumentUniqueness ||
    rule === requiredArguments ||
    rule === directivesAreUniquePerLocation,
);
const standardSchedule = schedule(standardRoutes, false);
const incrementalSchedule = schedule(incrementalRoutes, false);
const standardMergeGate = schedule(standardRoutes, true);
const incrementalMergeGate = schedule(incrementalRoutes, true);
const defaultVisitInfo = { path: EMPTY };
const aborted = 'Validation aborted.';

function simpleQuery(schema: Schema, document: ValidationDocument): boolean {
  if (document.definitions.length !== 1 || ParsedRoot.fragmentArguments(document) !== false) {
    return false;
  }

  const operation = document.definitions[0];
  if (
    operation.kind !== Kind.Operation ||
    operation.operation !== 'query' ||
    operation.variables.length ||
    operation.directives.length
  ) {
    return false;
  }

  const root = rootType(schema, 'query');
  if (!root) return false;

  const pending: { set: SelectionSet; parent: ObjectType }[] = [
    { set: operation.selectionSet, parent: root },
  ];
  while (pending.length) {
    const { set, parent } = pending.pop()!;
    if (mayMergeFields(set)) return false;
    for (const node of set.selections) {
      if (node.kind !== Kind.Field || node.directives.length || node.arguments.length) return false;
      const field = getField(schema, parent, node.name);
      if (!field || field.arguments.length) return false;
      const result = schema.types.get(unwrapType(field.type));
      if (node.selectionSet) {
        if (result?.kind !== Kind.ObjectType) return false;
        pending.push({ set: node.selectionSet, parent: result });
      } else if (result?.kind !== Kind.ScalarType && result?.kind !== Kind.EnumType) return false;
    }
  }

  return true;
}

export function validate(
  schema: Schema,
  document: ValidationDocument,
  options?: ValidationOptions,
  replay?: readonly validate.LiteralCheck[],
): readonly ErrorRecord[] {
  if (!options && simpleQuery(schema, document)) return standardPass;

  const maxErrors = options?.maxErrors ?? Infinity;
  if (maxErrors !== Infinity && (!Number.isSafeInteger(maxErrors) || maxErrors < 0)) {
    throw new RangeError('maxErrors must be a non-negative integer.');
  }

  const customRules = options?.rules;
  if (!maxErrors || customRules?.length === 0) return EMPTY;

  const profile = schemaProfile(schema);
  const fragmentArguments = profile !== undefined && requiresFragmentArguments(document);
  if (fragmentArguments && !profile.fragmentArguments) {
    return [{ message: 'Fragment arguments are disabled.' }];
  }

  const extra = options?.additionalRules;
  const proof = options?.[ruleCompletion];
  const standard = !customRules && !proof?.standard;
  let active: ValidationRule | undefined;
  let standardFailed = false;
  const pending = extra && new Set(extra);
  const replacement = customRules && configuredSchedule(customRules);
  let external = customRules !== undefined && !replacement;
  if (pending) {
    for (const rule of pending) {
      if (proof?.rules.has(rule)) pending.delete(rule);
      else if (!configuredRules.has(rule)) external = true;
    }
  }
  let errors: ErrorRecord[] | undefined;
  let limit: symbol | undefined;
  const diagnosticLimit = options?.documentLimits?.maxDiagnosticCodeUnits ?? nativeDiagnosticLimit;
  let remainingText = diagnosticLimit - aborted.length;
  function workLimitError(): ErrorRecord {
    return options?.workLimitError?.(aborted) ?? { message: aborted };
  }
  function report(error: ErrorRecord, scalar = false) {
    if (active) pending?.delete(active);
    else if (!scalar) standardFailed = true;
    const issues = (errors ??= []);
    remainingText -= error.message.length + (error.coordinate?.length ?? 0);
    issues.push(remainingText < 0 ? workLimitError() : error);
    if (remainingText < 0 || issues.length >= maxErrors) {
      throw (limit ??= Symbol('validation error limit'));
    }
  }
  const internal: validate.Options | undefined = options;
  const traversal = internal?.traversal;
  let checkedCustomLiteral = false;
  let schemaIntrospection = false;
  const scalars = options?.scalars;
  const checkScalarLiteral = scalars?.size
    ? (
        name: string,
        literal: Value,
        frames: readonly Frame[],
        depth: number,
        position?: string,
      ) => {
        const result = checkLiteral(name, scalars.get(name), literal);
        if (!result) return;
        checkedCustomLiteral = true;
        if (traversal?.literals && !replay) {
          const coordinate = frames[depth - 1].input?.coordinate ?? name;
          if (traversal.literals.length === 64 || coordinate.length > 256) {
            traversal.literals = null;
          } else traversal.literals.push({ name, literal, coordinate });
        }
        if (result.ok) {
          const inputs = options?.[inputPlan];
          const slot = inputs && inputSlot(inputs, frames, depth - 2);
          if (slot) {
            slot.scalar = name;
            slot.result = result;
          }
          return;
        }
        const { cause } = result.error;
        const mask = options?.maskLiteralErrors;
        if (
          typeof mask === 'function'
            ? mask(cause, errors?.length ?? 0)
            : mask && 'cause' in result.error
        ) {
          return report(result.error, true);
        }

        const coordinate = position ?? frames[depth - 1].input?.coordinate ?? name;
        const message =
          'Expected value of type "' +
          name +
          '"' +
          (cause == null
            ? ', found'
            : ', but encountered error "' +
              prefix(causeMessage(cause), scalarTextLimit) +
              '"; found') +
          ': ' +
          prefix(printValuePrefix(literal, scalarTextLimit + 1), scalarTextLimit) +
          '.';
        const issue =
          'cause' in result.error ? { message, coordinate, cause } : { message, coordinate };
        report(options?.literalError?.(issue, literal) ?? issue, true);
      }
    : undefined;
  try {
    if (replay && checkScalarLiteral && !options?.[inputPlan]) {
      for (const { name, literal, coordinate } of replay) {
        checkScalarLiteral(name, literal, EMPTY, 0, coordinate);
      }
      return errors ?? EMPTY;
    }
    const { context, enter, leave, operations, admission } = createContext(
      schema,
      document,
      (message, coordinate, extensions) => {
        report({
          message,
          ...(coordinate === undefined ? null : { coordinate }),
          ...(extensions === undefined ? null : { extensions }),
        });
      },
      fragmentArguments,
      standard,
      checkScalarLiteral,
      options,
      external,
      Math.min(maxErrors, diagnosticLimit),
    );
    const routes =
      replacement ??
      (profile?.incrementalDelivery
        ? context.fragments.size
          ? incrementalSchedule
          : incrementalMergeGate
        : context.fragments.size
          ? standardSchedule
          : standardMergeGate);
    const checks =
      standard || replacement ? routes.rules.map(rule => rule.prepare(context)) : undefined;
    let visitors = !replacement && customRules ? customRules.map(rule => rule(context)) : undefined;
    if (pending) {
      for (const rule of pending) {
        if (specifiedFactories.includes(rule)) continue;
        visitors ??= [];
        active = rule;
        const visitor = rule(context);
        active = undefined;
        if (!proof) visitors.push(visitor);
        else {
          for (const part of visitorsOf(visitor)) {
            const track = (hook: Visitor['enter'], entering: boolean): Visitor['enter'] =>
              hook &&
              ((node, info) => {
                active = rule;
                const flow = hook.call(part, node, info);
                if (flow === Break || (entering && flow === Skip)) pending.delete(rule);
                active = undefined;
                return flow;
              });
            visitors.push({ enter: track(part.enter, true), leave: track(part.leave, false) });
          }
        }
      }
    }
    const references = recordReferences(
      context,
      operations > 1,
      !context.fragments.size,
      admission?.summaries,
    );
    function start(node: Node) {
      enter.enter(node, defaultVisitInfo);
      if (
        traversal &&
        node.kind === Kind.Field &&
        (node.name === '__schema' || node.name === '__type')
      ) {
        schemaIntrospection = true;
      }
      if (node.kind === Kind.Variable || node.kind === Kind.FragmentSpread) {
        references?.enter(node, defaultVisitInfo);
      }
      if (
        context.merging === true &&
        node.kind === Kind.SelectionSet &&
        (context.fragments.size || mayMergeFields(node))
      ) {
        context.merging = createMerging(context, options?.onMergeLimit ?? workLimitError);
      }
      if (
        node.kind === Kind.SelectionSet ||
        node.kind === Kind.Field ||
        node.kind === Kind.InlineFragment ||
        node.kind === Kind.FragmentSpread
      ) {
        if (context.merging && context.merging !== true) context.merging.enter(node);
      }
      if (
        checks &&
        (node.kind !== Kind.Field ||
          !standard ||
          !onlyArgumentAndDirectiveChecks ||
          node.arguments.length >= 2 ||
          node.directives.length >= 2 ||
          context.frame.field?.arguments.length)
      ) {
        const route = routes.enter[node.kind] ?? EMPTY;
        for (let i = 0; i < route.length; i++) checks[route[i]](node);
      }
      if (!external && visitors) {
        for (const visitor of visitors) visitor.enter?.(node, defaultVisitInfo);
      }
      return Next;
    }
    function finish(node: Node) {
      if (node.kind === Kind.SelectionSet && context.merging && context.merging !== true) {
        context.merging.leave();
      }
      if (checks && node.kind === Kind.Document) {
        if (admission?.finish() === false) context.merging = undefined;
        for (const index of routes.leave) checks[index](node);
      }
      if (!external && visitors) {
        for (const visitor of visitors) visitor.leave?.(node, defaultVisitInfo);
      }
      return Next;
    }
    if (external && visitors) {
      visit(document, compose({ enter: start, leave: finish }, ...visitors, leave));
    } else {
      visitAll(document, {
        enter: start,
        leave(node) {
          finish(node);
          leave.leave(node, defaultVisitInfo);
        },
      });
    }
    if (traversal && !external) {
      traversal.checkedCustomLiteral = checkedCustomLiteral;
      traversal.schemaIntrospection = schemaIntrospection;
    }
    if (proof && !limit) {
      if (standard && !standardFailed) proof.standard = true;
      if (pending) {
        for (const rule of pending) {
          if (proof.standard || !specifiedFactories.includes(rule)) proof.rules.add(rule);
        }
      }
    }
  } catch (error) {
    if (error instanceof AdmissionRejection) return [error.issue];
    if (limit === undefined || error !== limit) throw error;
  }
  return errors ?? (standard ? standardPass : EMPTY);
}

export declare namespace validate {
  interface LiteralCheck {
    readonly name: string;
    readonly literal: Value;
    readonly coordinate: string;
  }
  interface Options extends ValidationOptions {
    readonly traversal?: {
      literals?: LiteralCheck[] | null;
      checkedCustomLiteral: boolean;
      schemaIntrospection: boolean;
    };
  }
}
