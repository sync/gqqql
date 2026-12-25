// @ref LLP 0010#overlapping-fragments
import assert from 'node:assert/strict';
import type { IncrementalPath } from '@gqqql/execution';

import type { OverlapGate, OverlapOutcome, OverlapRoot, OverlapStage } from './overlap-cases';

interface DeliveryError {
  readonly message: string;
  readonly path?: IncrementalPath;
}

export interface OverlapPayload {
  readonly data?: unknown;
  readonly errors?: readonly DeliveryError[];
  readonly hasNext?: boolean;
  readonly pending?: readonly { id: string; path: IncrementalPath; label?: string }[];
  readonly incremental?: readonly {
    readonly id: string;
    readonly subPath?: IncrementalPath;
    readonly data?: unknown;
    readonly errors?: readonly DeliveryError[];
  }[];
  readonly completed?: readonly { id: string; errors?: readonly DeliveryError[] }[];
}

export interface OverlapDelivery {
  readonly initialResult: OverlapPayload;
  readonly subsequentResults?: AsyncIterator<OverlapPayload>;
}

export interface OverlapObservation {
  readonly initial: OverlapStage;
  readonly stages: readonly OverlapStage[];
  readonly calls: ReadonlyMap<string, number>;
}

function copy(value: unknown): any {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function merge(target: any, patch: any): void {
  for (const [key, value] of Object.entries(patch)) {
    if (key in target) {
      const known = target[key];
      assert.ok(known && value && typeof known === 'object', `${key} is delivered once`);
      merge(known, value);
    } else target[key] = value;
  }
}

function holds(value: any, [key, ...rest]: readonly string[]): boolean {
  if (value === null || key === undefined) return value !== undefined;
  if (Array.isArray(value)) return value.every(item => holds(item, [key, ...rest]));
  return key in value && holds(value[key], rest);
}

function delivered(value: any, keys: readonly string[]): string[] {
  if (value === null || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(item => delivered(item, keys));
  return Object.entries(value).flatMap(([key, child]) => {
    const path = [...keys, key];
    return [path.join('.'), ...delivered(child, path)];
  });
}

async function idle(): Promise<void> {
  for (let turn = 0; turn < 4; turn++) await new Promise(resolve => setImmediate(resolve));
}

export async function observeOverlap(
  execute: (root: Record<string, unknown>) => PromiseLike<OverlapDelivery> | OverlapDelivery,
  { root, calls, release }: OverlapRoot,
  gates: readonly OverlapGate[],
  selected: ReadonlyMap<string, ReadonlySet<string>>,
  initialGate?: OverlapGate,
): Promise<OverlapObservation> {
  const executing = Promise.resolve(execute(root));
  if (initialGate) {
    await idle();
    release(initialGate);
  }

  const { initialResult, subsequentResults } = await executing;
  const data = copy(initialResult.data);
  const active = new Map<string, { name: string; label: string; path: IncrementalPath }>();
  const announced = new Map<string, number>();
  let current: {
    data?: unknown;
    pending: Record<string, IncrementalPath>;
    completed: Record<string, OverlapOutcome>;
    errors: IncrementalPath[];
  } = { pending: {}, completed: {}, errors: [] };

  function announce(payload: OverlapPayload): void {
    for (const { id, label, path } of payload.pending ?? []) {
      assert.ok(label !== undefined);
      const key = path.some(key => typeof key === 'number') ? `${label}@${path.join('.')}` : label;
      const repeats = announced.get(key) ?? 0;
      announced.set(key, repeats + 1);
      const name = repeats ? `${key}#${repeats + 1}` : key;
      active.set(id, { name, label, path });
      current.pending[name] = path;
    }
  }

  function at(path: IncrementalPath): any {
    let value = data;
    for (const key of path) {
      assert.ok(value?.[key], `path ${path.join('.')} was not delivered`);
      value = value[key];
    }
    return value;
  }

  function close(release?: OverlapGate): OverlapStage {
    const { pending, completed, errors } = current;
    current = { pending: {}, completed: {}, errors: [] };
    return {
      ...(release ? { release } : {}),
      data: copy(data),
      ...(Object.keys(pending).length ? { pending } : {}),
      ...(Object.keys(completed).length ? { completed } : {}),
      ...(errors.length ? { errors } : {}),
    };
  }

  const pathOf = ({ path }: DeliveryError): IncrementalPath => [...(path ?? [])];
  announce(initialResult);
  for (const { path } of active.values()) at(path);
  current.errors.push(...(initialResult.errors ?? []).map(pathOf));
  const initial = close(initialGate);
  const stages: OverlapStage[] = [];
  if (!subsequentResults) return { initial, stages, calls };

  let failure: unknown;
  let ended = false;
  let open = initialResult.hasNext === true;
  const reading = (async () => {
    for (;;) {
      const step: IteratorResult<OverlapPayload> = await subsequentResults.next();
      if (step.done) break;
      assert.ok(open, 'no payload follows the last one');
      const { incremental = [], completed = [], hasNext }: OverlapPayload = step.value;
      assert.ok(incremental.length || completed.length || step.value.pending?.length);
      announce(step.value);
      for (const patch of incremental) {
        const work = active.get(patch.id);
        assert.ok(work, 'a patch names an active fragment');
        const path: IncrementalPath = [...work.path, ...(patch.subPath ?? [])];
        const keys = path.filter(key => typeof key === 'string');
        for (const field of delivered(patch.data, keys)) {
          assert.ok(selected.get(work.label)?.has(field), `${work.name} selects ${field}`);
        }
        merge(at(path), copy(patch.data));
        const errors: IncrementalPath[] = (patch.errors ?? []).map(pathOf);
        for (const error of errors) {
          assert.deepEqual(error.slice(0, path.length), path, 'a patch holds its own errors');
          assert.ok(Object.hasOwn(patch.data as object, error[path.length]));
        }
        current.errors.push(...errors);
      }
      for (const { path } of active.values()) at(path);
      for (const { id, errors } of completed) {
        const work = active.get(id);
        assert.ok(work, 'a completion names an active fragment');
        active.delete(id);
        current.completed[work.name] = errors ? errors.map(pathOf) : 'delivered';
        if (errors) continue;
        const prefix = work.path.filter(key => typeof key === 'string');
        const fields = [...(selected.get(work.label) ?? [])]
          .map(field => field.split('.'))
          .filter(keys => prefix.every((key, index) => keys[index] === key));
        assert.ok(fields.length, `${work.name} selects a field`);
        for (const keys of fields) {
          const held = holds(at(work.path), keys.slice(prefix.length));
          assert.ok(held, `${work.name} completes with ${keys.join('.')}`);
        }
      }
      open = hasNext === true;
      assert.equal(open, active.size > 0);
    }
    ended = true;
  })().catch((cause: unknown) => {
    failure = cause;
  });

  await idle();
  const settled = close();
  if (settled.completed || settled.pending) stages.push(settled);
  for (const gate of gates) {
    release(gate);
    await idle();
    stages.push(close(gate));
  }
  if (!ended) await subsequentResults.return?.();
  await reading;
  if (failure) throw failure;
  assert.equal(open, false, 'the delivery completes');
  return { initial, stages, calls };
}
