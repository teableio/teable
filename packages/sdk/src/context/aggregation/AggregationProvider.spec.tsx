import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  CellValueType,
  DbFieldType,
  FieldType,
  NumberFieldCore,
  StatisticsFunc,
} from '@teable/core';
import type * as OpenApi from '@teable/openapi';
import type { IAggregationRo, IAggregationVo, ShareViewGetVo } from '@teable/openapi';
import { getAggregation, getShareViewAggregations } from '@teable/openapi';
import { act, render, waitFor } from '@testing-library/react';
import { useContext } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useTableListener } from '../../hooks/use-table-listener';
import { GridView } from '../../model/view/grid.view';
import { AnchorContext } from '../anchor';
import { ConnectionContext } from '../app/ConnectionContext';
import { ShareViewContext } from '../table/ShareViewContext';
import { ViewContext } from '../view/ViewContext';
import { AggregationContext } from './AggregationContext';
import { AggregationProvider } from './AggregationProvider';

vi.mock('@teable/openapi', async (importOriginal) => {
  const actual = await importOriginal<typeof OpenApi>();
  return { ...actual, getAggregation: vi.fn(), getShareViewAggregations: vi.fn() };
});

vi.mock('../../hooks/use-table-listener', () => ({ useTableListener: vi.fn() }));

const aggregation = (fieldId: string, aggFunc: StatisticsFunc) => ({
  fieldId,
  total: { aggFunc, value: 50 },
});

describe('AggregationProvider', () => {
  it('keeps the previous aggregations while a changed statistic query loads', async () => {
    let resolveNext: (value: { data: IAggregationVo }) => void = () => undefined;
    vi.mocked(getAggregation)
      .mockResolvedValueOnce({
        data: { aggregations: [aggregation('fldA', StatisticsFunc.Count)] },
      } as never)
      .mockReturnValueOnce(new Promise((resolve) => (resolveNext = resolve)) as never);

    let current = null as IAggregationVo | null;
    const Consumer = () => {
      current = useContext(AggregationContext);
      return null;
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const Wrapper = ({ query }: { query: IAggregationRo }) => (
      <QueryClientProvider client={client}>
        <ConnectionContext.Provider value={{ connected: false }}>
          <AnchorContext.Provider value={{ tableId: 'tblA', viewId: 'viwA' }}>
            <AggregationProvider query={query}>
              <Consumer />
            </AggregationProvider>
          </AnchorContext.Provider>
        </ConnectionContext.Provider>
      </QueryClientProvider>
    );

    const { rerender } = render(<Wrapper query={{}} />);
    expect(getAggregation).not.toHaveBeenCalled();
    rerender(<Wrapper query={{ field: { [StatisticsFunc.Count]: ['fldA'] } }} />);
    await waitFor(() => expect(current?.aggregations).toHaveLength(1));

    rerender(
      <Wrapper
        query={{ field: { [StatisticsFunc.Count]: ['fldA'], [StatisticsFunc.Filled]: ['fldB'] } }}
      />
    );
    await waitFor(() => expect(getAggregation).toHaveBeenCalledTimes(2));
    expect(current?.aggregations).toEqual([aggregation('fldA', StatisticsFunc.Count)]);

    resolveNext({
      data: {
        aggregations: [
          aggregation('fldA', StatisticsFunc.Count),
          aggregation('fldB', StatisticsFunc.Filled),
        ],
      },
    });
    await waitFor(() => expect(current?.aggregations).toHaveLength(2));
    rerender(<Wrapper query={{ field: {} }} />);
    expect(current?.aggregations).toBeUndefined();
    expect(getAggregation).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it.each(['ordinary', 'shared'] as const)(
    'refreshes the configured column total after a record edit in a %s grid',
    async (mode) => {
      const fieldId = 'fldAmount';
      const view = Object.assign(new GridView(), {
        id: 'viwTotals',
        columnMeta: { [fieldId]: { order: 0, statisticFunc: StatisticsFunc.Sum } },
      });
      const shared = mode === 'shared';
      const endpoint = shared ? getShareViewAggregations : getAggregation;
      const response = (value: number) => ({
        data: { aggregations: [{ fieldId, total: { aggFunc: StatisticsFunc.Sum, value } }] },
      });
      vi.mocked(endpoint)
        .mockClear()
        .mockResolvedValueOnce(response(40) as never)
        .mockResolvedValueOnce(response(55) as never);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const Total = () => (
        <output>
          {useContext(AggregationContext)?.aggregations?.[0]?.total?.value?.toString()}
        </output>
      );
      const shareContext: ShareViewGetVo = {
        tableId: 'tblTotals',
        shareId: 'shrTotals',
        fields: [
          {
            id: fieldId,
            name: 'Amount',
            type: FieldType.Number,
            options: NumberFieldCore.defaultOptions(),
            cellValueType: CellValueType.Number,
            dbFieldType: DbFieldType.Real,
            dbFieldName: 'amount',
          },
        ],
        records: [],
      };
      const totals = (
        <AggregationProvider>
          <Total />
        </AggregationProvider>
      );
      const grid = render(
        <QueryClientProvider client={client}>
          <ConnectionContext.Provider value={{ connected: false }}>
            <AnchorContext.Provider value={{ tableId: 'tblTotals', viewId: view.id }}>
              <ViewContext.Provider value={{ views: [view] }}>
                {shared ? (
                  <ShareViewContext.Provider value={shareContext}>
                    {totals}
                  </ShareViewContext.Provider>
                ) : (
                  totals
                )}
              </ViewContext.Provider>
            </AnchorContext.Provider>
          </ConnectionContext.Provider>
        </QueryClientProvider>
      );
      await grid.findByText('40');
      const notify = vi.mocked(useTableListener).mock.calls.at(-1)![2];
      act(() => notify('setRecord', { fieldIds: [fieldId] }));
      await grid.findByText('55');
      expect(endpoint).toHaveBeenCalledTimes(2);
      if (shared)
        expect(getShareViewAggregations).toHaveBeenLastCalledWith(
          'shrTotals',
          expect.objectContaining({ field: { [StatisticsFunc.Sum]: [fieldId] } }),
          expect.anything()
        );
      grid.unmount();
      client.clear();
    }
  );
});
