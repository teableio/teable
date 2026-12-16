import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { IFieldVo, IRecord } from '@teable/core';
import { CellValueType, DbFieldType, FieldType } from '@teable/core';
import type * as OpenApi from '@teable/openapi';
import { buttonClick } from '@teable/openapi';
import type * as UiLib from '@teable/ui-lib';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFieldInstance } from '../model/field/factory';
import { createRecordInstance, recordInstanceFieldMap } from '../model/record/factory';
import { useButtonClickStatus } from './use-button-click-status';

const { confirm } = vi.hoisted(() => ({ confirm: vi.fn() }));

vi.mock('@teable/openapi', async () => ({
  ...(await vi.importActual<typeof OpenApi>('@teable/openapi')),
  buttonClick: vi.fn(async () => ({ data: { runId: '' } })),
}));
vi.mock('@teable/ui-lib', async () => ({
  ...(await vi.importActual<typeof UiLib>('@teable/ui-lib')),
  useConfirm: () => ({ confirm }),
}));
vi.mock('../context/app/i18n', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./use-presence-connection', () => ({ usePresenceConnection: () => undefined }));

const nameField = createFieldInstance({
  id: 'fldName0000000001',
  name: 'Name',
  dbFieldName: 'Name',
  type: FieldType.SingleLineText,
  options: {},
  cellValueType: CellValueType.String,
  dbFieldType: DbFieldType.Text,
} as IFieldVo);

// The grid hands out records that know the fields visible in the view only.
const record = recordInstanceFieldMap(
  createRecordInstance({
    id: 'recTarget000000001',
    fields: { [nameField.id]: 'Alice' },
  } as IRecord),
  { [nameField.id]: nameField }
);

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

const click = async (title: string, description: string) => {
  const { result } = renderHook(() => useButtonClickStatus('tblButton000000001'), { wrapper });
  await act(() =>
    result.current.buttonClick({
      tableId: 'tblButton000000001',
      recordId: record.id,
      fieldId: 'fldButton00000001',
      name: 'Send',
      record,
      confirm: { title, description },
    })
  );
};

describe('useButtonClickStatus confirm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    confirm.mockResolvedValue(true);
  });

  it.each([
    ['a visible field', `Send to {${nameField.id}}?`, 'Send to Alice?'],
    ['a hidden or deleted field', 'Send to {fldHidden00000001}?', 'Send to ?'],
    ['braces that are plain text', 'Use {name} as is', 'Use {name} as is'],
  ])('asks and then clicks when the text has %s', async (_case, description, shown) => {
    await click('Send', description);

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Send', description: shown })
    );
    await waitFor(() => expect(buttonClick).toHaveBeenCalledTimes(1));
  });

  const missing = '{fldHidden00000001}';
  // Each missing field resolves to nothing, which leaves the space between them.
  const twoMissing = '{fldHidden00000001} {fldHidden00000002}';
  const defaultTitle = 'field.button.confirm.title';
  const defaultDescription = 'field.button.confirm.description';

  it.each([
    ['one missing field', [missing, missing], [defaultTitle, defaultDescription]],
    ['a blank title', [twoMissing, `Send to ${missing}?`], [defaultTitle, 'Send to ?']],
    ['a blank description', ['Send', twoMissing], ['Send', defaultDescription]],
    ['a blank title and description', [twoMissing, twoMissing], [defaultTitle, defaultDescription]],
  ])('shows the default text for %s', async (_case, [title, description], [shownTitle, shown]) => {
    await click(title, description);

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: shownTitle, description: shown })
    );
    await waitFor(() => expect(buttonClick).toHaveBeenCalledTimes(1));
  });

  it('does not click when the dialog is dismissed', async () => {
    confirm.mockResolvedValue(false);
    await click('Send', 'Send to {fldHidden00000001}?');

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(buttonClick).not.toHaveBeenCalled();
  });
});
