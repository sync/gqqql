// @ref LLP 0010#overlapping-fragments
import type { IncrementalPath } from '@gqqql/execution';

export const overlapSchema = `
  type Query {
    item: Item
    items: [Item!]
    none: Item
    quick: String
    slow: String
    late: String
    broken: String!
    fatal: String!
  }
  type Item {
    id: String!
    box: Box
    items: [Item!]
    none: Item
    slow: String
    late: String
    faulty: String
    broken: String!
    fatal: String!
  }
  type Box {
    id: String!
    quick: String
    slow: String
    late: String
    broken: String!
    fatal: String!
  }
`;

export type OverlapGate = 'slow' | 'late' | 'broken' | 'fatal' | 'faulty';

export type OverlapOutcome = 'delivered' | readonly IncrementalPath[];

export interface OverlapStage {
  readonly release?: OverlapGate;
  readonly data: unknown;
  readonly pending?: Readonly<Record<string, IncrementalPath>>;
  readonly completed?: Readonly<Record<string, OverlapOutcome>>;
  readonly errors?: readonly IncrementalPath[];
}

export interface OverlapCase {
  readonly name: string;
  readonly source: string;
  readonly initial: OverlapStage;
  readonly stages: readonly OverlapStage[];
}

export interface OverlapRoot {
  readonly root: Record<string, unknown>;
  readonly calls: Map<string, number>;
  release(gate: OverlapGate): void;
}

export function overlapRoot(): OverlapRoot {
  const calls = new Map<string, number>();
  const gates = new Map<OverlapGate, { readonly promise: Promise<void>; open(): void }>();
  function gate(name: OverlapGate) {
    let entry = gates.get(name);
    if (!entry) {
      let open!: () => void;
      const promise = new Promise<void>(resolve => {
        open = resolve;
      });
      gates.set(name, (entry = { promise, open }));
    }
    return entry;
  }

  function object(path: string, fields: Record<string, () => unknown>): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(fields).map(([name, read]) => {
        const key = path ? `${path}.${name}` : name;
        return [
          name,
          () => {
            calls.set(key, (calls.get(key) ?? 0) + 1);
            return read();
          },
        ];
      }),
    );
  }

  const reject = (name: OverlapGate) => () =>
    gate(name).promise.then(() => {
      throw new Error(name);
    });
  const settle = (name: OverlapGate) => () => gate(name).promise.then(() => name);
  const box = (path: string) =>
    object(path, {
      id: () => 'box',
      quick: () => 'quick',
      slow: settle('slow'),
      late: settle('late'),
      broken: reject('broken'),
      fatal: reject('fatal'),
    });
  const item = (path: string, id: string, depth: number): Record<string, unknown> =>
    object(path, {
      id: () => id,
      box: () => box(`${path}.box`),
      items: () => (depth ? items(`${path}.items`, depth - 1) : []),
      none: () => null,
      slow: settle('slow'),
      late: settle('late'),
      faulty: reject('faulty'),
      broken: reject('broken'),
      fatal: reject('fatal'),
    });
  const items = (path: string, depth: number) =>
    ['a', 'b'].map((id, index) => item(`${path}.${index}`, id, depth));
  return {
    calls,
    release: name => gate(name).open(),
    root: object('', {
      item: () => item('item', 'item', 2),
      items: () => items('items', 1),
      none: () => null,
      quick: () => 'quick',
      slow: settle('slow'),
      late: settle('late'),
      broken: reject('broken'),
      fatal: reject('fatal'),
    }),
  };
}

const root: IncrementalPath = [];

