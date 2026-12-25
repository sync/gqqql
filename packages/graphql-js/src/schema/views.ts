import {
  EMPTY,
  Kind,
  type Directive as AppliedDirective,
  type InputValueDefinition,
  type ConstValue,
  type TypeRef,
} from '@gqqql/ast';
import type { Directive, Field, Schema } from '@gqqql/schema';
import type { IntrospectionObject } from '@gqqql/schema/internal';
import {
  hasIntrospectionOverride,
  isImplicit,
  ownerDefinition,
  ownerExtensions,
} from '@gqqql/schema/internal';
import { fromNativeNode, Kind as ViewKind } from '../language/index';
import { viewKind } from '../language/conversion';
import {
  foundation,
  DEFAULT_DEPRECATION_REASON,
  specifiedDirectives,
  specifiedScalars,
} from './builtins';
import type { GraphQLSchema, GraphQLSchemaConfig } from './schema';
import {
  GraphQLDirective,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLInterfaceType,
  GraphQLList,
  getNamedType,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLUnionType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isObjectType,
  isScalarType,
  isUnionType,
  viewFields,
  members,
  defaultParser,
  registerViewDefault,
  defaultSlot,
  ownArgument,
  resetDefault,
  type DirectiveLocation,
  type GraphQLArgument,
  type GraphQLEnumValue,
  type GraphQLField,
  type GraphQLFieldMap,
  type GraphQLInputType,
  type GraphQLNamedType,
  type GraphQLNullableType,
  type GraphQLOutputType,
  type GraphQLType,
} from './types';
import { internalDefault, RejectedDefault, readLiteral, runtimeDefault } from './values';

type WithDirectives = { readonly directives: readonly AppliedDirective[] };
function stringArgument(directive: AppliedDirective | undefined, argument: string) {
  const value = directive?.arguments.find(item => item.name === argument)?.value;
  return value?.kind === Kind.String ? value.value : undefined;
}

const noMetadata = {
  enumerable: true,
  configurable: true,
  get() {
    return undefined;
  },
};

function lazyDefault(
  argument: GraphQLArgument,
  key: 'default' | 'defaultValue',
  read: () => unknown,
  changed: (key: 'default' | 'defaultValue') => void,
) {
  let initialized = false;
  let value: unknown;
  Object.defineProperty(argument, key, {
    get() {
      if (!initialized) {
        if (key === 'defaultValue') return read();
        value = read();
        initialized = true;
      }
      return value;
    },
    set(input) {
      value = input;
      initialized = true;
      if (key === 'default') resetDefault(argument);
      changed(key);
    },
  });
}

function introspectionField(name: string): GraphQLField['resolve'] {
  return (source: IntrospectionObject, args) => source.read(name, args.includeDeprecated === true);
}

type Binding = Partial<
  Pick<GraphQLField, 'resolve' | 'subscribe'> &
    Pick<GraphQLArgument, 'default' | 'defaultValue'> &
    Pick<
      GraphQLScalarType,
      | 'coerceOutputValue'
      | 'coerceInputValue'
      | 'coerceInputLiteral'
      | 'parseLiteral'
      | 'valueToLiteral'
    >
> & {
  sdlDefault?: boolean;
  legacyLiteral?: ConstValue | null;
  cachedFallback?: unknown;
  extensions: GraphQLField['extensions'];
  isTypeOf?: GraphQLObjectType['isTypeOf'];
  resolveType?: GraphQLInterfaceType['resolveType'];
  astNode?: { readonly directives?: readonly unknown[] } | null;
  extensionASTNodes?: readonly { readonly directives?: readonly unknown[] }[];
  value?: unknown;
};

const editedBindings = new WeakMap<GraphQLArgument, Partial<Binding>>();

