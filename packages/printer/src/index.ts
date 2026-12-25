import { printableScalar } from './projection';
import { printString } from './strings';
import { Kind } from '@gqqql/ast';
import type {
  Argument,
  Directive,
  Document,
  EnumValueDefinition,
  ExecutableDefinition,
  Field,
  FieldDefinition,
  InputValueDefinition,
  Node,
  ObjectField,
  Operation,
  SelectionSet,
  StringValue,
  TypeRef,
  TypeSystemDefinition,
} from '@gqqql/ast';

/** Renders a native AST node as GraphQL source text. */
export function print(node: Node): string {
  return render(node, '');
}

type Renderer<T> = (node: T, indent: string) => string;

function join<T>(
  nodes: readonly T[],
  separator: string,
  indent: string,
  write: Renderer<T>,
): string {
  if (!nodes.length) return '';
  let text = write(nodes[0], indent);
  for (let i = 1; i < nodes.length; i++) text += separator + write(nodes[i], indent);
  return text;
}

function renderField(node: Field, indent: string): string {
  let text = node.alias === null ? node.name : node.alias + ': ' + node.name;
  text += parens(node.arguments, indent, renderArgument) + directives(node.directives, indent);
  if (node.selectionSet !== null) text += ' ' + renderSelections(node.selectionSet, indent);
  return text;
}

function renderSelections(node: SelectionSet, indent: string): string {
  const { selections } = node;
  if (!selections.length) return '{}';

  const inner = indent + '  ';
  const separator = '\n' + inner;
  let text = '{';
  for (let i = 0; i < selections.length; i++) {
    const selection = selections[i];
    text +=
      separator +
      (selection.kind === Kind.Field ? renderField(selection, inner) : render(selection, inner));
  }

  return text + '\n' + indent + '}';
}

function parens<T>(nodes: readonly T[], indent: string, write: Renderer<T>): string {
  return nodes.length ? '(' + join(nodes, ', ', indent, write) + ')' : '';
}

function body<T>(nodes: readonly T[], indent: string, write: Renderer<T>): string {
  if (!nodes.length) return '';
  const inner = indent + '  ';
  return ' {\n' + inner + join(nodes, '\n' + inner, inner, write) + '\n' + indent + '}';
}

function renderArgument(node: Argument | ObjectField, indent: string): string {
  return node.name + ': ' + render(node.value, indent);
}

function renderDirective(node: Directive, indent: string): string {
  return '@' + node.name + parens(node.arguments, indent, renderArgument);
}

function directives(nodes: readonly Directive[], indent: string): string {
  let text = '';
  for (let i = 0; i < nodes.length; i++) text += ' ' + renderDirective(nodes[i], indent);
  return text;
}

function description(node: StringValue | null, indent: string): string {
  return node ? printString(node, indent) + '\n' + indent : '';
}

function defaultValue(node: Node | null, indent: string): string {
  return node ? ' = ' + render(node, indent) : '';
}

function renderType(node: TypeRef): string {
  if (node.kind === Kind.NamedType) return node.name;
  let lists = 0,
    suffix = '';
  do {
    if (node.kind === Kind.ListType) {
      lists++;
      suffix = ']' + suffix;
    } else suffix = '!' + suffix;
    node = node.type;
  } while (node.kind !== Kind.NamedType);
  return '['.repeat(lists) + node.name + suffix;
}

function renderFieldDefinition(node: FieldDefinition, indent: string): string {
  return (
    description(node.description, indent) +
    node.name +
    parens(node.arguments, indent, renderInputValue) +
    ': ' +
    renderType(node.type) +
    directives(node.directives, indent)
  );
}

function renderInputValue(node: InputValueDefinition, indent: string): string {
  return (
    description(node.description, indent) +
    node.name +
    ': ' +
    renderType(node.type) +
    defaultValue(node.defaultValue, indent) +
    directives(node.directives, indent)
  );
}

function renderEnumValue(node: EnumValueDefinition, indent: string): string {
  return description(node.description, indent) + node.name + directives(node.directives, indent);
}

function needsExplicitQuery(
  node: ExecutableDefinition | TypeSystemDefinition | undefined,
): boolean {
  switch (node?.kind) {
    case Kind.Schema:
      return !node.operations.length;
    case Kind.ObjectType:
    case Kind.InterfaceType:
    case Kind.InputObjectType:
      return !node.fields.length;
    case Kind.EnumType:
      return !node.values.length;
    default:
      return false;
  }
}

function renderDocument(
  document: Document<ExecutableDefinition | TypeSystemDefinition>,
  indent: string,
): string {
  const definitions = document.definitions;
  let text = '';
  for (let i = 0; i < definitions.length; i++) {
    if (i) text += '\n\n';
    const definition = definitions[i];
    text +=
      definition.kind === Kind.Operation && needsExplicitQuery(definitions[i - 1])
        ? renderOperation(definition, indent, true)
        : render(definition, indent);
  }
  return text;
}

function renderOperation(node: Operation, indent: string, explicit = false): string {
  if (
    !explicit &&
    node.operation === 'query' &&
    node.name === null &&
    node.description === null &&
    !node.variables.length &&
    !node.directives.length
  ) {
    return renderSelections(node.selectionSet, indent);
  }
  return (
    description(node.description, indent) +
    node.operation +
    (node.name === null ? '' : ' ' + node.name) +
    parens(node.variables, indent, render) +
    directives(node.directives, indent) +
    ' ' +
    renderSelections(node.selectionSet, indent)
  );
}

