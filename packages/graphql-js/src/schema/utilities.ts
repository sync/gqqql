import { Kind, type FieldDefinition, type TypeSystemDefinition } from '@gqqql/ast';
import { sharedArray } from '@gqqql/ast/internal';
import { rebuildSchema } from './programmatic';
import { toNativeSchema, wrapExtendedSchema, type GraphQLSchema } from './schema';
import type { IntrospectionOptions } from './index';

function byName<T extends { readonly name: string }>(first: T, second: T): number {
  return compare(first.name, second.name);
}

function byDefinition(first: TypeSystemDefinition, second: TypeSystemDefinition): number {
  return compare(
    first.kind === Kind.Schema ? '' : first.name,
    second.kind === Kind.Schema ? '' : second.name,
  );
}

function compare(first: string, second: string): number {
  return first < second ? -1 : first > second ? 1 : 0;
}

function ordered<T>(
  items: readonly T[],
  order: (a: T, b: T) => number,
  project?: (item: T) => T,
): readonly T[] {
  let copy: T[] | undefined;
  for (let i = 1; i < items.length; i++) {
    if (order(items[i - 1], items[i]) > 0) {
      copy = [...items].sort(order);
      break;
    }
  }
  if (project) {
    const sorted = copy ?? items;
    for (let i = 0; i < sorted.length; i++) {
      const next = project(sorted[i]);
      if (next !== sorted[i]) (copy ??= [...items])[i] = next;
    }
  }
  return copy ?? items;
}

function sortField(field: FieldDefinition): FieldDefinition {
  const args = ordered(field.arguments, byName);
  return args === field.arguments ? field : { ...field, arguments: args };
}

function sortDefinition(node: TypeSystemDefinition): TypeSystemDefinition {
  switch (node.kind) {
    case Kind.ObjectType:
    case Kind.InterfaceType: {
      const interfaces = ordered(node.interfaces, compare);
      const fields = ordered(node.fields, byName, sortField);
      return interfaces === node.interfaces && fields === node.fields
        ? node
        : { ...node, interfaces, fields };
    }
    case Kind.InputObjectType: {
      const fields = ordered(node.fields, byName);
      return fields === node.fields ? node : { ...node, fields };
    }
    case Kind.EnumType: {
      const values = ordered(node.values, byName);
      return values === node.values ? node : { ...node, values };
    }
    case Kind.UnionType: {
      const members = ordered(node.members, compare);
      return members === node.members ? node : { ...node, members };
    }
    case Kind.DirectiveDefinition: {
      const locations = ordered(node.locations, compare);
      const args = ordered(node.arguments, byName);
      if (locations === node.locations && args === node.arguments) return node;
      return {
        ...node,
        locations: locations === node.locations ? locations : sharedArray(locations),
        arguments: args,
      };
    }
    default:
      return node;
  }
}

/** Returns a schema with types and their members sorted by name. */
export function lexicographicSortSchema(schema: GraphQLSchema): GraphQLSchema {
  const sorted = rebuildSchema(
    toNativeSchema(schema),
    nodes => ordered(nodes, byDefinition, sortDefinition),
    compare,
  );
  return wrapExtendedSchema(sorted, schema);
}

/** Builds an introspection query with the requested optional fields. */
export function getIntrospectionQuery(options: IntrospectionOptions = {}): string {
  const description = options.descriptions === false ? '' : 'description';
  const inputDeprecated = options.inputValueDeprecation ? '(includeDeprecated: true)' : '';
  const directiveDeprecated = options.directiveDeprecation ? '(includeDeprecated: true)' : '';
  let typeRef = 'kind name';
  for (let depth = 0; depth < 9; depth++) typeRef = `kind name ofType { ${typeRef} }`;
  return `
    query IntrospectionQuery {
      __schema {
        ${options.schemaDescription ? description : ''}
        queryType { name }
        mutationType { name }
        subscriptionType { name }
        types { ...FullType }
        directives${directiveDeprecated} {
          name ${description} ${options.directiveIsRepeatable ? 'isRepeatable' : ''}
          ${options.directiveDeprecation ? 'isDeprecated deprecationReason' : ''}
          locations args${inputDeprecated} { ...InputValue }
        }
      }
    }
    fragment FullType on __Type {
      kind name ${description} ${options.specifiedByUrl ? 'specifiedByURL' : ''} ${options.oneOf ? 'isOneOf' : ''}
      fields(includeDeprecated: true) {
        name ${description} args${inputDeprecated} { ...InputValue }
        type { ...TypeRef } isDeprecated deprecationReason
      }
      inputFields${inputDeprecated} { ...InputValue }
      interfaces { ...TypeRef }
      enumValues(includeDeprecated: true) { name ${description} isDeprecated deprecationReason }
      possibleTypes { ...TypeRef }
    }
    fragment InputValue on __InputValue {
      name ${description} type { ...TypeRef } defaultValue
      ${options.inputValueDeprecation ? 'isDeprecated deprecationReason' : ''}
    }
    fragment TypeRef on __Type { ${typeRef} }
  `;
}
