import type { TableQueryShapeInput } from '@teable/v2-table-query-ops';
import { describe, expect, it } from 'vitest';
import {
  inspectPublishedQueryEvidence,
  summarizePublishedQueryPlan,
} from './publishedQueryEvidence';

type PublishedShape = Pick<TableQueryShapeInput, 'publishedQuery' | 'whereShape' | 'orderShape'>;

const columns = new Map([
  ['flt', 'filter_column'],
  ['srt', 'sort_column'],
]);
const publishedQuery = {
  queryId: 'query-fixture',
  revision: 1,
  executionScope: 'unrestricted',
  indexable: true,
} as const;
const shape: PublishedShape = {
  publishedQuery,
  whereShape: {
    conditionCount: 1,
    andDepth: 0,
    orDepth: 0,
    fields: [
      {
        fieldId: 'flt',
        fieldType: 'number',
        operatorFamily: 'equality',
        sourceKind: 'direct_field',
      },
    ],
  },
  orderShape: {
    fields: [{ fieldId: 'srt', direction: 'desc', nulls: 'last', source: 'sort' }],
  },
};

const inventory = { relationIdentity: 'records', indexes: new Map() };

describe('published query index evidence', () => {
  it('requires ordering after the equality prefix and retains the deterministic tie breaker', () => {
    const ranged: PublishedShape = {
      ...shape,
      whereShape: {
        ...shape.whereShape!,
        fields: [{ ...shape.whereShape!.fields[0]!, operatorFamily: 'range' }],
      },
    };
    expect(inspectPublishedQueryEvidence(inventory, columns, ranged)).toEqual({
      indexCoverage: 'ineligible',
    });
    expect(inspectPublishedQueryEvidence(inventory, new Map(), shape)).toEqual({
      indexCoverage: 'unknown',
    });
    expect(inspectPublishedQueryEvidence(inventory, columns, shape)).toMatchObject({
      indexCoverage: 'uncovered',
      indexKeys: [
        { column: 'filter_column', direction: 'asc', nulls: 'last' },
        { column: 'sort_column', direction: 'desc', nulls: 'last' },
        { column: '__id', direction: 'asc', nulls: 'last' },
      ],
      candidateSignature: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it('keeps restricted selectivity tied to its actual execution scope', () => {
    const restricted: PublishedShape = {
      ...shape,
      publishedQuery: { ...publishedQuery, executionScope: 'restricted' },
    };
    const sample = {
      scope: 'restricted',
      scan: 'sequential',
      estimatedRows: 10,
      estimatedRelationRows: 100,
    } as const;
    expect(summarizePublishedQueryPlan(shape, sample)).toEqual({});
    expect(inspectPublishedQueryEvidence(inventory, columns, restricted, sample)).toEqual({
      indexCoverage: 'ineligible',
      planEvidence: sample,
      selectivity: { estimatedRows: 10, estimatedRelationRows: 100, estimatedFraction: 0.1 },
    });
    const noRelationEstimate = { ...sample, estimatedRelationRows: 0 };
    expect(summarizePublishedQueryPlan(restricted, noRelationEstimate)).toEqual({
      planEvidence: noRelationEstimate,
    });
  });
});