// NOTE(@kitten): Keep only caller data and live hooks. Retaining a field or a lazy getter retains its schema.
export function bindings(
  types: Iterable<GraphQLNamedType>,
  directives: Iterable<GraphQLDirective>,
  supplied?: GraphQLSchema,
  inherited?: Map<string, Binding>,
) {
  let result: Map<string, Binding> | undefined;
  function retain(
    key: string,
    site: Pick<Binding, 'extensions' | 'astNode' | 'extensionASTNodes'>,
    hooks?: Partial<Binding>,
  ) {
    const old = inherited?.get(key);
    if (!supplied && !old && !hooks && !Reflect.ownKeys(site.extensions).length) return;
    const entry: Binding = { ...old, ...hooks, extensions: site.extensions };
    if (supplied) {
      if (site.astNode) entry.astNode = site.astNode;
      if (site.extensionASTNodes?.length) entry.extensionASTNodes = site.extensionASTNodes;
    }
    (result ??= new Map(inherited)).set(key, entry);
  }
  function argument(key: string, arg: GraphQLArgument) {
    let defaults = editedBindings.get(arg);
    if (supplied && !defaults) {
      const value = arg.default;
      defaults =
        value && defaultSlot(arg).readSDL
          ? { sdlDefault: true }
          : { default: value, defaultValue: arg.defaultValue };
    }
    retain(key + '.' + arg.name, arg, defaults);
  }
  if (supplied) retain('', supplied);
  for (const type of types) {
    const name = type.name;
    if (name.startsWith('__')) continue;
    if (isScalarType(type)) {
      const {
        coerceOutputValue,
        coerceInputValue,
        coerceInputLiteral,
        parseLiteral,
        valueToLiteral,
      } = type;
      retain(name, type, {
        coerceOutputValue,
        coerceInputValue,
        coerceInputLiteral,
        valueToLiteral,
        parseLiteral: defaultParser in parseLiteral ? undefined : parseLiteral,
      });
      continue;
    }
    const isTypeOf = isObjectType(type) ? type.isTypeOf : undefined;
    const resolveType = isUnionType(type) || isInterfaceType(type) ? type.resolveType : undefined;
    retain(
      name,
      type,
      isTypeOf || resolveType || inherited?.has(name) ? { isTypeOf, resolveType } : undefined,
    );
    if (isObjectType(type) || isInterfaceType(type)) {
      for (const field of Object.values(type[members] ?? {})) {
        const key = name + '.' + field.name;
        const { resolve, subscribe } = field;
        retain(
          key,
          field,
          resolve || subscribe || inherited?.has(key) ? { resolve, subscribe } : undefined,
        );
        for (const arg of field.args) argument(key, arg);
      }
    } else if (isInputObjectType(type)) {
      for (const field of Object.values(type[members] ?? {})) argument(name, field);
    } else if (isEnumType(type)) {
      for (const value of Object.values(type[members] ?? {})) {
        retain(name + '.' + value.name, value, { value: value.value });
      }
    }
  }

  for (const directive of directives) {
    const key = '@' + directive.name;
    retain(key, directive);
    for (const arg of directive[members] ?? EMPTY) argument(key, arg);
  }

  return result ?? inherited;
}

let sharedIntrospectionType: ((name: string) => GraphQLNamedType | undefined) | undefined;

