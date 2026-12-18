import { AnchorContext, ComputeActivityProvider, FieldContext } from '@teable/sdk/context';
import { ConnectionContext } from '@teable/sdk/context/app/ConnectionContext';
import { useComputeActivity, useFields, useFieldStaticGetter } from '@teable/sdk/hooks';
import type * as SdkHooks from '@teable/sdk/hooks';
import type { IComputeActivityState } from '@teable/sdk/hooks';
import type { SVGProps } from 'react';
import { vi } from 'vitest';
import { act, fireEvent, render, screen, userEvent, within } from '@/test-utils';
import { ComputeActivityPanel } from './ComputeActivityPanel';

const { mockedT } = vi.hoisted(() => ({
  mockedT: vi.fn((key: string, _options?: Record<string, unknown>) => key),
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: mockedT,
    i18n: { language: 'en' },
  }),
}));

vi.mock('@teable/sdk/hooks', () => ({
  useComputeActivity: vi.fn(),
  useFields: vi.fn(),
  useFieldStaticGetter: vi.fn(),
}));

const mockedUseComputeActivity = vi.mocked(useComputeActivity);
const mockedUseFields = vi.mocked(useFields);
const mockedUseFieldStaticGetter = vi.mocked(useFieldStaticGetter);

const FieldTypeIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg data-testid="field-type-icon" {...props} />
);

const setActivity = (
  fieldMetaById: IComputeActivityState['fieldMetaById'],
  tableMeta: IComputeActivityState['tableMeta'] = null
) => {
  const values = Object.values(fieldMetaById);
  const queuedFieldCount = values.filter(({ status }) => status === 'queued').length;
  const calculatingFieldCount = values.filter(({ status }) => status === 'running').length;
  const failedFieldCount = values.filter(({ status }) => status === 'failed').length;
  mockedUseComputeActivity.mockReturnValue({
    snapshot: null,
    tableMeta,
    fieldMetaById,
    diagnostics: {
      computeMode: 'server',
      activeFieldCount: queuedFieldCount + calculatingFieldCount,
      queuedFieldCount,
      calculatingFieldCount,
      failedFieldCount,
      highComplexityFieldCount: 0,
      anomalies: [],
    },
    activeFieldCount: queuedFieldCount + calculatingFieldCount,
    isFetching: false,
    refetch: vi.fn(),
    revision: 1,
  });
};

