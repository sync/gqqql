import { Kind, type Value } from '@gqqql/ast';
import { print } from './index';
import { printString } from './strings';

export { projectedScalar } from './projection';

// @ref LLP 0008#custom-scalar-literals
export function printValuePrefix(literal: Value, limit: number): string {
  let text = '';
  function append(part: string): void {
    text += part.slice(0, limit - text.length);
  }
  function write(node: Value): void {
    if (node.kind !== Kind.List && node.kind !== Kind.Object) {
      append(node.kind === Kind.String ? printString(node, '', limit - text.length) : print(node));
      return;
    }
    const object = node.kind === Kind.Object;
    append(object ? '{' : '[');
    const length = object ? node.fields.length : node.items.length;
    for (let i = 0; i < length && text.length < limit; i++) {
      if (i) append(', ');
      if (object && text.length < limit) {
        append(node.fields[i].name);
        append(': ');
      }
      if (text.length < limit) write(object ? node.fields[i].value : node.items[i]);
    }

    append(object ? '}' : ']');
  }
  write(literal);
  return text;
}
