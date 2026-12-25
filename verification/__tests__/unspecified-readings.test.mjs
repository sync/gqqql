import { expect, it } from 'vitest';
import { answer } from '../adapter.mjs';
import { readVectors } from '../kit-metadata.mjs';

const schema = readVectors('schema');
const schemaReadings = {
  'typeNameNotBuiltin.1.invalid': false,
  'directiveReferencesItselfIndirectly.1.invalid': false,
  'directiveReferencesItselfIndirectly.3.invalid': false,
  'schemaExtensionDefined.1.invalid': true,
};

it.each(schema.vectors.filter(vector => vector.unspecified))(
  'answers the LLP 0007 schema reading for $id',
  ({ id, sdl }) => {
    expect(answer({ type: 'schema', id: 1, sdl })).toEqual({
      type: 'result', id: 1, valid: schemaReadings[id],
    });
  },
);

const validation = readVectors('validate');
const validationReadings = {
  'FieldSelectionMerging-valid-11': true,
  'FieldSelectionMerging-107': false,
  'FieldSelectionMerging-108': false,
  'FieldSelectionMerging-109': false,
  'FieldSelectionMerging-110': false,
  'FragmentSpreadIsPossible-19': false,
  'FragmentSpreadIsPossible-20': false,
  'FragmentSpreadIsPossible-21': false,
  'FragmentSpreadIsPossible-22': false,
  'FragmentSpreadIsPossible-23': false,
  'FragmentSpreadIsPossible-36': false,
  'AllVariableUsagesAreAllowed-valid-30': false,
  'AllVariableUsagesAreAllowed-valid-64': false,
};

it.each(validation.vectors.filter(vector => vector.unspecified))(
  'answers the LLP 0008 validation reading for $id',
  ({ id, schema, document }) => {
    expect(answer({ type: 'validate', id: 1, schema: validation.schemas[schema], document }))
      .toMatchObject({ type: 'result', id: 1, valid: validationReadings[id] });
  },
);

const coordinate = readVectors('coordinate');
const resolutionReadings = {
  'unspecified.1': null,
  'unspecified.2': null,
  'unspecified.3': 'error',
  'unspecified.4': null,
  'unspecified.5': null,
  'unspecified.6': null,
  'unspecified.7': 'error',
  'unspecified.8': 'type',
  'unspecified.9': 'type',
  'unspecified.10': 'enumValue',
  'unspecified.11': 'argument',
  'unspecified.12': 'type',
  'unspecified.13': 'error',
  'unspecified.14': null,
  'unspecified.15': 'error',
  'unspecified.16': null,
  'unspecified.17': 'type',
  'unspecified.18': 'directive',
  'unspecified.19': 'directiveArgument',
  'unspecified.20': 'directive',
  'unspecified.21': 'directive',
  'unspecified.22': null,
};

it.each(coordinate.vectors.filter(vector => vector.unspecified))(
  'answers the LLP 0007 coordinate reading for $id',
  vector => {
    const result = answer({
      type: 'coordinate', id: 1, sdl: coordinate.schemas[vector.schema], coordinate: vector.coordinate,
    });
    expect(result).toMatchObject({ type: 'result', id: 1, ok: true });
    const resolution = 'error' in result ? 'error' : result.resolved?.kind ?? result.resolved;
    expect(Object.hasOwn(resolutionReadings, vector.id)).toBe(true);
    expect(resolution).toBe(resolutionReadings[vector.id]);
  },
);
