import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CellValueType, DbFieldType, FieldType, type IFieldVo } from '@teable/core';
import type * as OpenApi from '@teable/openapi';
import type * as Sdk from '@teable/sdk';
import { CombinedSelection, SelectionRegionType } from '@teable/sdk';
import type * as UiLib from '@teable/ui-lib/base';
import { act, render, renderHook, screen } from '@testing-library/react';
import type { ClipboardEvent, PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { serializerCellValueHtml } from '@/features/app/utils/clipboard';
import { PasteSelectionProgressDialog } from '../components/PasteSelectionProgressDialog';
import { ClipboardTypes } from '../utils/copyAndPaste';
import { PASTE_SELECTION_STREAM_ROW_THRESHOLD } from '../utils/selection';
import { useSelectionOperation } from './useSelectionOperation';

const mocks = vi.hoisted(() => ({
  pasteById: vi.fn(),
  pasteSelectionByIdStream: vi.fn(),
  temporaryPaste: vi.fn(),
  toast: { loading: vi.fn(() => 'paste-toast'), success: vi.fn(), error: vi.fn() },
}));

vi.mock('@teable/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenApi>()),
  pasteById: mocks.pasteById,
  pasteSelectionByIdStream: mocks.pasteSelectionByIdStream,
  temporaryPaste: mocks.temporaryPaste,
}));
vi.mock('@teable/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof Sdk>()),
  useBaseId: () => 'bseDestination',
  useTableId: () => 'tblDestination',
  useTableListener: vi.fn(),
  useViewId: () => 'viwDestination',
  useFields: () => destinationFields,
  useView: () => undefined,
  useSearch: () => ({}),
  usePersonalView: () => ({}),
  useRowCount: () => PASTE_SELECTION_STREAM_ROW_THRESHOLD + 1,
}));
vi.mock('@teable/ui-lib/base', async (importOriginal) => ({
  ...(await importOriginal<typeof UiLib>()),
  useConfirm: () => ({ confirm: async () => true }),
}));
vi.mock('@teable/ui-lib/shadcn/ui/sonner', () => ({ toast: mocks.toast }));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { count?: number }) =>
      values?.count == null ? key : `${key}:${values.count}`,
  }),
}));

const userField = {
  id: 'fldUser1111111111',
  name: 'Owner',
  dbFieldName: 'owner',
  type: FieldType.User,
  options: { isMultiple: true, shouldNotify: false },
  cellValueType: CellValueType.String,
  dbFieldType: DbFieldType.Json,
  isMultipleCellValue: true,
} satisfies IFieldVo;
const destinationFields = [{ ...userField, id: 'fldUser2222222222' }];
const sharedHeader = [{ ...userField, sharedUser: true as const }];
const sharedUsers = [
  { id: 'usrSame1', title: 'Sam' },
  { id: 'usrSame2', title: 'Sam' },
  { id: 'usrNoTitle' },
];
const rawContent = [[sharedUsers]];
const cellSelection = new CombinedSelection(SelectionRegionType.Cells, [
  [0, 0],
  [0, 0],
]);
const columnSelection = new CombinedSelection(SelectionRegionType.Columns, [[0, 0]]);
const recordMap = { 0: { id: 'recDestination' } } as unknown as Sdk.IRecordIndexMap;

