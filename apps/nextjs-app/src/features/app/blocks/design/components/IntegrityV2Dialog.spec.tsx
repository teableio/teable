import { HttpError } from '@teable/core';
import type {
  IV2SchemaIntegrityCheckResult,
  IV2SchemaIntegrityRepairResult,
} from '@teable/openapi';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, userEvent, waitFor, within } from '@/test-utils';
import { IntegrityV2Dialog, type IntegrityV2Streams } from './IntegrityV2Dialog';

const integrity = 'table:table.integrity';
const previewTitle = `${integrity}.v2.repairPreviewTitle`;
const confirmLabel = `${integrity}.v2.repairPreviewConfirm`;
const storageIssue: IV2SchemaIntegrityCheckResult = {
  id: 'tbl1:fld1:storage_integrity:InvalidLinkReference',
  baseId: 'bse1',
  tableId: 'tbl1',
  tableName: 'Orders',
  fieldId: 'fld1',
  fieldName: 'Customer',
  ruleId: 'storage_integrity:InvalidLinkReference',
  ruleDescription: 'Stored link values must match the underlying relations',
  status: 'error',
  message: 'The stored link value is missing.',
  repair: { mode: 'auto', available: true },
  required: true,
  timestamp: 1,
};
const operationPreview: IV2SchemaIntegrityRepairResult = {
  ...storageIssue,
  status: 'success',
  outcome: 'unchanged',
  preview: 'operation',
  message: 'Restore the stored link value from the existing relation.',
};

type CheckBase = NonNullable<IntegrityV2Streams['checkBase']>;
type RepairTable = NonNullable<IntegrityV2Streams['repairTable']>;

const openProjectIntegrity = async (
  repairTable: RepairTable,
  issue: IV2SchemaIntegrityCheckResult = storageIssue
) => {
  const checkBase = vi.fn<CheckBase>(async (_baseId, options) => {
    options?.onResult?.(issue);
  });
  const checkTable = vi.fn<NonNullable<IntegrityV2Streams['checkTable']>>();
  render(
    <IntegrityV2Dialog
      baseId="bse1"
      emptyStringTableId="tblOther"
      streams={{ checkBase, checkTable, repairTable }}
    />
  );
  await userEvent.click(screen.getByRole('button', { name: `${integrity}.check` }));
  const repairButton = await screen.findByRole('button', { name: `${integrity}.v2.repairRule` });
  await waitFor(() => expect(repairButton).toBeEnabled());
  return { checkBase, checkTable };
};

const openPreview = async () => {
  await userEvent.click(screen.getByRole('button', { name: `${integrity}.v2.repairRule` }));
  return within(await screen.findByRole('dialog', { name: previewTitle }));
};

const makeRepairStream = (row: IV2SchemaIntegrityRepairResult) =>
  vi.fn<RepairTable>(async (_tableId, request, options) => {
    options?.onResult?.(
      request?.dryRun
        ? row
        : { ...row, preview: undefined, details: undefined, status: 'success', outcome: 'repaired' }
    );
  });