describe('ComputeActivityPanel', () => {
  beforeEach(() => {
    mockedT.mockClear();
    mockedUseFields.mockReturnValue([]);
    mockedUseFieldStaticGetter.mockReturnValue(vi.fn(() => ({ Icon: FieldTypeIcon })) as never);
    setActivity({});
  });

  it('shows compact progress only for running fields', async () => {
    mockedUseFields.mockReturnValue([
      {
        id: 'fldFormula',
        name: 'Revenue formula',
        type: 'formula',
        canReadFieldRecord: true,
      },
      {
        id: 'fldLookup',
        name: 'Customer lookup',
        type: 'singleLineText',
        isLookup: true,
        canReadFieldRecord: true,
      },
    ] as never);
    setActivity({
      fldFormula: {
        status: 'running',
        activeTaskCount: 3,
        processingTaskCount: 1,
        estimatedDirtyRecords: 6000,
        batchProgress: { total: 5, completed: 2 },
      },
      fldLookup: {
        status: 'queued',
        activeTaskCount: 4,
        processingTaskCount: 0,
        estimatedDirtyRecords: 12000,
        batchProgress: { total: 4, completed: 2 },
      },
    });

    render(<ComputeActivityPanel />);
    await userEvent.click(screen.getByRole('button'));

    expect(screen.getByText('Revenue formula')).toBeInTheDocument();
    expect(screen.getByText('Customer lookup')).toBeInTheDocument();
    expect(screen.getAllByTestId('field-type-icon')).toHaveLength(2);
    const progressText = screen.getByText('40%');
    expect(progressText).toHaveClass('ms-auto', 'text-muted-foreground');
    expect(progressText.parentElement).toHaveClass('justify-between');
    expect(screen.getByText('computeActivity.calculating')).not.toHaveTextContent('%');
    expect(screen.queryByText('50%')).not.toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    const scrollArea = screen.getByText('Revenue formula').closest('.overflow-y-auto');
    expect(scrollArea).toBeInTheDocument();
    expect(scrollArea).not.toContainElement(
      screen.getByText('computeActivity.currentCalculations')
    );
    expect(mockedT).toHaveBeenCalledWith('computeActivity.records', {
      count: 6000,
      formattedCount: '6,000',
    });
    expect(mockedT).not.toHaveBeenCalledWith('computeActivity.batchesRunning', expect.anything());
    expect(mockedT).not.toHaveBeenCalledWith('computeActivity.batchesQueued', expect.anything());
    expect(mockedT).not.toHaveBeenCalledWith('computeActivity.batchesComplete', expect.anything());
  });

  it('does not reveal activity for fields without record-read permission', async () => {
    mockedUseFields.mockReturnValue([
      {
        id: 'fldVisible',
        name: 'Visible formula',
        type: 'formula',
        canReadFieldRecord: true,
      },
      {
        id: 'fldSecret',
        name: 'Secret formula',
        type: 'formula',
        canReadFieldRecord: false,
      },
    ] as never);
    setActivity({
      fldVisible: { status: 'running' },
      fldSecret: { status: 'running' },
      fldOtherTable: { status: 'running' },
    });

    render(<ComputeActivityPanel />);
    await userEvent.click(screen.getByRole('button'));

    expect(screen.getByText('Visible formula')).toBeInTheDocument();
    expect(screen.queryByText('Secret formula')).not.toBeInTheDocument();
    expect(mockedT).toHaveBeenCalledWith('computeActivity.fieldsCalculating', { count: 1 });
  });

  it('keeps current failures visible during reconciliation and ignores idle fields', async () => {
    mockedUseFields.mockReturnValue([
      {
        id: 'fldFailed',
        name: 'Broken rollup',
        type: 'rollup',
        canReadFieldRecord: true,
      },
      {
        id: 'fldIdle',
        name: 'Finished formula',
        type: 'formula',
        canReadFieldRecord: true,
      },
    ] as never);
    setActivity(
      {
        fldFailed: { status: 'failed', lastError: { message: 'Invalid dependency' } },
        fldIdle: { status: 'idle', lastDurationMs: 42 },
      },
      {
        status: 'idle',
        calculatingFieldCount: 0,
        recentCompletions: [
          { fieldId: 'fldIdle', durationMs: 42, completedAt: '2026-07-17T00:00:00.000Z' },
        ],
      }
    );
    mockedUseComputeActivity.mockReturnValue({
      ...mockedUseComputeActivity(),
      observationState: 'syncing',
    });

    render(<ComputeActivityPanel />);
    await userEvent.click(
      screen.getByRole('button', { name: 'computeActivity.fieldCalculationsFailed' })
    );

    expect(screen.getByText('Broken rollup')).toBeInTheDocument();
    expect(screen.queryByText('Invalid dependency')).not.toBeInTheDocument();
    expect(screen.getByText('computeActivity.calculationFailed')).toBeInTheDocument();
    expect(screen.queryByText('Finished formula')).not.toBeInTheDocument();
  });

  it('translates oversized computed cell failures', async () => {
    mockedUseFields.mockReturnValue([
      {
        id: 'fldFailed',
        name: 'Huge formula',
        type: 'formula',
        canReadFieldRecord: true,
      },
    ] as never);
    setActivity({
      fldFailed: {
        status: 'failed',
        lastError: {
          code: 'validation.limit.computed_cell_value_max_bytes',
          message:
            'Computed cell value is too large (312000 / 262144 bytes). Shorten the source data or change the formula.',
          context: { attempted: 312000, max: 262144 },
        },
      },
    });

    render(<ComputeActivityPanel />);
    await userEvent.click(screen.getByRole('button'));

    expect(mockedT).toHaveBeenCalledWith('computeActivity.cellValueTooLarge', {
      attempted: 312000,
      max: 262144,
    });
  });
  it('localizes budget failures without rendering server error text', async () => {
    mockedUseFields.mockReturnValue([
      { id: 'fldBudget', name: 'Safe formula', type: 'formula', canReadFieldRecord: true },
    ] as never);
    setActivity({
      fldBudget: {
        status: 'failed',
        lastError: {
          code: 'validation.limit.formula_compile_depth_max',
          message: 'SELECT customer_secret FROM private_table',
          context: { metric: 'astDepth', attempted: 99, max: 64, sql: 'private' },
        },
      },
    });
    render(<ComputeActivityPanel />);
    await userEvent.click(screen.getByRole('button'));
    expect(mockedT).toHaveBeenCalledWith('computeActivity.formulaLimit');
    expect(screen.queryByText(/customer_secret|private_table|SELECT/)).not.toBeInTheDocument();
  });

  it('shows a delayed queued calculation and distinguishes an intentional pause', () => {
    mockedUseFields.mockReturnValue([
      { id: 'fldTest', name: 'Waiting rollup', type: 'rollup', canReadFieldRecord: true },
    ] as never);
    setActivity({
      fldTest: { status: 'queued', queuedAt: new Date(Date.now() - 120_000).toISOString() },
    });
    const { rerender } = render(<ComputeActivityPanel />);
    expect(screen.getByRole('button', { name: 'computeActivity.delayed' })).toBeInTheDocument();
    const activity = mockedUseComputeActivity();
    mockedUseComputeActivity.mockReturnValue({
      ...activity,
      diagnostics: { ...activity.diagnostics!, executionState: 'paused' },
    });
    rerender(<ComputeActivityPanel />);
    expect(screen.getByRole('button', { name: 'computeActivity.paused' })).toBeInTheDocument();
  });

  it('keeps unresolved issues visible after execution becomes idle', async () => {
    mockedUseFields.mockReturnValue([
      { id: 'fldTest', name: 'Unconfirmed rollup', type: 'rollup', canReadFieldRecord: true },
    ] as never);
    setActivity({
      fldTest: {
        status: 'idle',
        reliability: {
          unresolvedCount: 1,
          oldestUnresolvedAt: null,
          scopeComplete: true,
        },
      },
    });
    render(<ComputeActivityPanel />);
    await userEvent.click(
      screen.getByRole('button', { name: 'computeActivity.resultsNotUpdated' })
    );
    expect(screen.getByText('Unconfirmed rollup')).toBeInTheDocument();
  });

  it('shows a generic warning when an authorized table issue has no known field scope', () => {
    const activity = mockedUseComputeActivity();
    mockedUseComputeActivity.mockReturnValue({
      ...activity,
      observationState: 'syncing',
      diagnostics: {
        ...activity.diagnostics!,
        reliability: {
          unresolvedCount: 1,
          oldestUnresolvedAt: null,
          scopeComplete: false,
        },
      },
    });
    render(<ComputeActivityPanel />);
    expect(
      screen.getByRole('button', { name: 'computeActivity.unknownImpact' })
    ).toBeInTheDocument();
  });

  it('stays quiet through idle disconnect, reconnect, and status recovery', () => {
    const activity = mockedUseComputeActivity();
    const { container, rerender } = render(<ComputeActivityPanel />);

    for (const observationState of ['unavailable', 'syncing', 'available'] as const) {
      mockedUseComputeActivity.mockReturnValue({ ...activity, observationState });
      rerender(<ComputeActivityPanel />);
      expect(container).toBeEmptyDOMElement();
    }
  });

  it('keeps confirmed failures prominent when status observation is unavailable', async () => {
    mockedUseFields.mockReturnValue([
      { id: 'fldFailed', name: 'Failed formula', type: 'formula', canReadFieldRecord: true },
    ] as never);
    setActivity({ fldFailed: { status: 'failed' } });
    mockedUseComputeActivity.mockReturnValue({
      ...mockedUseComputeActivity(),
      observationState: 'unavailable',
    });
    render(<ComputeActivityPanel />);
    await userEvent.click(
      screen.getByRole('button', { name: 'computeActivity.fieldCalculationsFailed' })
    );

    expect(screen.getByText('Failed formula')).toBeInTheDocument();
    expect(screen.getByText('computeActivity.calculationFailed')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveAccessibleDescription(
      'computeActivity.statusUnavailableDescription'
    );
    expect(screen.getByRole('button', { name: 'computeActivity.refreshStatus' })).toBeEnabled();
  });

  it('keeps status recovery informational for known active calculations', async () => {
    mockedUseFields.mockReturnValue([
      { id: 'fldFormula', name: 'Total', type: 'formula', canReadFieldRecord: true },
    ] as never);
    setActivity({ fldFormula: { status: 'running' } });
    mockedUseComputeActivity.mockReturnValue({
      ...mockedUseComputeActivity(),
      observationState: 'syncing',
    });
    render(<ComputeActivityPanel />);
    await userEvent.click(
      screen.getByRole('button', { name: 'computeActivity.fieldsCalculating' })
    );
    expect(screen.getByText('Total')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveAccessibleDescription(
      'computeActivity.statusSyncingDescription'
    );
  });

  it('does not show a calculation warning while the first snapshot is loading', () => {
    const activity = mockedUseComputeActivity();
    mockedUseComputeActivity.mockReturnValue({ ...activity, observationState: 'loading' });
    const { container } = render(<ComputeActivityPanel />);
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps known running tasks visible while the first snapshot is loading', async () => {
    mockedUseFields.mockReturnValue([
      { id: 'fldFormula', name: 'Total', type: 'formula', canReadFieldRecord: true },
    ] as never);
    setActivity({ fldFormula: { status: 'running', activeTaskCount: 1 } });
    const activity = mockedUseComputeActivity();
    mockedUseComputeActivity.mockReturnValue({ ...activity, observationState: 'loading' });
    render(<ComputeActivityPanel />);
    await userEvent.click(screen.getByRole('button'));
    expect(screen.getByText('Total')).toBeInTheDocument();
  });

  it('does not reserve a top bar when there is no current activity', () => {
    mockedUseFields.mockReturnValue([
      {
        id: 'fldIdle',
        name: 'Idle formula',
        type: 'formula',
        canReadFieldRecord: true,
      },
    ] as never);
    setActivity({ fldIdle: { status: 'idle' } });

    const { container } = render(<ComputeActivityPanel />);

    expect(container).toBeEmptyDOMElement();
  });

  it('stops ticking delay seconds and shows unavailable toolbar status for stale active snapshots when observation is unavailable', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-17T12:00:00.000Z'));
      mockedUseFields.mockReturnValue([
        { id: 'fldWaiting', name: 'Waiting rollup', type: 'rollup', canReadFieldRecord: true },
        { id: 'fldRunning', name: 'Running formula', type: 'formula', canReadFieldRecord: true },
      ] as never);
      setActivity({
        fldWaiting: { status: 'queued', queuedAt: new Date(Date.now() - 8_092_000).toISOString() },
        fldRunning: { status: 'running', startedAt: new Date(Date.now() - 120_000).toISOString() },
      });
      mockedUseComputeActivity.mockReturnValue({
        ...mockedUseComputeActivity(),
        observationState: 'unavailable',
      });

      render(<ComputeActivityPanel />);

      const trigger = screen.getByRole('button', { name: 'computeActivity.statusUnavailable' });
      expect(trigger).toHaveTextContent('computeActivity.statusUnavailable');
      expect(trigger.querySelector('.animate-spin')).toBeNull();
      expect(mockedT).not.toHaveBeenCalledWith('computeActivity.delayed', expect.anything());

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(mockedT).not.toHaveBeenCalledWith('computeActivity.delayed', expect.anything());

      fireEvent.click(trigger);

      const dialog = screen.getByRole('dialog');
      const statusEl = screen.getByRole('status');
      expect(statusEl).toHaveTextContent('computeActivity.statusUnavailable');
      expect(statusEl).toHaveAccessibleDescription('computeActivity.statusUnavailableDescription');
      expect(within(dialog).getAllByText('computeActivity.statusUnavailable')).toHaveLength(1);
      expect(dialog.querySelector('.animate-spin')).toBeNull();
      expect(screen.getByRole('button', { name: 'computeActivity.refreshStatus' })).toBeEnabled();
      expect(screen.getByText('computeActivity.snapshotMayBeStale')).toBeInTheDocument();
      expect(screen.getByText('Running formula')).toBeInTheDocument();
      expect(screen.getByText('Waiting rollup')).toBeInTheDocument();
      expect(screen.queryByText('computeActivity.delayed')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves higher-priority confirmed alerts over unavailable status when stale active fields exist', () => {
    const staleQueuedAt = new Date(Date.now() - 8_092_000).toISOString();
    mockedUseFields.mockReturnValue([
      { id: 'fldWaiting', name: 'Waiting rollup', type: 'rollup', canReadFieldRecord: true },
      { id: 'fldFailed', name: 'Failed formula', type: 'formula', canReadFieldRecord: true },
    ] as never);

    setActivity({
      fldWaiting: { status: 'queued', queuedAt: staleQueuedAt },
    });
    const baseActivity = mockedUseComputeActivity();
    mockedUseComputeActivity.mockReturnValue({
      ...baseActivity,
      observationState: 'unavailable',
      diagnostics: { ...baseActivity.diagnostics!, executionState: 'paused' },
    });
    const { rerender } = render(<ComputeActivityPanel />);
    const pausedButton = screen.getByRole('button', { name: 'computeActivity.paused' });
    expect(pausedButton.querySelector('.animate-spin')).toBeNull();

    setActivity({
      fldWaiting: {
        status: 'queued',
        queuedAt: staleQueuedAt,
        reliability: { unresolvedCount: 1, oldestUnresolvedAt: null, scopeComplete: true },
      },
    });
    mockedUseComputeActivity.mockReturnValue({
      ...mockedUseComputeActivity(),
      observationState: 'unavailable',
    });
    rerender(<ComputeActivityPanel />);
    const unresolvedButton = screen.getByRole('button', {
      name: 'computeActivity.resultsNotUpdated',
    });
    expect(unresolvedButton.querySelector('.animate-spin')).toBeNull();

    setActivity({
      fldWaiting: { status: 'queued', queuedAt: staleQueuedAt },
    });
    const unknownActivity = mockedUseComputeActivity();
    mockedUseComputeActivity.mockReturnValue({
      ...unknownActivity,
      observationState: 'unavailable',
      diagnostics: {
        ...unknownActivity.diagnostics!,
        reliability: { unresolvedCount: 1, oldestUnresolvedAt: null, scopeComplete: false },
      },
    });
    rerender(<ComputeActivityPanel />);
    const unknownButton = screen.getByRole('button', { name: 'computeActivity.unknownImpact' });
    expect(unknownButton.querySelector('.animate-spin')).toBeNull();

    setActivity({
      fldWaiting: { status: 'queued', queuedAt: staleQueuedAt },
      fldFailed: { status: 'failed' },
    });
    mockedUseComputeActivity.mockReturnValue({
      ...mockedUseComputeActivity(),
      observationState: 'unavailable',
    });
    rerender(<ComputeActivityPanel />);
    const failedButton = screen.getByRole('button', {
      name: 'computeActivity.fieldCalculationsFailed',
    });
    expect(failedButton).toHaveTextContent('computeActivity.failedSummary');
    expect(failedButton.querySelector('.animate-spin')).toBeNull();
    expect(mockedT).not.toHaveBeenCalledWith('computeActivity.delayed', expect.anything());
  });

  it('recovers cleanly when observation becomes available again', () => {
    mockedUseFields.mockReturnValue([
      { id: 'fldWaiting', name: 'Waiting rollup', type: 'rollup', canReadFieldRecord: true },
    ] as never);
    setActivity({
      fldWaiting: { status: 'queued', queuedAt: new Date(Date.now() - 120_000).toISOString() },
    });
    mockedUseComputeActivity.mockReturnValue({
      ...mockedUseComputeActivity(),
      observationState: 'unavailable',
    });

    const { container, rerender } = render(<ComputeActivityPanel />);
    expect(
      screen.getByRole('button', { name: 'computeActivity.statusUnavailable' })
    ).toBeInTheDocument();

    mockedUseComputeActivity.mockReturnValue({
      ...mockedUseComputeActivity(),
      observationState: 'available',
    });
    rerender(<ComputeActivityPanel />);
    const delayedButton = screen.getByRole('button', { name: 'computeActivity.delayed' });
    expect(delayedButton.querySelector('.animate-spin')).not.toBeNull();

    setActivity({ fldWaiting: { status: 'idle' } });
    mockedUseComputeActivity.mockReturnValue({
      ...mockedUseComputeActivity(),
      observationState: 'available',
    });
    rerender(<ComputeActivityPanel />);
    expect(container).toBeEmptyDOMElement();
  });

  describe('with the live provider', () => {
    const makeFields = () => [
      { id: 'fldFormula', name: 'Revenue formula', type: 'formula', canReadFieldRecord: true },
    ];
    const snapshot = (status: string) =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            tableId: 'tblTest',
            baseId: 'bseTest',
            table: null,
            fields: [{ fieldId: 'fldFormula', status }],
            diagnostics: {
              computeMode: 'server',
              activeFieldCount: 0,
              queuedFieldCount: 0,
              calculatingFieldCount: 0,
              failedFieldCount: 0,
              highComplexityFieldCount: 0,
              anomalies: [],
            },
          },
        })
      );
    const failed = (status: number) => new Response(JSON.stringify({ ok: false }), { status });
    const calculatingButton = () =>
      screen.queryByRole('button', { name: 'computeActivity.fieldsCalculating' });

    const LivePanel = ({
      fields,
      mounted = true,
    }: {
      fields: ReturnType<typeof makeFields>;
      mounted?: boolean;
    }) => (
      <ConnectionContext.Provider value={{ connected: true }}>
        <AnchorContext.Provider value={{ baseId: 'bseTest', tableId: 'tblTest' }}>
          <FieldContext.Provider value={{ fields: fields as never[] }}>
            {mounted && (
              <ComputeActivityProvider>
                <ComputeActivityPanel />
              </ComputeActivityProvider>
            )}
          </FieldContext.Provider>
        </AnchorContext.Provider>
      </ConnectionContext.Provider>
    );

    const serveActivity = async (
      fields: ReturnType<typeof makeFields>,
      responses: Response[],
      fallback: () => Response
    ) => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const actual = await vi.importActual<typeof SdkHooks>('@teable/sdk/hooks');
      mockedUseComputeActivity.mockImplementation(actual.useComputeActivity);
      mockedUseFields.mockReturnValue(fields as never);
      const fetchStatus = vi.fn(() => Promise.resolve(responses.shift() ?? fallback()));
      vi.stubGlobal('fetch', fetchStatus);
      return fetchStatus;
    };

    // React Query reports a failed fetch from a zero-delay timer queued after the tick.
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
    };

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('drops a running calculation and offers no refresh once a refresh is denied', async () => {
      const fields = makeFields();
      const fetchStatus = await serveActivity(fields, [snapshot('running'), failed(403)], () =>
        snapshot('idle')
      );

      const { container } = render(<LivePanel fields={fields} />);
      await advance(0);
      fireEvent.click(calculatingButton()!);
      expect(screen.getByText('Revenue formula')).toBeInTheDocument();
      expect(fetchStatus).toHaveBeenCalledTimes(1);

      // The active poll refreshes after 15 s; this refresh is the one the server refuses.
      await advance(15_000);
      expect(fetchStatus).toHaveBeenCalledTimes(2);
      expect(screen.queryByText('Revenue formula')).not.toBeInTheDocument();
      expect(screen.queryByText('computeActivity.refreshStatus')).not.toBeInTheDocument();
      expect(screen.queryByText('computeActivity.statusUnavailable')).not.toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
      expect(container).toBeEmptyDOMElement();

      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(fetchStatus).toHaveBeenCalledTimes(2);
    });

    it('keeps a calculation withdrawn by a denial hidden after a remount until a read succeeds', async () => {
      const fields = makeFields();
      const fetchStatus = await serveActivity(
        fields,
        [snapshot('running'), failed(403), failed(500), failed(500)],
        () => snapshot('running')
      );

      const { container, rerender } = render(<LivePanel fields={fields} />);
      await advance(0);
      expect(calculatingButton()).toBeInTheDocument();
      await advance(15_000);
      expect(fetchStatus).toHaveBeenCalledTimes(2);
      expect(container).toBeEmptyDOMElement();

      // The test wrapper keeps its query client, so the remounted subscription
      // finds the cache entry that held the running snapshot.
      rerender(<LivePanel fields={fields} mounted={false} />);
      rerender(<LivePanel fields={fields} />);
      await advance(0);
      // Nothing from before the denial: no calculation and no column indicator.
      const expectWithdrawn = () => {
        expect(container).toBeEmptyDOMElement();
        expect(fields[0]).not.toHaveProperty('isPending', true);
      };
      expectWithdrawn();
      expect(fetchStatus).toHaveBeenCalledTimes(3);

      // A failure after the remount keeps the usual fallback poll.
      await advance(15_000);
      expect(fetchStatus).toHaveBeenCalledTimes(4);
      expectWithdrawn();

      await advance(15_000);
      expect(fetchStatus).toHaveBeenCalledTimes(5);
      expect(calculatingButton()).toBeInTheDocument();
      expect(fields[0]).toHaveProperty('isPending', true);
    });
  });
});