export function createViews(
  schema: Schema,
  previous?: Map<string, Binding>,
  shareIntrospection = true,
) {
  let changedDefaults: Map<string, GraphQLArgument> | undefined;
  function pendingDefaults() {
    return (changedDefaults ??= new Map());
  }
  let clearedInputs: Map<string, GraphQLArgument> | undefined;
  let inheritedInputs = previous;
  let editRevision = 0;
  let inputRevision = 0;
  const types = new Map<string, GraphQLNamedType>();
  const directives = new Map<string, GraphQLDirective>();
  let directiveList: readonly GraphQLDirective[] | undefined;
  const shared =
    shareIntrospection &&
    !hasIntrospectionOverride(schema) &&
    schema.directives.has('oneOf') &&
    !schema.types.get('String')?.directives.length &&
    !schema.types.get('Boolean')?.directives.length;

  function metadataNode<T>(
    node: Exclude<Parameters<typeof fromNativeNode>[0], string>,
  ): T | undefined {
    if (!('directives' in node) || !node.directives.length) return undefined;
    const kind = viewKind(node);
    if (kind === undefined) throw new TypeError('Unsupported native schema metadata kind');
    return {
      kind,
      ...('name' in node && typeof node.name === 'string'
        ? { name: { kind: ViewKind.NAME, value: node.name } }
        : null),
      ...(node.kind === Kind.FieldDefinition || node.kind === Kind.InputValueDefinition
        ? { type: fromNativeNode(node.type) }
        : null),
      ...(node.kind === Kind.Schema && !node.extension
        ? { operationTypes: node.operations.map(operation => fromNativeNode(operation)) }
        : null),
      ...(node.kind === Kind.DirectiveDefinition && !node.extension
        ? {
            repeatable: node.repeatable,
            locations: node.locations.map(location => fromNativeNode(location)),
          }
        : null),
      directives: node.directives.map(directive => fromNativeNode(directive)),
    } as T;
  }

  function member<T extends object>(
    record: T,
    node: Parameters<typeof metadataNode>[0] & WithDirectives,
    authored: boolean,
    astNode: Binding['astNode'],
  ) {
    return Object.defineProperty(
      record,
      'astNode',
      !authored || (!astNode && !node.directives.length)
        ? noMetadata
        : {
            enumerable: true,
            configurable: true,
            get() {
              return (astNode ??= metadataNode(node));
            },
          },
    );
  }

  function config<T extends object>(base: T, name: string) {
    const supplied = previous?.get(name);
    let astNode = supplied?.astNode;
    let extensions: readonly unknown[] | undefined;
    return Object.defineProperties(base, {
      astNode: {
        enumerable: true,
        get() {
          if (astNode != null) return astNode;
          const definition = ownerDefinition(schema, name);
          return definition && (astNode = metadataNode(definition));
        },
      },
      extensionASTNodes: {
        enumerable: true,
        get() {
          if (extensions) return extensions;

          const originals = supplied?.extensionASTNodes ?? EMPTY;
          // NOTE(@kitten): A supplied annotation on an implicit scalar becomes a native extension.
          let skip =
            supplied?.astNode && !ownerDefinition(schema, name)
              ? (supplied.astNode.directives?.length ?? 0)
              : 0;
          for (const node of originals) if (node.directives?.length) skip++;
          let nodes: unknown[] | undefined;
          for (const node of ownerExtensions(schema, name)) {
            if (node.directives.length && skip-- <= 0) {
              (nodes ??= [...originals]).push(metadataNode(node));
            }
          }

          return (extensions = nodes ?? originals);
        },
      },
    });
  }

  function ref(node: TypeRef): GraphQLType {
    let wrappers: TypeRef['kind'][] | undefined;
    while (node.kind !== Kind.NamedType) {
      (wrappers ??= []).push(node.kind);
      node = node.type;
    }

    const named = type(node.name);
    if (!named) throw new TypeError(`Unknown schema type "${node.name}".`);

    let result: GraphQLType = named;
    while (wrappers?.length) {
      result =
        wrappers.pop() === Kind.ListType
          ? new GraphQLList(result)
          : new GraphQLNonNull(result as GraphQLNullableType);
    }

    return result;
  }

  function deprecation(node: WithDirectives): string | undefined {
    const directive = node.directives.find(item => item.name === 'deprecated');
    if (!directive) return undefined;
    const fallback = schema.directives.get('deprecated')?.argumentMap.get('reason')?.defaultValue;
    return (
      stringArgument(directive, 'reason') ??
      (fallback?.kind === Kind.String ? fallback.value : DEFAULT_DEPRECATION_REASON)
    );
  }

  function makeViewArgument(
    node: InputValueDefinition,
    parent: string,
    authored: boolean,
  ): GraphQLArgument {
    const coordinate = parent + '.' + node.name;
    const old = previous?.get(coordinate);
    const type = ref(node.type) as GraphQLInputType;
    const literal = node.defaultValue;
    let sdlDefault =
      literal !== null && (old?.sdlDefault ?? (!old?.default && old?.defaultValue === undefined));
    const result: GraphQLArgument = member(
      {
        name: node.name,
        type,
        description: node.description?.value,
        default: old?.default,
        defaultValue: old?.defaultValue,
        deprecationReason: deprecation(node),
        extensions: old?.extensions ?? Object.create(null),
      },
      node,
      authored,
      old?.astNode,
    );
    ownArgument(result, parent);
    const legacyLiteral = old && 'legacyLiteral' in old ? (old.legacyLiteral ?? null) : literal;
    if (old && ('sdlDefault' in old || 'legacyLiteral' in old)) editedBindings.set(result, old);
    function trackFallback() {
      if (legacyLiteral && isInputObjectType(getNamedType(type))) {
        (clearedInputs ??= new Map()).set(coordinate, result);
        defaultSlot(result).fallback = {
          literal: legacyLiteral,
          prepare() {
            const started = inputRevision;
            if (revision === started) return { value: coerced };
            return {
              literal: runtimeDefault(legacyNode, legacyLiteral),
              save: value => remember(value, started),
            };
          },
        };
      }
    }
    function changeViewDefault(property: 'default' | 'defaultValue') {
      if (property === 'default') sdlDefault = false;
      const prior = editedBindings.get(result) ?? old;
      const explicit = property === 'defaultValue' || (prior && 'defaultValue' in prior);
      editedBindings.set(result, {
        sdlDefault,
        default: sdlDefault ? undefined : result.default,
        cachedFallback: undefined,
        ...(explicit ? { defaultValue: result.defaultValue } : { legacyLiteral }),
      });
      if (!sdlDefault && !result.default && !explicit) trackFallback();
      else if (clearedInputs?.delete(coordinate)) resetDefault(result);
      editRevision++;
      pendingDefaults().set(coordinate, result);
      if (schema.types.get(parent)?.kind === Kind.InputObjectType) {
        inputRevision = editRevision;
        includeClearedInputs();
      }
    }
    lazyDefault(
      result,
      'default',
      () => {
        if (sdlDefault && literal !== null) {
          return { literal: fromNativeNode(literal) };
        }
        return old?.default;
      },
      changeViewDefault,
    );
    let coerced = old?.cachedFallback;
    let revision = coerced === undefined ? -1 : 0;
    const legacyNode = legacyLiteral === literal ? node : { ...node, defaultValue: legacyLiteral };
    function remember(value: unknown, started: number) {
      coerced = value;
      revision = started;
    }
    function readSDL() {
      // NOTE(@kitten): An iterator or scalar can edit another field during this read.
      const started = inputRevision;
      if (legacyLiteral !== null && revision !== started) {
        remember(readLiteral(type, runtimeDefault(legacyNode, legacyLiteral)), started);
      }
      return coerced;
    }
    const rejected = literal && internalDefault(literal);
    if (old?.default && rejected instanceof RejectedDefault) {
      registerViewDefault(result, { source: old.default, type, lists: rejected.lists });
      pendingDefaults().set(coordinate, result);
    } else if (old?.cachedFallback !== undefined) trackFallback();
    else if (literal !== null) {
      registerViewDefault(
        result,
        old?.default
          ? { source: old.default, type, literal }
          : {
              readSDL,
              type,
              get literal() {
                return runtimeDefault(node, literal);
              },
            },
      );
    }
    lazyDefault(
      result,
      'defaultValue',
      () => {
        const binding = editedBindings.get(result) ?? old;
        return binding && 'defaultValue' in binding ? binding.defaultValue : readSDL();
      },
      changeViewDefault,
    );
    return result;
  }

  function inputs(entries: readonly InputValueDefinition[], parent: string, authored: boolean) {
    const result: Record<string, GraphQLArgument> = Object.create(null);
    for (const node of entries) result[node.name] = makeViewArgument(node, parent, authored);
    return result;
  }

  function fields(entries: readonly Field[], parent: string, authored: boolean) {
    const result: GraphQLFieldMap<any, any> = Object.create(null);
    for (const node of entries) {
      const key = parent + '.' + node.name;
      const oldField = previous?.get(key);
      result[node.name] = member(
        {
          name: node.name,
          type: ref(node.type) as GraphQLOutputType,
          description: node.description?.value,
          deprecationReason: deprecation(node),
          extensions: oldField?.extensions ?? Object.create(null),
          args: node.arguments.length
            ? node.arguments.map(arg => makeViewArgument(arg, key, authored))
            : EMPTY,
          resolve: oldField?.resolve ?? (authored ? undefined : introspectionField(node.name)),
          subscribe: oldField?.subscribe,
        },
        node,
        authored,
        oldField?.astNode,
      );
    }
    return result;
  }

  function interfaces(names: readonly string[]) {
    return names.map(type).filter(isInterfaceType);
  }

  function type(name: string): GraphQLNamedType | undefined {
    const existing = types.get(name);
    if (existing) return existing;

    const node = schema.types.get(name);
    if (!node) return undefined;
    if (shared && name.startsWith('__')) {
      sharedIntrospectionType ??= createViews(foundation, undefined, false).type;
      const builtin = sharedIntrospectionType(name);
      if (builtin) return builtin;
    }
    const old = previous?.get(name);
    const common = { name, description: node.description?.value, extensions: old?.extensions };
    const authored = !name.startsWith('__') || !isImplicit(schema, node);
    let view: GraphQLNamedType;
    switch (node.kind) {
      case Kind.ScalarType: {
        const standard = specifiedScalars.get(name);
        if (standard && !node.directives.length && isImplicit(schema, node)) return standard;
        const scalar = old ?? standard;
        view = new GraphQLScalarType(
          config(
            {
              ...common,
              specifiedByURL: stringArgument(
                node.directives.find(item => item.name === 'specifiedBy'),
                'url',
              ),
              coerceOutputValue: scalar?.coerceOutputValue,
              coerceInputValue: scalar?.coerceInputValue,
              coerceInputLiteral: scalar?.coerceInputLiteral,
              parseLiteral: scalar?.parseLiteral,
              valueToLiteral: scalar?.valueToLiteral,
            },
            name,
          ),
        );
        break;
      }
      case Kind.ObjectType:
        view = new GraphQLObjectType(
          config(
            {
              ...common,
              interfaces: () => interfaces(node.interfaces),
              fields: viewFields(() => fields(node.fields, name, authored)),
              isTypeOf: old?.isTypeOf,
            },
            name,
          ),
        );
        break;
      case Kind.InterfaceType:
        view = new GraphQLInterfaceType(
          config(
            {
              ...common,
              interfaces: () => interfaces(node.interfaces),
              fields: viewFields(() => fields(node.fields, name, authored)),
              resolveType: old?.resolveType,
            },
            name,
          ),
        );
        break;
      case Kind.UnionType:
        view = new GraphQLUnionType(
          config(
            {
              ...common,
              types: () => node.members.map(type).filter(isObjectType),
              resolveType: old?.resolveType,
            },
            name,
          ),
        );
        break;
      case Kind.EnumType:
        view = new GraphQLEnumType(
          config(
            {
              ...common,
              values: viewFields(() => {
                const result: Record<string, GraphQLEnumValue> = Object.create(null);
                for (const value of node.values) {
                  const entry = previous?.get(name + '.' + value.name);
                  result[value.name] = member(
                    {
                      name: value.name,
                      value: entry?.value === undefined ? value.name : entry.value,
                      description: value.description?.value,
                      deprecationReason: deprecation(value),
                      extensions: entry?.extensions ?? Object.create(null),
                    },
                    value,
                    authored,
                    entry?.astNode,
                  );
                }
                return result;
              }),
            },
            name,
          ),
        );
        break;
      case Kind.InputObjectType:
        view = new GraphQLInputObjectType(
          config(
            {
              ...common,
              isOneOf: node.isOneOf,
              fields: viewFields(() => inputs(node.fields, name, authored)),
            },
            name,
          ),
        );
        break;
    }
    types.set(name, view);
    return view;
  }

  function makeDirective(node: Directive): GraphQLDirective {
    const old = previous?.get('@' + node.name);
    const implicit = isImplicit(schema, node);
    const standard =
      implicit &&
      !node.directives.length &&
      specifiedDirectives.find(item => item.name === node.name);
    if (
      standard &&
      standard.args.every(arg => {
        const named = getNamedType(arg.type);
        return type(named.name) === named;
      })
    ) {
      return standard;
    }
    return new GraphQLDirective(
      config(
        {
          name: node.name,
          description: node.description?.value,
          locations: node.locations as readonly DirectiveLocation[],
          isRepeatable: node.repeatable,
          deprecationReason: deprecation(node),
          extensions: old?.extensions,
          args: viewFields(() => inputs(node.arguments, '@' + node.name, !implicit)),
        },
        '@' + node.name,
      ),
    );
  }

  function directive(name: string) {
    let result = directives.get(name);
    if (!result) {
      const node = schema.directives.get(name);
      if (!node) return undefined;
      result = makeDirective(node);
      directives.set(name, result);
    }
    return result;
  }

  function materializeOwner(key: string) {
    const owner = key.slice(0, key.indexOf('.'));
    if (owner.startsWith('@')) void directive(owner.slice(1))?.args;
    else {
      const parent = type(owner);
      if (isInputObjectType(parent) || isObjectType(parent) || isInterfaceType(parent)) {
        parent.getFields();
      }
    }
  }

  function includeClearedInputs() {
    // NOTE(@kitten): A copy can receive an input edit before its argument views have been read.
    if (inheritedInputs) {
      for (const [key, binding] of inheritedInputs) {
        if (binding.cachedFallback === undefined) continue;
        materializeOwner(key);
      }
      inheritedInputs = undefined;
    }
    if (clearedInputs) {
      for (const [key, argument] of clearedInputs) changedDefaults!.set(key, argument);
    }
  }

  const views = config(
    {
      bindings: () => bindings(types.values(), directives.values(), undefined, previous),
      changes: () => changedDefaults,
      retryRejected() {
        if (previous) {
          for (const [key, binding] of previous) if (binding.default) materializeOwner(key);
        }
      },
      revision: () => editRevision,
      applied: (revision: number) => {
        // NOTE(@kitten): A callback may have replaced a default already visited by projection.
        if (revision !== editRevision) return false;
        for (const [key, argument] of changedDefaults!) {
          if (argument.default) continue;
          const binding = editedBindings.get(argument)!;
          if (clearedInputs?.has(key)) {
            editedBindings.set(argument, { ...binding, cachedFallback: argument.defaultValue });
          } else binding.defaultValue = argument.defaultValue;
        }
        changedDefaults = undefined;
        return true;
      },
      type,
      directive,
      directives: () =>
        (directiveList ??= [...schema.directives.keys()].map(name => directive(name)!)),
      description: schema.description,
    },
    '',
  );
  return views as typeof views & Pick<GraphQLSchemaConfig, 'astNode' | 'extensionASTNodes'>;
}
