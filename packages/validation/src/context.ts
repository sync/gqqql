// @ref LLP 0008#design-notes
import {
  EMPTY,
  Kind,
  type Argument,
  type ConstValue,
  type Document,
  type ExecutableDefinition,
  type Fragment,
  type InputValueDefinition,
  type Node,
  type TypeRef,
  type TypeSystemDefinition,
  type Value,
  type VariableDefinition,
} from '@gqqql/ast';
import type { ErrorRecord } from '@gqqql/errors';
import {
  createSchemaPointer,
  inputType,
  type Directive,
  type Field,
  type InputType,
  isCompositeType,
  schemaProfile,
  unwrapType,
  type OutputType,
  type Schema,
  type SchemaPointer,
} from '@gqqql/schema/internal';
import { Next, type Visitor } from '@gqqql/visitor';
import {
  Admission,
  admitVariableType,
  AdmissionPointer,
  pendingAdmissionChecks,
  type AdmissionFrame,
} from './admission';
import type { ValidationOptions } from './validate';

/** The expected type, default value and location of an input in the schema. */
export interface InputPosition {
  readonly type: TypeRef;
  readonly defaultValue: ConstValue | null;
  readonly coordinate?: string;
  readonly oneOf?: boolean;
}

/** A visited AST node and its resolved schema position. */
export interface Frame extends AdmissionFrame {
  node: Node;
  directive?: Directive;
  input?: InputPosition;
  owner?: string;
  /** @internal */
  item?: number;
  /** @internal */
  objectType?: InputType;
  /** @internal */
  supplied?: Map<string, Value>;
  /** @internal */
  duplicates?: string[];
  /** @internal */
  missing?: readonly string[];
}

/** Schema, document, traversal state and error reporting for a validation rule. */
export interface RuleContext {
  readonly schema: Schema;
  readonly document: Document<ExecutableDefinition | TypeSystemDefinition>;
  readonly executableDocument: Document;
  readonly fragments: ReadonlyMap<string, Fragment>;
  readonly definition: ExecutableDefinition | undefined;
  readonly definitionChild: Node | undefined;
  readonly fragmentArguments: boolean;
  readonly frame: Readonly<Frame>;
  readonly parent: Readonly<Frame> | undefined;
  /** @internal */
  readonly maxErrors?: number;
  /** @internal */
  readonly loneAnonymousViolation?: boolean;
  /** @internal */
  readonly multipleNamedOperations?: boolean;
  /** @internal */
  readonly checkScalarLiteral?: (name: string, literal: Value) => void;
  /** @internal */
  readonly mergeComparisonLimit?: number;
  /** @internal */
  readonly incrementalLabelLimit?: number;
  /** @internal */
  merging?: true | ReturnType<typeof import('./merge').createMerging>;
  report(message: string, coordinate?: string, extensions?: ErrorRecord['extensions']): void;
}

/** Creates a visitor for one validation check. */
export type ValidationRule = (context: RuleContext) => Visitor;

export { configured, on, onDocumentEnd, type BuiltInRule } from './rules';