describe('integrity repair confirmation', () => {
  it('checks the project and repairs only the confirmed row after previewing an operation without SQL', async () => {
    const repairTable = makeRepairStream(operationPreview);
    const { checkBase, checkTable } = await openProjectIntegrity(repairTable);
    expect(checkBase).toHaveBeenCalledWith(
      'bse1',
      expect.objectContaining({ emptyStringTableId: 'tblOther' })
    );
    expect(checkTable).not.toHaveBeenCalled();

    const preview = await openPreview();
    expect(
      preview.getByText('Restore the stored link value from the existing relation.')
    ).toBeVisible();
    expect(preview.queryByText(`${integrity}.v2.repairPreviewSql`)).not.toBeInTheDocument();
    expect(preview.getByRole('button', { name: confirmLabel })).toBeEnabled();
    expect(repairTable).toHaveBeenCalledTimes(1);
    await userEvent.click(preview.getByRole('button', { name: 'common:actions.cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: previewTitle })).not.toBeInTheDocument()
    );
    expect(repairTable).toHaveBeenCalledTimes(1);

    const reopened = await openPreview();
    await userEvent.click(reopened.getByRole('button', { name: confirmLabel }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: previewTitle })).not.toBeInTheDocument()
    );
    const target = {
      fieldId: 'fld1',
      ruleId: 'storage_integrity:InvalidLinkReference',
      targetStatuses: ['warn', 'error'],
    };
    expect(repairTable.mock.calls.map(([tableId, request]) => [tableId, request])).toEqual([
      ['tbl1', { ...target, dryRun: true }],
      ['tbl1', { ...target, dryRun: true }],
      ['tbl1', target],
    ]);
  });

  it('still allows a native SQL preview when the check did not advertise automatic repair', async () => {
    const nativeIssue = {
      ...storageIssue,
      id: 'tbl1:fld1:fk_column:fld1',
      ruleId: 'fk_column:fld1',
      repair: undefined,
    };
    const sql = 'alter table "bse1"."tbl1" add column "foreign_key" text';
    const repairTable = makeRepairStream({
      ...nativeIssue,
      status: 'success',
      outcome: 'repaired',
      details: { statements: [{ sql }] },
    });
    await openProjectIntegrity(repairTable, nativeIssue);
    const preview = await openPreview();
    expect(preview.getByText(sql)).toBeVisible();
    await userEvent.click(preview.getByRole('button', { name: confirmLabel }));
    expect(repairTable).toHaveBeenLastCalledWith(
      'tbl1',
      expect.objectContaining({ fieldId: 'fld1', ruleId: nativeIssue.ruleId }),
      expect.anything()
    );
  });

  it.each([
    { ...storageIssue, status: 'success', outcome: 'unchanged', message: 'Schema already valid.' },
    {
      ...storageIssue,
      status: 'warn',
      outcome: 'manual',
      message: 'Restore the linked table first.',
    },
    {
      ...storageIssue,
      status: 'skipped',
      outcome: 'skipped',
      message: 'No matching issue remains.',
    },
  ] satisfies IV2SchemaIntegrityRepairResult[])(
    'keeps confirmation disabled for an unactionable $status preview',
    async (row) => {
      const repairTable = makeRepairStream(row);
      await openProjectIntegrity(repairTable);
      const preview = await openPreview();
      const confirm = preview.getByRole('button', { name: confirmLabel });
      expect(preview.getByText(row.message)).toBeVisible();
      expect(confirm).toBeDisabled();
      await userEvent.click(confirm);
      expect(repairTable).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps confirmation disabled when a streamed denial follows a repair plan', async () => {
    const repairTable = vi.fn<RepairTable>(async (_tableId, _request, options) => {
      options?.onResult?.(operationPreview);
      options?.onResult?.({
        id: 'error:unexpected',
        fieldId: '',
        fieldName: '',
        ruleId: 'unexpected',
        ruleDescription: 'Unexpected error',
        status: 'error',
        outcome: 'manual',
        message: 'Repair access denied',
        required: true,
        timestamp: 2,
      });
    });
    await openProjectIntegrity(repairTable);
    const preview = await openPreview();
    expect(preview.getByText('Repair access denied')).toBeVisible();
    expect(preview.getByRole('button', { name: confirmLabel })).toBeDisabled();
    expect(repairTable).toHaveBeenCalledTimes(1);
  });

  it('discards a partial preview when the server rejects access', async () => {
    const repairTable = vi.fn<RepairTable>(async (_tableId, _request, options) => {
      options?.onResult?.(operationPreview);
      throw new HttpError('Repair access denied', 403);
    });
    await openProjectIntegrity(repairTable);
    const preview = await openPreview();
    const confirm = preview.getByRole('button', { name: confirmLabel });
    expect(confirm).toBeDisabled();
    await userEvent.click(confirm);
    expect(repairTable).toHaveBeenCalledTimes(1);
    await userEvent.click(preview.getByRole('button', { name: 'common:actions.cancel' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Repair access denied');
  });
});
