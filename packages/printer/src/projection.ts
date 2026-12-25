// @ref LLP 0003#ast-shape
import { Kind, type ConstValue, type StringValue } from '@gqqql/ast';

type Scalar = StringValue | Extract<ConstValue, { kind: typeof Kind.Int }>;
const projections = new WeakMap<Scalar, () => ConstValue>();

export function projectedScalar(kind: Scalar['kind'], project: () => ConstValue): Scalar {
  const owned: Scalar =
    kind === Kind.Int ? { kind, value: '-0' } : { kind, value: '', block: false };
  projections.set(owned, project);
  return owned;
}

export function printableScalar(value: Scalar) {
  return projections.get(value)?.();
}