const setup = () => {
  const client = new QueryClient();
  const hook = renderHook(() => useSelectionOperation(), {
    wrapper: ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const text = 'Sam, Sam';
  const html = serializerCellValueHtml(rawContent, sharedHeader, text);
  const event = {
    clipboardData: {
      types: [ClipboardTypes.html, ClipboardTypes.text],
      files: [],
      getData: (type: ClipboardTypes) => (type === ClipboardTypes.html ? html : text),
    },
  } as unknown as ClipboardEvent;
  return { ...hook, event };
};

const pasteSuccessful = 'table:table.actionTips.pasteSuccessful';
const skipped = (count: number) => `table:table.actionTips.pasteSkippedMembers:${count}`;

describe('pasting shared User cells into the grid', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('pastes by ID, never by the matching display name, and reports skipped members', async () => {
    mocks.pasteById.mockResolvedValueOnce({ data: { skippedUserCount: 2 } });
    const { result, event } = setup();

    await act(() => result.current.paste(event, cellSelection, recordMap));

    expect(mocks.pasteById).toHaveBeenCalledWith(
      'tblDestination',
      expect.objectContaining({ content: rawContent, header: sharedHeader })
    );
    expect(mocks.toast.success).toHaveBeenCalledWith(pasteSuccessful, {
      id: 'paste-toast',
      description: skipped(2),
    });
  });

  it('does not mention unavailable members when nothing was skipped', async () => {
    mocks.pasteById.mockResolvedValueOnce({ data: {} });
    const { result, event } = setup();

    await act(() => result.current.paste(event, cellSelection, recordMap));

    expect(mocks.toast.success).toHaveBeenCalledWith(pasteSuccessful, { id: 'paste-toast' });
  });

  it('reports skipped members after the floating row write completes', async () => {
    const draft = [{ fields: { [destinationFields[0].id]: [sharedUsers[0]] } }];
    const { promise: writeStarted, resolve: startWrite } = Promise.withResolvers<void>();
    const { promise: writeCompleted, resolve: completeWrite } = Promise.withResolvers<void>();
    const updateTemporaryData = vi.fn(() => {
      startWrite();
      return writeCompleted;
    });
    mocks.temporaryPaste.mockResolvedValueOnce({
      data: draft,
      headers: { 'x-teable-skipped-user-count': '2' },
    });
    const { result, event } = setup();

    let pasting: Promise<void> | undefined;
    await act(async () => {
      pasting = result.current.paste(event, cellSelection, recordMap, updateTemporaryData);
      await writeStarted;
    });
    expect(mocks.toast.success).not.toHaveBeenCalled();
    await act(async () => {
      completeWrite();
      await pasting;
    });

    expect(mocks.temporaryPaste).toHaveBeenCalledWith(
      'tblDestination',
      expect.objectContaining({ content: rawContent, header: sharedHeader })
    );
    expect(updateTemporaryData).toHaveBeenCalledWith(draft);
    expect(mocks.toast.success).toHaveBeenCalledWith(pasteSuccessful, {
      id: 'paste-toast',
      description: skipped(2),
    });
  });

  it('reports the distinct count from the final streamed result, not from the clipboard', async () => {
    mocks.pasteSelectionByIdStream.mockResolvedValueOnce({
      done: { data: { skippedUserCount: 1 } },
      errors: [],
    });
    const { result, event } = setup();

    await act(() => result.current.paste(event, columnSelection, recordMap));
    expect(mocks.toast.success).not.toHaveBeenCalled();
    await act(() => result.current.confirmPasteSelection());

    expect(mocks.pasteSelectionByIdStream).toHaveBeenCalledWith(
      'tblDestination',
      expect.objectContaining({ content: rawContent, header: sharedHeader }),
      expect.any(Object)
    );
    expect(mocks.toast.success).not.toHaveBeenCalled();
    act(() => result.current.closePasteProgressDialog());
    expect(mocks.toast.success).toHaveBeenCalledWith(pasteSuccessful, { description: skipped(1) });
  });

  it('includes skipped members in a partial stream summary without a success toast', async () => {
    const totalCount = PASTE_SELECTION_STREAM_ROW_THRESHOLD + 1;
    const failure: OpenApi.IPasteSelectionStreamErrorEvent = {
      id: 'error',
      phase: 'pasting',
      batchIndex: 1,
      totalCount,
      processedCount: totalCount - 1,
      updatedCount: totalCount - 1,
      createdCount: 0,
      recordIds: ['recFailed'],
      message: 'Failed to paste one batch',
    };
    mocks.pasteSelectionByIdStream.mockImplementationOnce(
      async (
        _tableId: string,
        _request: OpenApi.IPasteByIdStreamRo,
        options?: Parameters<typeof OpenApi.pasteSelectionByIdStream>[2]
      ) => {
        options?.onError?.(failure);
        return {
          done: {
            id: 'done',
            totalCount,
            processedCount: totalCount - 1,
            updatedCount: totalCount - 1,
            createdCount: 0,
            data: {
              updatedCount: totalCount - 1,
              createdCount: 0,
              createdRecordIds: [],
              skippedUserCount: 2,
            },
          },
          errors: [failure],
        };
      }
    );
    const { result, event } = setup();

    await act(() => result.current.paste(event, columnSelection, recordMap));
    await act(() => result.current.confirmPasteSelection());

    render(
      <PasteSelectionProgressDialog
        open={result.current.isPasteProgressOpen}
        mode="progress"
        progress={result.current.pasteProgress}
        summary={result.current.pasteSummary}
        errors={result.current.pasteErrors}
        status={result.current.pasteProgressStatus}
      />
    );

    expect(
      screen.getByRole('dialog', {
        name: 'table:table.actionTips.pasteStream.completedWithIssues',
      })
    ).toHaveAccessibleDescription(
      `table:table.actionTips.pasteStream.descriptionWithIssues ${skipped(2)}`
    );
    act(() => result.current.closePasteProgressDialog());
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });
});
