// @ref LLP 0010#overlapping-fragments
// @ref LLP 0021#generate-the-domain
import type { OverlapGate } from './overlap-cases';

const leaves = {
  Query: ['quick', 'slow', 'late', 'broken'],
  Item: ['id', 'slow', 'late', 'faulty', 'broken', 'fatal'],
  Box: ['id', 'quick', 'slow', 'late', 'broken'],
} as const;
const objects = {
  Query: [
    ['item', 'Item'],
    ['items', 'Item'],
    ['none', 'Item'],
  ],
  Item: [
    ['box', 'Box'],
    ['items', 'Item'],
    ['none', 'Item'],
  ],
  Box: [],
} as const;
type OverlapType = keyof typeof leaves;

export interface GeneratedOverlap {
  readonly source: string;
  readonly gates: readonly OverlapGate[];
}

export function generateOverlap(seed: number): GeneratedOverlap {
  let state = seed >>> 0 || 1;
  let labels = 0;
  let budget = 28;
  function below(limit: number): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) % limit;
  }

  const failures = below(3) > 0;
  function field(type: OverlapType, depth: number): string {
    const nested = objects[type];
    if (depth > 0 && nested.length && below(5) < 3) {
      const [name, target] = nested[below(8) ? below(2) : below(nested.length)];
      return `${name} { ${selections(target, depth - 1)} }`;
    }
    const names = leaves[type].filter(name => failures || !/broken|fatal|faulty/.test(name));
    return names[below(below(3) ? Math.min(3, names.length) : names.length)];
  }

  function fragment(type: OverlapType, depth: number): string {
    return `... @defer(label: "D${labels++}") { ${field(type, 0)} ${selections(type, depth)} }`;
  }

  function selections(type: OverlapType, depth: number): string {
    const parts: string[] = [];
    for (let count = 1 + below(3); count >= 0; count--) {
      if (budget-- <= 0 && parts.length) break;
      const kind = below(8);
      if (depth > 0 && kind < 3) {
        parts.push(fragment(type, depth - 1));
      } else if (depth > 0 && kind === 3) {
        parts.push(`... { ${selections(type, depth - 1)} }`);
      } else parts.push(field(type, depth));
    }
    return parts.join(' ');
  }

  const deferred = Array.from({ length: 2 + below(2) }, () => fragment('Query', 4));
  const gates: OverlapGate[] = ['slow', 'late', 'faulty', 'broken', 'fatal'];
  for (let i = gates.length - 1; i > 0; i--) {
    const j = below(i + 1);
    [gates[i], gates[j]] = [gates[j], gates[i]];
  }
  const eager = below(2) ? 'quick' : 'item { id }';
  return { source: `{ ${eager} ${deferred.join(' ')} }`, gates };
}