class Position implements InputPosition {
  readonly type: TypeRef;
  readonly defaultValue: ConstValue | null;
  readonly #owner: Field | Directive | string;
  readonly #parent?: OutputType;
  readonly #name: string;
  constructor(
    input: InputValueDefinition,
    owner: Field | Directive | string,
    parent?: OutputType,
    readonly oneOf?: boolean,
  ) {
    this.type = input.type;
    this.defaultValue = input.defaultValue;
    this.#name = input.name;
    this.#owner = owner;
    this.#parent = parent;
  }
  get coordinate() {
    if (typeof this.#owner === 'string') return this.#owner + '.' + this.#name;
    const owner = ownerCoordinate(this.#owner, this.#parent);
    if (owner !== undefined) return owner + '(' + this.#name + ':)';
  }
}

class ListItem implements InputPosition {
  readonly defaultValue = null;
  readonly #parent: InputPosition;
  constructor(
    readonly type: TypeRef,
    parent: InputPosition,
  ) {
    this.#parent = parent instanceof ListItem ? parent.#parent : parent;
  }
  get coordinate() {
    return this.#parent.coordinate;
  }
}

type Supplied = readonly Pick<Argument, 'name' | 'value'>[];

function supplied(frame: Frame, items: Supplied) {
  if (frame.supplied) return frame.supplied;
  const values = (frame.supplied = new Map<string, Value>());
  for (const { name, value } of items) {
    if (values.has(name)) (frame.duplicates ??= []).push(name);
    else values.set(name, value);
  }
  return values;
}

export function findSupplied(frame: Frame, items: Supplied, name: string, end = items.length) {
  if (end > 8 && end === items.length) return supplied(frame, items).get(name);
  for (let i = 0; i < end; i++) if (items[i].name === name) return items[i].value;
}

export function duplicateSupplied(frame: Frame, items: Supplied) {
  if (items.length > 8) supplied(frame, items);
  else if (!frame.duplicates) {
    for (let i = 1; i < items.length; i++) {
      const name = items[i].name;
      if (findSupplied(frame, items, name, i)) (frame.duplicates ??= []).push(name);
    }
  }
  return frame.duplicates ?? EMPTY;
}

export function frameOwner(frame: Readonly<Frame> | undefined): string | undefined {
  if (!frame) return;
  return frame.owner ?? ownerCoordinate(frame.field ?? frame.directive, frame.parentType);
}

function ownerCoordinate(owner?: Field | Directive, parent?: OutputType) {
  if (owner?.kind === Kind.DirectiveDefinition) return '@' + owner.name;
  if (owner && parent && !owner.name.startsWith('__')) return parent.name + '.' + owner.name;
}

export function documentName(name: string): string {
  const limit = 256;
  return name.length <= limit ? name : name.slice(0, limit) + '... (truncated)';
}

export function reportUnknownField(
  name: string,
  parent: OutputType | undefined,
  report: RuleContext['report'],
): void {
  if (parent) {
    report('Field ' + documentName(name) + ' is not defined on ' + parent.name + '.', parent.name);
  }
}

export function reportLeafShape(
  node: Extract<Node, { kind: typeof Kind.Field }>,
  composite: boolean,
  owner: string | undefined,
  report: RuleContext['report'],
): void {
  report(
    composite
      ? 'Field ' + documentName(node.name) + ' requires a selection set.'
      : 'Leaf field ' + documentName(node.name) + ' must not have a selection set.',
    owner,
  );
}

class AdmittedWalk extends Admission {
  context!: RuleContext;
  enter!: Required<Pick<Visitor, 'enter'>>;
  leave!: Required<Pick<Visitor, 'leave'>>;
  operations = 0;
  readonly admission: Admission = this;
}

interface FragmentVariables {
  readonly byName: ReadonlyMap<string, VariableDefinition>;
  readonly required: readonly VariableDefinition[];
}

export function fragmentVariables(
  context: RuleContext & { parameters?: Map<Fragment, FragmentVariables> },
  fragment: Fragment,
): FragmentVariables | undefined {
  if (!fragment.variables.length) return;

  const parameters = (context.parameters ??= new Map());
  const found = parameters.get(fragment);
  if (found) return found;

  const byName = new Map<string, VariableDefinition>();
  const required: VariableDefinition[] = [];
  for (const variable of fragment.variables) {
    if (!byName.has(variable.name)) byName.set(variable.name, variable);
    if (variable.type.kind === Kind.NonNullType && variable.defaultValue === null) {
      required.push(variable);
    }
  }

  const index = { byName, required };
  parameters.set(fragment, index);
  return index;
}

let noFragments: ReadonlyMap<string, Fragment> | undefined;

export function createContext(
  schema: Schema,
  document: RuleContext['document'],
  report: RuleContext['report'],
  fragmentArguments: boolean,
  checkFields: boolean,
  checkScalarLiteral?: (
    name: string,
    literal: Value,
    frames: readonly Frame[],
    depth: number,
  ) => void,
  options?: ValidationOptions,
  external = !checkFields,
  maxErrors = Infinity,
) {
  const admissionPolicy = options?.admission;
  const limits = checkFields ? options?.documentLimits : undefined;
  const variableListLimit = limits?.maxVariableListDepth ?? Infinity;
  let fragmentIndex = external ? new Map<string, Fragment>() : undefined;
  let mixed = false;
  let operations = 0;
  let anonymous = 0;
  for (const definition of document.definitions) {
    if (definition.kind === Kind.Fragment) {
      const fragments = (fragmentIndex ??= new Map());
      if (!fragments.has(definition.name)) fragments.set(definition.name, definition);
    } else if (definition.kind === Kind.Operation) {
      operations++;
      if (definition.name === null) anonymous++;
    } else {
      mixed = true;
    }
  }

  const fragments = fragmentIndex ?? (noFragments ??= new Map<string, Fragment>());
  const executableDocument: Document = mixed
    ? {
        kind: Kind.Document,
        definitions: document.definitions.filter(
          item => item.kind === Kind.Operation || item.kind === Kind.Fragment,
        ),
      }
    : (document as Document);

  const checks =
    checkFields &&
    admissionPolicy &&
    pendingAdmissionChecks(
      executableDocument,
      admissionPolicy,
      schemaProfile(schema)?.incrementalDelivery === true,
    );
  const admission =
    admissionPolicy && checks ? new AdmittedWalk(fragments, admissionPolicy, checks) : undefined;
  let pointer: SchemaPointer | undefined;

  const frames: Frame[] = [];
  let depth = 0;
  // NOTE(@kitten): Only the walk writes the position exposed to rules.
  const context: { -readonly [K in keyof RuleContext]: RuleContext[K] } = {
    schema,
    document,
    executableDocument,
    fragments,
    fragmentArguments,
    maxErrors,
    loneAnonymousViolation: operations > 1 && anonymous > 0,
    multipleNamedOperations: operations - anonymous > 1,
    definition: undefined,
    definitionChild: undefined,
    frame: frames[0],
    parent: undefined,
    checkScalarLiteral:
      checkScalarLiteral && ((name, literal) => checkScalarLiteral(name, literal, frames, depth)),
    mergeComparisonLimit: admissionPolicy?.limits.maxFieldMergeComparisons,
    incrementalLabelLimit: limits?.maxIncrementalLabelCodeUnits,
    report,
  };

  const enter: Required<Pick<Visitor, 'enter'>> = {
    enter(node) {
      const previous = depth ? frames[depth - 1] : undefined;
      const parentType = pointer?.current;
      let frame: Frame;
      if (external) {
        frame = frames[depth] = { node, parentType };
      } else if (depth === frames.length) {
        frame = frames[depth] = {
          node,
          parentType,
          field: undefined,
          directive: undefined,
          input: undefined,
          objectType: undefined,
          owner: undefined,
          item: undefined,
          supplied: undefined,
          duplicates: undefined,
          missing: undefined,
          admissionDepth: 0,
          admissionLists: 0,
          admissionRepeats: 0,
          admissionIntrospection: false,
          admissionParent: undefined,
        };
      } else {
        frame = frames[depth];
        frame.node = node;
        frame.parentType = parentType;
        frame.field = frame.directive = frame.input = frame.objectType = undefined;
        frame.item = frame.supplied = frame.duplicates = frame.missing = undefined;
        if (admission) {
          frame.admissionDepth = frame.admissionLists = frame.admissionRepeats = 0;
          frame.admissionIntrospection = false;
          frame.admissionParent = undefined;
        }
      }
      switch (node.kind) {
        case Kind.Operation:
          admission?.start(node);
          context.definition = node;
          pointer =
            admission && admissionPolicy
              ? new AdmissionPointer(schema, admissionPolicy, node.operation)
              : createSchemaPointer(schema, node.operation);
          break;
        case Kind.Fragment:
          admission?.start(node);
          context.definition = node;
          pointer =
            admission && admissionPolicy
              ? new AdmissionPointer(schema, admissionPolicy, {
                  typeCondition: node.typeCondition,
                })
              : createSchemaPointer(schema, { typeCondition: node.typeCondition });
          break;
        case Kind.FragmentSpread:
          admission?.selection(node);
          break;
        case Kind.InlineFragment:
          admission?.selection(node);
          pointer?.selectCondition(node.typeCondition);
          break;
        case Kind.Field: {
          const field = (frame.field = pointer?.selectField(node.name));
          if (external) {
            const owner = frameOwner(frame);
            if (owner !== undefined) frame.owner = owner;
          }
          admission?.field(node, frame, (pointer as AdmissionPointer | undefined)?.selected);
          if (checkFields) {
            if (field) {
              const type = pointer?.current ?? schema.types.get(unwrapType(field.type));
              if (type && isCompositeType(type) !== (node.selectionSet !== null)) {
                reportLeafShape(node, isCompositeType(type), frameOwner(frame), report);
              }
            } else {
              reportUnknownField(node.name, frame.parentType, report);
            }
          }
          break;
        }
        case Kind.Directive:
          frame.directive = schema.directives.get(node.name);
          if (external && frame.directive) frame.owner = '@' + frame.directive.name;
          break;
        case Kind.Argument: {
          if (fragmentArguments && previous?.node.kind === Kind.FragmentSpread) {
            const target = fragments.get(previous.node.name);
            const variable = target && fragmentVariables(context, target)?.byName.get(node.name);
            if (variable && inputType(schema, variable.type)) {
              frame.input = { type: variable.type, defaultValue: variable.defaultValue };
            }
          } else {
            const owner = previous?.field ?? previous?.directive;
            if (!owner) break;
            const input = owner.argumentMap.get(node.name);
            if (input) frame.input = new Position(input, owner, previous?.parentType);
          }
          break;
        }
        case Kind.VariableDefinition:
          if (variableListLimit !== Infinity) admitVariableType(node.type, variableListLimit);
          if (node.directives.length) admission?.countDirectives(node.directives.length);
          frame.input = { type: node.type, defaultValue: null };
          break;
        case Kind.ObjectField: {
          const type = previous?.objectType;
          if (type?.kind === Kind.InputObjectType) {
            const field = type.fieldMap.get(node.name);
            if (field) frame.input = new Position(field, type.name, undefined, type.isOneOf);
          }
          break;
        }
        default:
          if (previous?.node.kind === Kind.List && previous.input) {
            if (checkScalarLiteral) previous.item = (previous.item ?? -1) + 1;
            const type = nullable(previous.input.type);
            if (type.kind === Kind.ListType) frame.input = new ListItem(type.type, previous.input);
          } else if (
            previous?.node.kind === Kind.Argument ||
            previous?.node.kind === Kind.ObjectField ||
            (previous?.node.kind === Kind.VariableDefinition && previous.node.defaultValue === node)
          ) {
            frame.input = previous.input;
          }
          if (node.kind === Kind.Object && frame.input) {
            frame.objectType = inputType(schema, frame.input.type);
          }
      }
      context.parent = previous;
      context.frame = frame;
      if (depth === 2) context.definitionChild = node;
      depth++;
      return Next;
    },
  };
  const leave: Required<Pick<Visitor, 'leave'>> = {
    leave(node) {
      if (node.kind === Kind.Field && node.selectionSet) admission?.leaveField(frames[depth - 1]);
      if (node.kind === Kind.Field || node.kind === Kind.InlineFragment) pointer?.leave();
      if (node.kind === Kind.Fragment || node.kind === Kind.Operation) {
        context.definition = undefined;
        pointer = undefined;
      }
      depth--;
      if (depth === 2) context.definitionChild = undefined;
      context.frame = context.parent!;
      context.parent = depth > 1 ? frames[depth - 2] : undefined;
      return Next;
    },
  };
  if (admission) {
    admission.context = context;
    admission.enter = enter;
    admission.leave = leave;
    admission.operations = operations;
    return admission;
  }
  return { context, enter, leave, operations, admission: undefined };
}

export function nullable(type: TypeRef): Exclude<TypeRef, { kind: typeof Kind.NonNullType }> {
  return type.kind === Kind.NonNullType ? type.type : type;
}