function render(node: Node, indent: string): string {
  switch (node.kind) {
    case Kind.Document:
      return renderDocument(node, indent);
    case Kind.SchemaDocument:
      return join(node.definitions, '\n\n', indent, render);
    case Kind.Operation:
      return renderOperation(node, indent);
    case Kind.Fragment:
      return (
        description(node.description, indent) +
        'fragment ' +
        node.name +
        parens(node.variables, indent, render) +
        ' on ' +
        node.typeCondition +
        directives(node.directives, indent) +
        ' ' +
        renderSelections(node.selectionSet, indent)
      );
    case Kind.VariableDefinition:
      return (
        description(node.description, indent) +
        '$' +
        node.name +
        ': ' +
        renderType(node.type) +
        defaultValue(node.defaultValue, indent) +
        directives(node.directives, indent)
      );
    case Kind.SelectionSet:
      return renderSelections(node, indent);
    case Kind.Field:
      return renderField(node, indent);
    case Kind.FragmentSpread:
      return (
        '...' +
        node.name +
        parens(node.arguments, indent, renderArgument) +
        directives(node.directives, indent)
      );
    case Kind.InlineFragment:
      return (
        '...' +
        (node.typeCondition === null ? '' : ' on ' + node.typeCondition) +
        directives(node.directives, indent) +
        ' ' +
        renderSelections(node.selectionSet, indent)
      );
    case Kind.Argument:
    case Kind.ObjectField:
      return renderArgument(node, indent);
    case Kind.Directive:
      return renderDirective(node, indent);
    case Kind.Variable:
      return '$' + node.name;
    case Kind.Int: {
      if (node.value !== '-0') return node.value;
      const printed = printableScalar(node);
      return printed ? render(printed, indent) : node.value;
    }
    case Kind.Float:
    case Kind.Enum:
      return node.value;
    case Kind.String: {
      if (node.value !== '') return printString(node, indent);
      const printed = printableScalar(node);
      return printed ? render(printed, indent) : printString(node, indent);
    }
    case Kind.Boolean:
      return String(node.value);
    case Kind.Null:
      return 'null';
    case Kind.List:
    case Kind.Object: {
      let text = '';
      const stack: { items: readonly Node[]; index: number; close: string }[] = [];
      for (;;) {
        if (node.kind === Kind.ObjectField) {
          text += node.name + ': ';
          node = node.value;
        }
        if (node.kind === Kind.List || node.kind === Kind.Object) {
          text += node.kind === Kind.List ? '[' : '{';
          stack.push(
            node.kind === Kind.List
              ? { items: node.items, index: 0, close: ']' }
              : { items: node.fields, index: 0, close: '}' },
          );
        } else text += render(node, indent);
        while (stack.length) {
          const top = stack[stack.length - 1];
          if (top.index < top.items.length) {
            if (top.index) text += ', ';
            node = top.items[top.index++];
            break;
          }
          text += top.close;
          stack.pop();
        }
        if (!stack.length) return text;
      }
    }
    case Kind.TypeCoordinate:
      return node.name;
    case Kind.NamedType:
    case Kind.ListType:
    case Kind.NonNullType:
      return renderType(node);
    case Kind.MemberCoordinate:
      return node.type + '.' + node.member;
    case Kind.ArgumentCoordinate:
      return node.type + '.' + node.member + '(' + node.argument + ':)';
    case Kind.DirectiveCoordinate:
      return '@' + node.name;
    case Kind.DirectiveArgumentCoordinate:
      return '@' + node.name + '(' + node.argument + ':)';
    case Kind.Schema:
      return (
        description(node.description, indent) +
        (node.extension ? 'extend ' : '') +
        'schema' +
        directives(node.directives, indent) +
        (!node.extension && !node.operations.length ? ' {}' : body(node.operations, indent, render))
      );
    case Kind.RootOperation:
      return node.operation + ': ' + node.type;
    case Kind.ScalarType:
    case Kind.ObjectType:
    case Kind.InterfaceType:
    case Kind.UnionType:
    case Kind.EnumType:
    case Kind.InputObjectType: {
      const prefix = description(node.description, indent) + (node.extension ? 'extend ' : '');
      const suffix = directives(node.directives, indent);
      switch (node.kind) {
        case Kind.ScalarType:
          return prefix + 'scalar ' + node.name + suffix;
        case Kind.ObjectType:
        case Kind.InterfaceType:
          return (
            prefix +
            (node.kind === Kind.ObjectType ? 'type ' : 'interface ') +
            node.name +
            (node.interfaces.length ? ' implements ' + node.interfaces.join(' & ') : '') +
            suffix +
            body(node.fields, indent, renderFieldDefinition)
          );
        case Kind.UnionType:
          return (
            prefix +
            'union ' +
            node.name +
            suffix +
            (node.members.length ? ' = ' + node.members.join(' | ') : '')
          );
        case Kind.EnumType:
          return prefix + 'enum ' + node.name + suffix + body(node.values, indent, renderEnumValue);
        case Kind.InputObjectType:
          return (
            prefix + 'input ' + node.name + suffix + body(node.fields, indent, renderInputValue)
          );
      }
    }
    case Kind.FieldDefinition:
      return renderFieldDefinition(node, indent);
    case Kind.InputValueDefinition:
      return renderInputValue(node, indent);
    case Kind.EnumValueDefinition:
      return renderEnumValue(node, indent);
    case Kind.DirectiveDefinition: {
      const name = 'directive @' + node.name;
      if (node.extension) return 'extend ' + name + directives(node.directives, indent);
      return (
        description(node.description, indent) +
        name +
        parens(node.arguments, indent, renderInputValue) +
        directives(node.directives, indent) +
        (node.repeatable ? ' repeatable' : '') +
        ' on ' +
        node.locations.join(' | ')
      );
    }
  }
}