export const overlapCases: readonly OverlapCase[] = [
  {
    name: 'leaf shared with the parent',
    source: '{ item { id ... @defer(label: "F") { id slow } } }',
    initial: { data: { item: { id: 'item' } }, pending: { F: ['item'] } },
    stages: [
      {
        release: 'slow',
        data: { item: { id: 'item', slow: 'slow' } },
        completed: { F: 'delivered' },
      },
    ],
  },
  {
    name: 'object shared with the parent',
    source: '{ item { box { id } ... @defer(label: "F") { box { id quick slow } } } }',
    initial: { data: { item: { box: { id: 'box' } } }, pending: { F: ['item'] } },
    stages: [
      {
        release: 'slow',
        data: { item: { box: { id: 'box', quick: 'quick', slow: 'slow' } } },
        completed: { F: 'delivered' },
      },
    ],
  },
  {
    name: 'slow field shared with the parent',
    source: '{ slow ... @defer(label: "F") { slow quick } }',
    initial: { release: 'slow', data: { slow: 'slow' }, pending: { F: root } },
    stages: [{ data: { slow: 'slow', quick: 'quick' }, completed: { F: 'delivered' } }],
  },
  {
    name: 'fragment covered by its parent',
    source: '{ item { id } ... @defer(label: "F") { item { id } } }',
    initial: { data: { item: { id: 'item' } } },
    stages: [],
  },
  {
    name: 'fragment spread both deferred and directly',
    source: '{ ...Shared @defer(label: "F") ...Shared } fragment Shared on Query { quick }',
    initial: { data: { quick: 'quick' } },
    stages: [],
  },
  {
    name: 'siblings, the first finishing first',
    source: `{
      ... @defer(label: "F") { quick item { id slow } }
      ... @defer(label: "G") { quick item { id late } }
    }`,
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      {
        release: 'slow',
        data: { quick: 'quick', item: { id: 'item', slow: 'slow' } },
        completed: { F: 'delivered' },
      },
      {
        release: 'late',
        data: { quick: 'quick', item: { id: 'item', slow: 'slow', late: 'late' } },
        completed: { G: 'delivered' },
      },
    ],
  },
  {
    name: 'siblings, the second finishing first',
    source: `{
      ... @defer(label: "F") { quick item { id slow } }
      ... @defer(label: "G") { quick item { id late } }
    }`,
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      {
        release: 'late',
        data: { quick: 'quick', item: { id: 'item', late: 'late' } },
        completed: { G: 'delivered' },
      },
      {
        release: 'slow',
        data: { quick: 'quick', item: { id: 'item', late: 'late', slow: 'slow' } },
        completed: { F: 'delivered' },
      },
    ],
  },
  {
    name: 'identical siblings on one slow field',
    source: '{ ... @defer(label: "F") { slow } ... @defer(label: "G") { slow } }',
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      {
        release: 'slow',
        data: { slow: 'slow' },
        completed: { F: 'delivered', G: 'delivered' },
      },
    ],
  },
  {
    name: 'shared slow field beside an own slower field',
    source: '{ ... @defer(label: "F") { slow } ... @defer(label: "G") { slow late } }',
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      { release: 'slow', data: { slow: 'slow' }, completed: { F: 'delivered' } },
      { release: 'late', data: { slow: 'slow', late: 'late' }, completed: { G: 'delivered' } },
    ],
  },
  {
    name: 'fragment that does not wait for a slow field it does not select',
    source: `{
      ... @defer(label: "F") { item { slow box { id } } }
      ... @defer(label: "G") { item { box { id quick } } }
    }`,
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      { data: { item: { box: { id: 'box', quick: 'quick' } } }, completed: { G: 'delivered' } },
      {
        release: 'slow',
        data: { item: { box: { id: 'box', quick: 'quick' }, slow: 'slow' } },
        completed: { F: 'delivered' },
      },
    ],
  },
  {
    name: 'nested fragment repeating its parent',
    source: `{
      ... @defer(label: "F") {
        quick item { id slow }
        ... @defer(label: "N") { quick item { id late } }
      }
    }`,
    initial: { data: {}, pending: { F: root } },
    stages: [
      {
        release: 'slow',
        data: { quick: 'quick', item: { id: 'item', slow: 'slow' } },
        pending: { N: root },
        completed: { F: 'delivered' },
      },
      {
        release: 'late',
        data: { quick: 'quick', item: { id: 'item', slow: 'slow', late: 'late' } },
        completed: { N: 'delivered' },
      },
    ],
  },
  {
    name: 'nested fragment inside one with nothing left to deliver',
    source: '{ quick ... @defer(label: "F") { quick ... @defer(label: "N") { slow } } }',
    initial: { data: { quick: 'quick' }, pending: { N: root } },
    stages: [
      { release: 'slow', data: { quick: 'quick', slow: 'slow' }, completed: { N: 'delivered' } },
    ],
  },
  {
    name: 'nested fragment sharing with an unrelated fragment',
    source: `{
      ... @defer(label: "F") { slow ... @defer(label: "N") { late } }
      ... @defer(label: "H") { late quick }
    }`,
    initial: { data: {}, pending: { F: root, H: root } },
    stages: [
      {
        release: 'slow',
        data: { slow: 'slow' },
        pending: { N: root },
        completed: { F: 'delivered' },
      },
      {
        release: 'late',
        data: { slow: 'slow', late: 'late', quick: 'quick' },
        completed: { N: 'delivered', H: 'delivered' },
      },
    ],
  },
  {
    name: 'nested fragment whose fields an unrelated fragment already delivered',
    source: `{
      ... @defer(label: "F") { slow ... @defer(label: "N") { quick } }
      ... @defer(label: "H") { quick }
    }`,
    initial: { data: {}, pending: { F: root, H: root } },
    stages: [
      { data: { quick: 'quick' }, completed: { H: 'delivered' } },
      { release: 'slow', data: { quick: 'quick', slow: 'slow' }, completed: { F: 'delivered' } },
    ],
  },
  {
    name: 'defers at several depths of one shared object',
    source: `{
      item { id }
      ... @defer(label: "F") { item { id box { id ... @defer(label: "N") { id quick slow } } } }
      ... @defer(label: "M") { item { box { late } } }
    }`,
    initial: { data: { item: { id: 'item' } }, pending: { F: root, M: root } },
    stages: [
      {
        data: { item: { id: 'item', box: { id: 'box' } } },
        pending: { N: ['item', 'box'] },
        completed: { F: 'delivered' },
      },
      {
        release: 'late',
        data: { item: { id: 'item', box: { id: 'box', late: 'late' } } },
        completed: { M: 'delivered' },
      },
      {
        release: 'slow',
        data: { item: { id: 'item', box: { id: 'box', late: 'late', quick: 'quick', slow: 'slow' } } },
        completed: { N: 'delivered' },
      },
    ],
  },
  {
    name: 'list shared with the parent',
    source: '{ items { id } ... @defer(label: "F") { items { id slow } } }',
    initial: { data: { items: [{ id: 'a' }, { id: 'b' }] }, pending: { F: root } },
    stages: [
      {
        release: 'slow',
        data: {
          items: [
            { id: 'a', slow: 'slow' },
            { id: 'b', slow: 'slow' },
          ],
        },
        completed: { F: 'delivered' },
      },
    ],
  },
  {
    name: 'list shared between siblings',
    source: `{
      ... @defer(label: "F") { items { id box { quick } } }
      ... @defer(label: "G") { items { id box { quick slow } items { id } } }
    }`,
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      {
        data: {
          items: [
            { id: 'a', box: { quick: 'quick' } },
            { id: 'b', box: { quick: 'quick' } },
          ],
        },
        completed: { F: 'delivered' },
      },
      {
        release: 'slow',
        data: {
          items: [
            { id: 'a', box: { quick: 'quick', slow: 'slow' }, items: [{ id: 'a' }, { id: 'b' }] },
            { id: 'b', box: { quick: 'quick', slow: 'slow' }, items: [{ id: 'a' }, { id: 'b' }] },
          ],
        },
        completed: { G: 'delivered' },
      },
    ],
  },
  {
    name: 'null object shared with the parent',
    source: '{ none { id } ... @defer(label: "F") { none { id slow } } }',
    initial: { data: { none: null } },
    stages: [],
  },
  {
    name: 'null object shared between siblings',
    source: '{ ... @defer(label: "F") { none { id } } ... @defer(label: "G") { none { slow } late } }',
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      { data: { none: null }, completed: { F: 'delivered' } },
      { release: 'late', data: { none: null, late: 'late' }, completed: { G: 'delivered' } },
    ],
  },
  {
    name: 'nullable field that fails and is shared',
    source: `{
      ... @defer(label: "F") { item { faulty } }
      ... @defer(label: "G") { item { faulty late } }
    }`,
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      {
        release: 'faulty',
        data: { item: { faulty: null } },
        completed: { F: 'delivered' },
        errors: [['item', 'faulty']],
      },
      { release: 'late', data: { item: { faulty: null, late: 'late' } }, completed: { G: 'delivered' } },
    ],
  },
  {
    name: 'non-null field that fails and is shared',
    source: '{ ... @defer(label: "F") { quick broken } ... @defer(label: "G") { late broken } }',
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      { release: 'broken', data: {}, completed: { F: [['broken']], G: [['broken']] } },
    ],
  },
  {
    name: 'fragment that fails inside an object its parent delivered',
    source: '{ item { id box { id } } ... @defer(label: "F") { item { box { broken } } } }',
    initial: { data: { item: { id: 'item', box: { id: 'box' } } }, pending: { F: root } },
    stages: [
      {
        release: 'broken',
        data: { item: { id: 'item', box: { id: 'box' } } },
        completed: { F: [['item', 'box', 'broken']] },
      },
    ],
  },
  {
    name: 'fragment that fails while the shared field is pending',
    source: '{ ... @defer(label: "F") { slow broken } ... @defer(label: "G") { slow quick } }',
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      { release: 'broken', data: {}, completed: { F: [['broken']] } },
      { release: 'slow', data: { slow: 'slow', quick: 'quick' }, completed: { G: 'delivered' } },
    ],
  },
  {
    name: 'both fragments fail while the shared field is pending',
    source: '{ ... @defer(label: "F") { slow broken } ... @defer(label: "G") { slow fatal } }',
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      { release: 'broken', data: {}, completed: { F: [['broken']] } },
      { release: 'fatal', data: {}, completed: { G: [['fatal']] } },
    ],
  },
  {
    name: 'both fragments fail inside a shared object',
    source: `{
      ... @defer(label: "F") { item { slow broken } }
      ... @defer(label: "G") { item { slow fatal } }
    }`,
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      { release: 'broken', data: {} },
      { release: 'fatal', data: {} },
      {
        release: 'slow',
        data: {},
        completed: { F: [['item', 'broken']], G: [['item', 'fatal']] },
      },
    ],
  },
  {
    name: 'fragment that fails in a shared object',
    source: `{
      ... @defer(label: "F") { item { id box { quick broken } } }
      ... @defer(label: "G") { item { id box { quick slow } } }
    }`,
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      { release: 'broken', data: {}, completed: { F: [['item', 'box', 'broken']] } },
      {
        release: 'slow',
        data: { item: { id: 'item', box: { quick: 'quick', slow: 'slow' } } },
        completed: { G: 'delivered' },
      },
    ],
  },
  {
    name: 'fragment that fails in a shared list',
    source: `{
      items { id }
      ... @defer(label: "F") { items { broken } }
      ... @defer(label: "G") { items { slow } }
    }`,
    initial: { data: { items: [{ id: 'a' }, { id: 'b' }] }, pending: { F: root, G: root } },
    stages: [
      {
        release: 'broken',
        data: { items: [{ id: 'a' }, { id: 'b' }] },
        completed: { F: [['items', 0, 'broken']] },
      },
      {
        release: 'slow',
        data: {
          items: [
            { id: 'a', slow: 'slow' },
            { id: 'b', slow: 'slow' },
          ],
        },
        completed: { G: 'delivered' },
      },
    ],
  },
  {
    name: 'nested fragment of a failed fragment',
    source: `{
      ... @defer(label: "F") { quick broken ... @defer(label: "N") { slow late } }
      ... @defer(label: "G") { slow }
    }`,
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      { release: 'broken', data: {}, completed: { F: [['broken']] } },
      { release: 'slow', data: { slow: 'slow' }, completed: { G: 'delivered' } },
    ],
  },
  {
    name: 'nested fragment that two siblings reach through one named fragment',
    source: `{
      ... @defer(label: "F") { item { ...Shared } }
      ... @defer(label: "G") { item { ...Shared } }
    }
    fragment Shared on Item { id ... @defer(label: "N") { slow } }`,
    initial: { data: {}, pending: { F: root, G: root } },
    stages: [
      {
        data: { item: { id: 'item' } },
        pending: { N: ['item'], 'N#2': ['item'] },
        completed: { F: 'delivered', G: 'delivered' },
      },
      {
        release: 'slow',
        data: { item: { id: 'item', slow: 'slow' } },
        completed: { N: 'delivered', 'N#2': 'delivered' },
      },
    ],
  },
  {
    name: 'nested fragment that a fragment and its parent reach through one named fragment',
    source: `{
      item { ...Shared }
      ... @defer(label: "F") { item { ...Shared late } }
    }
    fragment Shared on Item { id ... @defer(label: "N") { slow } }`,
    initial: { data: { item: { id: 'item' } }, pending: { F: root, N: ['item'] } },
    stages: [
      {
        release: 'late',
        data: { item: { id: 'item', late: 'late' } },
        completed: { F: 'delivered' },
      },
      {
        release: 'slow',
        data: { item: { id: 'item', late: 'late', slow: 'slow' } },
        completed: { N: 'delivered' },
      },
    ],
  },
  {
    name: 'siblings that share nothing, one failing',
    source: '{ item { id ... @defer(label: "F") { broken } ... @defer(label: "G") { slow } } }',
    initial: { data: { item: { id: 'item' } }, pending: { F: ['item'], G: ['item'] } },
    stages: [
      { release: 'broken', data: { item: { id: 'item' } }, completed: { F: [['item', 'broken']] } },
      { release: 'slow', data: { item: { id: 'item', slow: 'slow' } }, completed: { G: 'delivered' } },
    ],
  },
];
