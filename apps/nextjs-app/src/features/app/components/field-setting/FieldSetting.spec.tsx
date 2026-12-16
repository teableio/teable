import deCommon from '@teable/common-i18n/src/locales/de/common.json';
import deTable from '@teable/common-i18n/src/locales/de/table.json';
import type { IFieldOptionsRo, IFieldVo } from '@teable/core';
import {
  CellValueType,
  Colors,
  DbFieldType,
  defaultNumberFormatting,
  FieldAIActionType,
  FieldType,
  SingleNumberDisplayType,
  StatisticsFunc,
} from '@teable/core';
import type * as OpenApi from '@teable/openapi';
import type * as SdkHooks from '@teable/sdk/hooks';
import type { IOperationPreviewOkResponseDto } from '@teable/v2-contract-http/operationPreview';
import type { i18n as I18n } from 'i18next';
import { createInstance } from 'i18next';
import type * as NextI18next from 'next-i18next';
import { act } from 'react';
import { FieldSetting as FieldSettingDrawer } from '@/features/app/blocks/view/field/FieldSetting';
import { useFieldSettingStore } from '@/features/app/blocks/view/field/useFieldSettingStore';
import { render, screen, TestAnchorProvider, userEvent, waitFor, within } from '@/test-utils';
import { FieldSetting, FieldSettingBase, sanitizeLookupOptions } from './FieldSetting';
import { FieldOperator } from './type';

const fieldOperationMocks = vi.hoisted(() => ({
  createField: vi.fn(),
  convertField: vi.fn(),
  planFieldCreate: vi.fn(),
  planFieldConvert: vi.fn(),
  autoFillField: vi.fn(),
}));

const openapiMocks = vi.hoisted(() => ({
  getAggregation: vi.fn(),
  post: vi.fn(),
  useV2: false,
}));

const testTranslation = vi.hoisted<{ i18n?: I18n }>(() => ({}));

const updatedNumberFormatting = { ...defaultNumberFormatting, precision: 3 };
const barDisplay = {
  type: SingleNumberDisplayType.Bar,
  color: Colors.Blue,
  showValue: true,
  maxValue: 100,
};
const ringDisplay = { ...barDisplay, type: SingleNumberDisplayType.Ring };
const changeNumberFormatting = 'Mock change number formatting';
const showNumberAsRing = 'Mock show number as ring';
const clearNumberDisplay = 'Mock clear number display';
const confirmTitle = 'table:field.editor.confirmFieldChange';

const createPreview = (
  hostChecks?: Record<string, unknown>,
  outcome: IOperationPreviewOkResponseDto['data']['outcome'] = 'ready'
) => ({
  data: {
    ok: true,
    data: {
      operation: 'field.convert',
      outcome,
      effects: [],
      blockers: [],
      warnings: [],
      coverage: { known: [], unknown: [] },
      complexity: null,
      hostChecks,
      authorization: 'checked',
      observedAt: '2026-11-04T00:00:00.000Z',
      consistency: 'best-effort',
      requestDigest: `sha256:${'a'.repeat(64)}`,
      implementation: { plannerVersion: 'test', executionPath: 'test' },
    },
  } satisfies IOperationPreviewOkResponseDto,
});

vi.mock('next-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof NextI18next>();
  return {
    ...actual,
    useTranslation: (...args: Parameters<typeof actual.useTranslation>) => {
      const translation = actual.useTranslation(...args);
      const { i18n } = testTranslation;
      if (!i18n) return translation;
      const t = i18n.getFixedT(i18n.language);
      return Object.assign([t, i18n, true], { t, i18n, ready: true });
    },
  };
});

vi.mock('@teable/openapi', async (importOriginal) => {
  const actual = await importOriginal<typeof OpenApi>();
  return {
    ...actual,
    getAggregation: openapiMocks.getAggregation,
    getAxios: () => ({ post: openapiMocks.post }),
  };
});

vi.mock('@teable/sdk/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof SdkHooks>();
  return {
    ...actual,
    useBaseId: () => 'bseTest0000000001',
    useBase: () => ({ isCanary: openapiMocks.useV2 }),
    useTableId: () => 'tblTest0000000001',
    useView: () => ({ id: 'viwTest0000000001' }),
    useRowCount: () => 30,
    useFieldOperations: () => fieldOperationMocks,
  };
});
vi.mock('@/features/app/hooks/useEnv', () => ({ useEnv: () => ({ forceV2All: false }) }));

vi.mock('./DynamicFieldEditor', () => ({
  DynamicFieldEditor: ({
    field,
    onChange,
    onSave,
  }: {
    field: { name?: string; type?: string; isLookup?: boolean; options?: IFieldOptionsRo };
    onChange?: (field: unknown) => void;
    onSave?: () => void | Promise<void>;
  }) => (
    <div data-testid="dynamic-field-editor">
      <span data-testid="editor-field-name">{field.name ?? ''}</span>
      <span data-testid="editor-field-type">{field.type ?? ''}</span>
      <span data-testid="editor-field-is-lookup">{field.isLookup ? 'true' : 'false'}</span>
      <button
        type="button"
        onClick={() =>
          onChange?.({
            ...field,
            name: 'User',
            type: FieldType.User,
            options: {
              isMultiple: true,
              shouldNotify: true,
            },
            order: {
              viewId: 'viwTest0000000001',
              orderIndex: null,
            },
          })
        }
      >
        Mock polluted user field
      </button>
      <button
        type="button"
        onClick={() =>
          onChange?.({
            ...field,
            name: 'AI Reply',
            aiConfig: {
              type: FieldAIActionType.Customization,
              modelKey: 'gpt-5.5',
              prompt: 'Write a concise customer-service reply.',
              isAutoFill: true,
            },
          })
        }
      >
        Mock change AI config
      </button>
      <button
        type="button"
        onClick={() =>
          onChange?.({
            ...field,
            name: 'AI Image',
            type: FieldType.Attachment,
            aiConfig: {
              type: FieldAIActionType.ImageCustomization,
              modelKey: 'aiGateway@openai/gpt-image-2@teable',
              prompt: 'Generate an image from the referenced content.',
              isAutoFill: false,
              size: '1536x1024',
            },
          })
        }
      >
        Mock GPT image customization
      </button>
      <button
        type="button"
        onClick={() =>
          onChange?.({
            ...field,
            name: 'Calculated reply',
            type: FieldType.Formula,
            options: { expression: '1 + 2' },
          })
        }
      >
        Mock calculated field
      </button>
      <button
        type="button"
        onClick={() =>
          onChange?.({
            ...field,
            type: FieldType.SingleLineText,
            isLookup: true,
            isConditionalLookup: true,
            options: {},
            lookupOptions: {
              foreignTableId: 'tblTest0000000001',
              lookupFieldId: 'fldSource000000001',
              filter: {
                conjunction: 'and',
                filterSet: [
                  { fieldId: 'fldSource000000001', operator: 'contains', value: 'replied' },
                ],
              },
            },
          })
        }
      >
        Mock conditional lookup
      </button>
      <button type="button" onClick={() => onChange?.({ ...field, name: 'New name' })}>
        Mock rename field
      </button>
      {[
        { label: changeNumberFormatting, options: { formatting: updatedNumberFormatting } },
        { label: showNumberAsRing, options: { showAs: ringDisplay } },
        { label: clearNumberDisplay, options: { showAs: undefined } },
      ].map(({ label, options }) => (
        <button
          key={label}
          type="button"
          onClick={() => onChange?.({ ...field, options: { ...field.options, ...options } })}
        >
          {label}
        </button>
      ))}
      <button type="button" onClick={() => onSave?.()}>
        Mock editor save
      </button>
    </div>
  ),
}));

describe('FieldSettingBase', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    openapiMocks.useV2 = false;
    testTranslation.i18n = undefined;
  });

  afterEach(() => {
    act(() => useFieldSettingStore.getState().closeSetting());
  });

  it('disables save when editing target field is not available yet', () => {
    render(
      <FieldSettingBase
        visible
        field={undefined}
        operator={FieldOperator.Edit}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />
    );

    expect(screen.getByRole('button', { name: 'common:actions.save' })).toBeDisabled();
  });

  it('drops polluted local order before validating a new field', async () => {
    const onConfirm = vi.fn();
    render(
      <FieldSettingBase
        visible
        field={undefined}
        operator={FieldOperator.Insert}
        onCancel={() => undefined}
        onConfirm={onConfirm}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: 'Mock polluted user field' }));
    await userEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

    expect(onConfirm).toHaveBeenCalledWith({
      name: 'User',
      type: FieldType.User,
      options: {
        isMultiple: true,
        shouldNotify: true,
      },
    });
  });

  it('keeps save loading and blocks duplicate submissions until field creation settles', async () => {
    const confirmDeferred = Promise.withResolvers<void>();
    const onConfirm = vi.fn(() => confirmDeferred.promise);

    render(
      <FieldSettingBase
        visible
        field={undefined}
        operator={FieldOperator.Add}
        onCancel={() => undefined}
        onConfirm={onConfirm}
      />
    );

    const saveButton = screen.getByRole('button', { name: 'common:actions.save' });
    await userEvent.click(saveButton);

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(saveButton).toBeDisabled();
    expect(saveButton.querySelector('.animate-spin')).toBeInTheDocument();

    await userEvent.click(saveButton);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    await act(async () => {
      confirmDeferred.resolve();
      await confirmDeferred.promise;
    });

    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(saveButton.querySelector('.animate-spin')).not.toBeInTheDocument();
  });

  it('keeps the unsaved-changes save loading until field update settles', async () => {
    const confirmDeferred = Promise.withResolvers<void>();
    const onConfirm = vi.fn(() => confirmDeferred.promise);

    render(
      <FieldSettingBase
        visible
        field={undefined}
        operator={FieldOperator.Add}
        onCancel={() => undefined}
        onConfirm={onConfirm}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: 'Mock polluted user field' }));
    await userEvent.keyboard('{Escape}');

    const dialogTitle = await screen.findByText('table:field.editor.doSaveChanges');
    const dialog = dialogTitle.closest<HTMLElement>('[role="dialog"]')!;
    const dialogSaveButton = within(dialog).getByRole('button', {
      name: 'common:actions.save',
    });
    await userEvent.click(dialogSaveButton);

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(dialogSaveButton).toBeDisabled();
    expect(dialogSaveButton.querySelector('.animate-spin')).toBeInTheDocument();

    await act(async () => {
      confirmDeferred.resolve();
      await confirmDeferred.promise;
    });

    await waitFor(() => expect(dialogSaveButton).toBeEnabled());
  });

  it('hydrates local editor state when originField arrives after initial fallback render', () => {
    const lookupField = {
      id: 'fldLookup0000000001',
      name: 'Lookup Child Name',
      type: FieldType.SingleLineText,
      options: {},
      isLookup: true,
      cellValueType: CellValueType.String,
      isMultipleCellValue: false,
      dbFieldType: DbFieldType.Text,
      dbFieldName: 'Lookup_Child_Name',
    } as const;

    const { rerender } = render(
      <FieldSettingBase
        visible
        field={undefined}
        operator={FieldOperator.Edit}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />
    );

    expect(screen.getByTestId('editor-field-type')).toHaveTextContent(FieldType.SingleLineText);
    expect(screen.getByTestId('editor-field-name')).toHaveTextContent('');
    expect(screen.getByTestId('editor-field-is-lookup')).toHaveTextContent('false');

    rerender(
      <FieldSettingBase
        visible
        field={lookupField}
        operator={FieldOperator.Edit}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />
    );

    expect(screen.getByTestId('editor-field-name')).toHaveTextContent('Lookup Child Name');
    expect(screen.getByTestId('editor-field-type')).toHaveTextContent(FieldType.SingleLineText);
    expect(screen.getByTestId('editor-field-is-lookup')).toHaveTextContent('true');
  });

  it.each([false, true])(
    'waits for save before running AI fill (unified = %s)',
    async (unified) => {
      openapiMocks.useV2 = unified;
      const field = {
        id: 'fldTest0000000001',
        name: 'Reply',
        type: FieldType.SingleLineText,
        options: {},
        aiConfig: {
          type: FieldAIActionType.Customization,
          modelKey: 'old-model',
          prompt: 'Old prompt',
          isAutoFill: true,
        },
        cellValueType: CellValueType.String,
        isMultipleCellValue: false,
        dbFieldType: DbFieldType.Text,
        dbFieldName: 'Reply',
      } as const;
      const updatedField = {
        ...field,
        name: 'AI Reply',
        aiConfig: {
          type: FieldAIActionType.Customization,
          modelKey: 'gpt-5.5',
          prompt: 'Write a concise customer-service reply.',
          isAutoFill: true,
        },
      };
      const convertDeferred = Promise.withResolvers<typeof updatedField>();

      openapiMocks.getAggregation.mockResolvedValue({
        data: {
          aggregations: [
            {
              fieldId: field.id,
              total: { aggFunc: StatisticsFunc.Empty, value: 0 },
            },
            {
              fieldId: field.id,
              total: { aggFunc: StatisticsFunc.Filled, value: 30 },
            },
          ],
        },
      });
      fieldOperationMocks.planFieldConvert.mockResolvedValue({
        estimateTime: 0,
        linkFieldCount: 0,
      });
      fieldOperationMocks.convertField.mockReturnValue(convertDeferred.promise);
      fieldOperationMocks.autoFillField.mockResolvedValue(undefined);
      if (unified) openapiMocks.post.mockResolvedValueOnce(createPreview());

      render(
        <TestAnchorProvider>
          <FieldSetting
            visible
            field={field}
            operator={FieldOperator.Edit}
            onCancel={() => undefined}
            onConfirm={() => undefined}
          />
        </TestAnchorProvider>
      );

      await userEvent.click(screen.getByRole('button', { name: 'Mock change AI config' }));
      await userEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

      expect(
        await screen.findByText('table:field.aiConfig.autoFillConfirm.title')
      ).toBeInTheDocument();

      await userEvent.click(
        screen.getByRole('button', { name: 'table:field.aiConfig.autoFillConfirm.generateAll' })
      );

      if (unified) {
        const dialog = await screen.findByRole('dialog', { name: confirmTitle });
        const confirm = within(dialog).getByRole('button', { name: 'common:actions.confirm' });
        await waitFor(() => expect(confirm).toBeEnabled());
        expect(fieldOperationMocks.convertField).not.toHaveBeenCalled();
        expect(fieldOperationMocks.planFieldConvert).not.toHaveBeenCalled();
        await userEvent.click(confirm);
      } else {
        expect(fieldOperationMocks.planFieldConvert).toHaveBeenCalledTimes(1);
        expect(screen.getByText('table:field.aiConfig.autoFillConfirm.title')).toBeInTheDocument();
      }
      expect(fieldOperationMocks.convertField).toHaveBeenCalledTimes(1);
      expect(fieldOperationMocks.autoFillField).not.toHaveBeenCalled();

      await act(async () => {
        convertDeferred.resolve(updatedField);
        await convertDeferred.promise;
      });

      await waitFor(() => {
        expect(
          screen.queryByText('table:field.aiConfig.autoFillConfirm.title')
        ).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(fieldOperationMocks.autoFillField).toHaveBeenCalledWith({
          tableId: 'tblTest0000000001',
          fieldId: field.id,
          query: { viewId: 'viwTest0000000001', mode: 'all' },
        });
      });
    }
  );

  it('submits GPT Image 2 customization without prompt-controlled leftovers', async () => {
    fieldOperationMocks.planFieldCreate.mockResolvedValue({
      estimateTime: 0,
      linkFieldCount: 0,
    });
    fieldOperationMocks.createField.mockResolvedValue({
      id: 'fldCreated000000001',
      name: 'AI Image',
      type: FieldType.Attachment,
      aiConfig: {
        type: FieldAIActionType.ImageCustomization,
        modelKey: 'aiGateway@openai/gpt-image-2@teable',
        prompt: 'Generate an image from the referenced content.',
        isAutoFill: false,
        size: '1536x1024',
      },
    });

    render(
      <TestAnchorProvider>
        <FieldSetting
          visible
          field={undefined}
          operator={FieldOperator.Add}
          onCancel={() => undefined}
          onConfirm={() => undefined}
        />
      </TestAnchorProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: 'Mock GPT image customization' }));
    await userEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));

    expect(fieldOperationMocks.createField).toHaveBeenCalledWith({
      tableId: 'tblTest0000000001',
      fieldRo: expect.objectContaining({
        name: 'AI Image',
        type: FieldType.Attachment,
        viewId: 'viwTest0000000001',
        aiConfig: {
          type: FieldAIActionType.ImageCustomization,
          modelKey: 'aiGateway@openai/gpt-image-2@teable',
          prompt: 'Generate an image from the referenced content.',
          isAutoFill: false,
          size: '1536x1024',
        },
      }),
    });
  });

  const editableField = {
    id: 'fldTest0000000001',
    name: 'Reply',
    type: FieldType.SingleLineText,
    options: {},
    cellValueType: CellValueType.String,
    isMultipleCellValue: false,
    dbFieldType: DbFieldType.Text,
    dbFieldName: 'Reply',
  } as const;
  const conditionalRollup = {
    ...editableField,
    type: FieldType.ConditionalRollup,
    cellValueType: CellValueType.Number,
    dbFieldType: DbFieldType.Real,
    options: {
      foreignTableId: 'tblTest0000000001',
      lookupFieldId: 'fldSource000000001',
      filter: {
        conjunction: 'and',
        filterSet: [{ fieldId: 'fldSource000000001', operator: 'isGreater', value: 10 }],
      },
      expression: 'sum({values})',
      formatting: defaultNumberFormatting,
      showAs: barDisplay,
    },
  } satisfies IFieldVo;
  const safePlan = { estimateTime: 0, updateCellCount: 0 };
  const riskyPlan = {
    ...safePlan,
    computationRisk: {
      reasons: ['deepDependency', 'formulaKey'],
      rowCount: 15000,
      strategy: 'standard',
    },
  } satisfies OpenApi.IPlanFieldVo;
  const failedPlan = { ...safePlan, riskAssessmentFailed: true } satisfies OpenApi.IPlanFieldVo;
  const riskTitle = 'table:field.editor.computationRisk.title';
  const riskEstimate = 'table:field.editor.computationRisk.estimatedRows';
  const riskUnavailable = 'table:field.editor.computationRisk.assessmentFailed';
  const adjust = 'table:field.editor.computationRisk.adjust';
  const saveAnyway = 'table:field.editor.computationRisk.saveAnyway';
  const impactKey = 'table:field.editor.computationRisk.impact';
  const runBackground = `${impactKey}.runBackground`;
  const calculatedField = 'Mock calculated field';
  const save = 'common:actions.save';

  it.each([
    { operator: FieldOperator.Add, placement: { viewId: 'viwTest0000000001' } },
    {
      operator: FieldOperator.Insert,
      placement: { order: { viewId: 'viwTest0000000001', orderIndex: 2 } },
    },
  ])(
    'lets users adjust and explicitly proceed with a risky $operator',
    async ({ operator, placement }) => {
      fieldOperationMocks.planFieldCreate
        .mockResolvedValueOnce(riskyPlan)
        .mockResolvedValueOnce(riskyPlan);
      fieldOperationMocks.createField.mockResolvedValue(editableField);
      render(
        <TestAnchorProvider>
          <FieldSetting visible operator={operator} order={2} />
        </TestAnchorProvider>
      );
      await userEvent.click(screen.getByRole('button', { name: calculatedField }));
      if (operator === FieldOperator.Insert) {
        await userEvent.keyboard('{Escape}');
        const dirtyTitle = await screen.findByText('table:field.editor.doSaveChanges');
        const dirtyDialog = dirtyTitle.closest<HTMLElement>('[role="dialog"]')!;
        await userEvent.click(within(dirtyDialog).getByRole('button', { name: save }));
      } else {
        await userEvent.click(screen.getByRole('button', { name: save }));
      }
      expect(await screen.findByRole('heading', { name: riskTitle })).toBeVisible();
      expect(
        screen.getByText('table:field.editor.computationRisk.reasons.formulaKey')
      ).toBeVisible();
      const extra = screen.getByText('table:field.editor.computationRisk.reasons.deepDependency');
      expect(extra).not.toBeVisible();
      await userEvent.click(screen.getByText('table:field.editor.computationRisk.moreSuggestions'));
      expect(extra).toBeVisible();
      expect(screen.getByText(riskEstimate)).toBeVisible();
      expect(fieldOperationMocks.createField).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole('button', { name: adjust }));
      expect(screen.queryByText(riskTitle)).not.toBeInTheDocument();
      expect(screen.queryByText('table:field.editor.doSaveChanges')).not.toBeInTheDocument();
      expect(screen.getByTestId('editor-field-name')).toHaveTextContent('Calculated reply');
      expect(fieldOperationMocks.createField).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole('button', { name: save }));
      await userEvent.click(await screen.findByRole('button', { name: saveAnyway }));
      expect(fieldOperationMocks.planFieldCreate).toHaveBeenCalledTimes(2);
      expect(fieldOperationMocks.createField).toHaveBeenCalledExactlyOnceWith({
        tableId: 'tblTest0000000001',
        fieldRo: { ...fieldOperationMocks.planFieldCreate.mock.calls[1][0].fieldRo, ...placement },
      });
    }
  );

  it.each([
    { operator: FieldOperator.Add, placement: { viewId: 'viwTest0000000001' } },
    {
      operator: FieldOperator.Insert,
      placement: { order: { viewId: 'viwTest0000000001', orderIndex: 2 } },
    },
    { operator: FieldOperator.Edit, placement: {} },
  ])(
    'keeps a legacy $operator draft unsaved until the failed assessment is confirmed',
    async ({ operator, placement }) => {
      const editing = operator === FieldOperator.Edit;
      const plan = editing
        ? fieldOperationMocks.planFieldConvert
        : fieldOperationMocks.planFieldCreate;
      const saveField = editing
        ? fieldOperationMocks.convertField
        : fieldOperationMocks.createField;
      const onConfirm = vi.fn();
      plan.mockResolvedValueOnce(failedPlan).mockResolvedValueOnce(failedPlan);
      saveField.mockResolvedValueOnce(editableField);
      render(
        <TestAnchorProvider>
          <FieldSetting
            visible
            field={editing ? editableField : undefined}
            operator={operator}
            order={2}
            onConfirm={onConfirm}
          />
        </TestAnchorProvider>
      );
      await userEvent.click(screen.getByRole('button', { name: calculatedField }));
      await userEvent.keyboard('{Escape}');
      const draftTitle = 'table:field.editor.doSaveChanges';
      const draftDialog = await screen.findByRole('dialog', { name: draftTitle });
      await userEvent.click(within(draftDialog).getByRole('button', { name: save }));

      const review = await screen.findByRole('dialog', { name: confirmTitle });
      expect(within(review).getByText(riskUnavailable)).toBeVisible();
      expect(within(review).queryByRole('button', { name: 'common:actions.confirm' })).toBeNull();
      expect(saveField).not.toHaveBeenCalled();
      expect(onConfirm).not.toHaveBeenCalled();

      await userEvent.click(within(review).getByRole('button', { name: adjust }));
      expect(screen.queryByText(draftTitle)).not.toBeInTheDocument();
      expect(screen.queryByText(riskUnavailable)).not.toBeInTheDocument();
      expect(screen.getByTestId('editor-field-name')).toHaveTextContent('Calculated reply');
      expect(saveField).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole('button', { name: save }));
      const retryReview = await screen.findByRole('dialog', { name: confirmTitle });
      expect(saveField).not.toHaveBeenCalled();
      await userEvent.click(within(retryReview).getByRole('button', { name: saveAnyway }));
      await waitFor(() => expect(onConfirm).toHaveBeenCalledExactlyOnceWith(editableField));
      expect(saveField).toHaveBeenCalledExactlyOnceWith({
        tableId: 'tblTest0000000001',
        ...(editing ? { fieldId: editableField.id } : {}),
        fieldRo: expect.objectContaining({
          name: 'Calculated reply',
          type: FieldType.Formula,
          options: { expression: '1 + 2' },
          ...placement,
        }),
      });
    }
  );

  it.each([
    { rows: 20_000, level: 'medium', execution: 'sync' },
    { rows: 100_000, level: 'critical', execution: 'blocked' },
  ] as const)(
    'reviews a $rows-row create with a restricted source',
    async ({ rows, level, execution }) => {
      fieldOperationMocks.planFieldCreate.mockResolvedValueOnce({
        ...failedPlan,
        computationRisk: {
          reasons: ['largeBackfill'],
          rowCount: rows,
          strategy: 'standard',
          impact: { level, execution, recalculationRows: rows },
        },
      });
      fieldOperationMocks.createField.mockResolvedValueOnce(editableField);
      render(
        <TestAnchorProvider>
          <FieldSetting visible operator={FieldOperator.Add} />
        </TestAnchorProvider>
      );

      await userEvent.click(screen.getByRole('button', { name: calculatedField }));
      await userEvent.click(screen.getByRole('button', { name: save }));
      const dialog = await screen.findByRole('dialog', { name: confirmTitle });
      const review = within(dialog);
      expect(review.getByText(`${impactKey}.rows`)).toBeVisible();
      expect(review.getByText(`${impactKey}.unknownScope`)).toBeVisible();
      await waitFor(() => expect(dialog).toHaveFocus());
      await userEvent.keyboard('{Enter}');
      expect(fieldOperationMocks.createField).not.toHaveBeenCalled();
      if (execution === 'blocked') {
        expect(review.getByText(`${impactKey}.blocked`)).toBeVisible();
        expect(review.queryByRole('button', { name: saveAnyway })).toBeNull();
        expect(review.queryByRole('button', { name: runBackground })).toBeNull();
        expect(review.queryByRole('button', { name: 'common:actions.confirm' })).toBeNull();
        await userEvent.click(review.getByRole('button', { name: adjust }));
        expect(fieldOperationMocks.createField).not.toHaveBeenCalled();
      } else {
        await userEvent.click(review.getByRole('button', { name: saveAnyway }));
        expect(fieldOperationMocks.createField).toHaveBeenCalledTimes(1);
      }
    }
  );

  it.each([false, 'true'])('saves directly for a legacy assessment flag of %j', async (flag) => {
    fieldOperationMocks.planFieldCreate.mockResolvedValueOnce({
      ...safePlan,
      riskAssessmentFailed: flag,
    });
    fieldOperationMocks.createField.mockResolvedValueOnce(editableField);
    render(
      <TestAnchorProvider>
        <FieldSetting visible operator={FieldOperator.Add} />
      </TestAnchorProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: calculatedField }));
    await userEvent.click(screen.getByRole('button', { name: save }));
    expect(screen.queryByText(riskUnavailable)).not.toBeInTheDocument();
    expect(fieldOperationMocks.createField).toHaveBeenCalledTimes(1);
  });

  it.each([FieldOperator.Add, FieldOperator.Insert])(
    'keeps a reopened %s draft after an earlier create completes',
    async (operator) => {
      const firstCreate = Promise.withResolvers<IFieldVo>();
      fieldOperationMocks.planFieldCreate
        .mockResolvedValue(safePlan)
        .mockResolvedValueOnce(riskyPlan);
      fieldOperationMocks.createField
        .mockResolvedValue(editableField)
        .mockReturnValueOnce(firstCreate.promise);
      render(
        <TestAnchorProvider>
          <button
            type="button"
            onClick={() => useFieldSettingStore.getState().openSetting({ operator, order: 2 })}
          >
            Open field settings
          </button>
          <FieldSettingDrawer />
        </TestAnchorProvider>
      );
      const open = screen.getByRole('button', { name: 'Open field settings' });
      await userEvent.click(open);
      await userEvent.click(screen.getByRole('button', { name: calculatedField }));
      await userEvent.click(screen.getByRole('button', { name: save }));
      await userEvent.click(await screen.findByRole('button', { name: saveAnyway }));
      expect(fieldOperationMocks.createField).toHaveBeenCalledTimes(1);

      await userEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));
      await userEvent.click(open);
      await userEvent.click(screen.getByRole('button', { name: 'Mock polluted user field' }));
      await act(async () => firstCreate.resolve(editableField));
      expect(screen.getByTestId('editor-field-name')).toHaveTextContent('User');

      await userEvent.click(screen.getByRole('button', { name: save }));
      await waitFor(() =>
        expect(screen.queryByTestId('dynamic-field-editor')).not.toBeInTheDocument()
      );
      expect(fieldOperationMocks.createField).toHaveBeenLastCalledWith({
        tableId: 'tblTest0000000001',
        fieldRo: expect.objectContaining({ type: FieldType.User, name: 'User' }),
      });
    }
  );

  it.each([
    { change: changeNumberFormatting, options: { formatting: updatedNumberFormatting } },
    { change: showNumberAsRing, options: { showAs: ringDisplay } },
    { change: clearNumberDisplay, options: { showAs: undefined } },
  ])('warns before a conditional rollup backfill for $change', async ({ change, options }) => {
    openapiMocks.useV2 = true;
    fieldOperationMocks.convertField.mockResolvedValue(conditionalRollup);
    openapiMocks.post.mockResolvedValueOnce(
      createPreview({ computationRisk: riskyPlan.computationRisk })
    );
    render(
      <TestAnchorProvider>
        <FieldSetting visible field={conditionalRollup} operator={FieldOperator.Edit} />
      </TestAnchorProvider>
    );
    await userEvent.click(screen.getByRole('button', { name: change }));
    await userEvent.click(screen.getByRole('button', { name: save }));
    expect(await screen.findByRole('heading', { name: riskTitle })).toBeVisible();
    expect(fieldOperationMocks.convertField).not.toHaveBeenCalled();

    const proceed = screen.getByRole('button', { name: saveAnyway });
    await waitFor(() => expect(proceed).toBeEnabled());
    await userEvent.click(proceed);
    const expectedOptions = { ...conditionalRollup.options, ...options };
    expect(fieldOperationMocks.planFieldConvert).not.toHaveBeenCalled();
    expect(fieldOperationMocks.convertField).toHaveBeenCalledExactlyOnceWith({
      tableId: 'tblTest0000000001',
      fieldId: conditionalRollup.id,
      fieldRo: expect.objectContaining({ options: expectedOptions }),
    });
  });

  it('uses a single unified preview for an ordinary formula and waits for it before saving', async () => {
    openapiMocks.useV2 = true;
    const preview = Promise.withResolvers<{ data: IOperationPreviewOkResponseDto }>();
    openapiMocks.post.mockReturnValueOnce(preview.promise);
    fieldOperationMocks.convertField.mockResolvedValue(editableField);
    render(
      <TestAnchorProvider>
        <FieldSetting visible field={editableField} operator={FieldOperator.Edit} />
      </TestAnchorProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: calculatedField }));
    await userEvent.click(screen.getByRole('button', { name: save }));
    const dialog = await screen.findByRole('dialog', { name: confirmTitle });
    const confirm = within(dialog).getByRole('button', { name: 'common:actions.confirm' });
    expect(confirm).toBeDisabled();
    await userEvent.click(confirm);
    expect(fieldOperationMocks.convertField).not.toHaveBeenCalled();

    await act(async () => preview.resolve(createPreview()));
    await waitFor(() => expect(confirm).toBeEnabled());
    await userEvent.click(confirm);

    const formula = expect.objectContaining({
      type: FieldType.Formula,
      options: { expression: '1 + 2' },
    });
    expect(openapiMocks.post).toHaveBeenCalledExactlyOnceWith(
      '/v2/operations/preview',
      {
        operation: 'field.convert',
        input: {
          inputFormat: 'field-openapi',
          baseId: 'bseTest0000000001',
          tableId: 'tblTest0000000001',
          fieldId: editableField.id,
          field: formula,
        },
        options: { detail: 'full' },
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(fieldOperationMocks.planFieldConvert).not.toHaveBeenCalled();
    expect(fieldOperationMocks.convertField).toHaveBeenCalledExactlyOnceWith({
      tableId: 'tblTest0000000001',
      fieldId: editableField.id,
      fieldRo: openapiMocks.post.mock.calls[0][1].input.field,
    });
  });

  it.each([
    {
      label: 'computation risk',
      hostChecks: { computationRisk: { reasons: ['largeSelfLookup'], strategy: 'bounded' } },
      warning: riskTitle,
    },
    {
      label: 'assessment failure',
      hostChecks: { riskAssessmentFailed: true },
      warning: riskUnavailable,
    },
    {
      label: 'malformed host checks',
      hostChecks: { computationRisk: { reasons: [] }, riskAssessmentFailed: 'true' },
      warning: undefined,
    },
  ])('handles $label in the unified preview', async ({ hostChecks, warning }) => {
    openapiMocks.useV2 = true;
    openapiMocks.post.mockResolvedValueOnce(createPreview(hostChecks));
    const conversion = Promise.withResolvers<IFieldVo>();
    fieldOperationMocks.convertField.mockReturnValueOnce(conversion.promise);
    render(
      <TestAnchorProvider>
        <FieldSetting visible field={editableField} operator={FieldOperator.Edit} />
      </TestAnchorProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: 'Mock conditional lookup' }));
    await userEvent.click(screen.getByRole('button', { name: save }));
    const proceed = await screen.findByRole('button', {
      name: warning ? saveAnyway : 'common:actions.confirm',
    });
    await waitFor(() => expect(proceed).toBeEnabled());
    if (warning) {
      expect(screen.getByText(warning)).toBeVisible();
      expect(screen.getByRole('button', { name: adjust })).toBeVisible();
    } else {
      expect(screen.queryByText(riskTitle)).not.toBeInTheDocument();
      expect(screen.queryByText(riskUnavailable)).not.toBeInTheDocument();
    }
    expect(screen.queryByText(riskEstimate)).not.toBeInTheDocument();
    expect(fieldOperationMocks.convertField).not.toHaveBeenCalled();
    await userEvent.click(proceed);
    const saving = await screen.findByRole('button', { name: save });
    expect(saving).toHaveAttribute('aria-busy', 'true');
    expect(saving).toBeDisabled();
    expect(screen.getByRole('button', { name: 'common:actions.cancel' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText('table:field.editor.doSaveChanges')).not.toBeInTheDocument();
    await act(async () => conversion.resolve(editableField));
    await waitFor(() => expect(saving).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
    expect(fieldOperationMocks.planFieldConvert).not.toHaveBeenCalled();
    expect(fieldOperationMocks.convertField).toHaveBeenCalledExactlyOnceWith({
      tableId: 'tblTest0000000001',
      fieldId: editableField.id,
      fieldRo: expect.objectContaining({ isLookup: true, isConditionalLookup: true }),
    });
  });

  it('shows localized recalculation scope and runs the advised background save', async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'de',
      ns: ['common', 'table'],
      defaultNS: 'common',
      fallbackLng: false,
      interpolation: { escapeValue: false },
      resources: { de: { common: deCommon, table: deTable } },
    });
    testTranslation.i18n = i18n;
    openapiMocks.useV2 = true;
    openapiMocks.post.mockResolvedValueOnce(
      createPreview({
        computationRisk: {
          ...riskyPlan.computationRisk,
          rowCount: 25000,
          impact: {
            level: 'high',
            execution: 'background',
            recalculationRows: 1200,
            affectedTables: 2,
            downstreamFields: 0,
            durationMs: { min: 1500, max: 4500 },
          },
        },
      })
    );
    fieldOperationMocks.convertField.mockResolvedValue(editableField);
    render(
      <TestAnchorProvider>
        <FieldSetting visible field={editableField} operator={FieldOperator.Edit} />
      </TestAnchorProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: calculatedField }));
    await userEvent.click(screen.getByRole('button', { name: deCommon.actions.save }));
    const { computationRisk, confirmFieldChange } = deTable.field.editor;
    const { impact } = computationRisk;
    const dialog = within(await screen.findByRole('dialog', { name: confirmFieldChange }));
    const background = await dialog.findByRole('button', { name: impact.runBackground });
    expect(dialog.getByText(impact.high)).toBeVisible();
    expect(dialog.getByText(impact.background)).toBeVisible();
    expect(dialog.getByText(impact.rows.replace('{{rows}}', '1.200'))).toBeVisible();
    expect(dialog.getByText(impact.tables.replace('{{count}}', '2'))).toBeVisible();
    expect(dialog.getByText(impact.downstream.replace('{{count}}', '0'))).toBeVisible();
    expect(dialog.getByText(/1,5\s*Sek.* bis 4,5\s*Sek/)).toBeVisible();
    expect(dialog.queryByText(/25\.000/)).not.toBeInTheDocument();
    expect(
      dialog.queryByRole('button', { name: computationRisk.saveAnyway })
    ).not.toBeInTheDocument();
    expect(fieldOperationMocks.convertField).not.toHaveBeenCalled();
    await userEvent.click(background);
    expect(fieldOperationMocks.convertField).toHaveBeenCalledExactlyOnceWith({
      tableId: 'tblTest0000000001',
      fieldId: editableField.id,
      fieldRo: openapiMocks.post.mock.calls[0][1].input.field,
    });
  });

  it('keeps background save disabled when the unified preview blocks the change', async () => {
    openapiMocks.useV2 = true;
    openapiMocks.post.mockResolvedValueOnce(
      createPreview(
        {
          computationRisk: {
            ...riskyPlan.computationRisk,
            impact: { level: 'high', execution: 'background' },
          },
        },
        'blocked'
      )
    );
    render(
      <TestAnchorProvider>
        <FieldSetting visible field={editableField} operator={FieldOperator.Edit} />
      </TestAnchorProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: calculatedField }));
    await userEvent.click(screen.getByRole('button', { name: save }));
    const dialog = await screen.findByRole('dialog', { name: confirmTitle });
    const background = await within(dialog).findByRole('button', { name: runBackground });
    expect(background).toBeDisabled();
    await waitFor(() => expect(dialog).toHaveFocus());
    await userEvent.keyboard('{Enter}');
    expect(dialog).toBeVisible();
    act(() => background.click());
    expect(fieldOperationMocks.convertField).not.toHaveBeenCalled();
  });

  it.each([
    { scope: 'complete', affectedTables: 1, downstreamFields: 0 },
    { scope: 'incomplete', affectedTables: undefined, downstreamFields: undefined },
  ])(
    'qualifies synchronous recalculation advice when the scope is $scope',
    async ({ scope, affectedTables, downstreamFields }) => {
      openapiMocks.useV2 = true;
      const scopeIncomplete = scope === 'incomplete';
      openapiMocks.post.mockResolvedValueOnce(
        createPreview({
          riskAssessmentFailed: scopeIncomplete,
          computationRisk: {
            ...riskyPlan.computationRisk,
            reasons: ['largeBackfill'],
            impact: {
              level: 'medium',
              execution: 'sync',
              affectedTables,
              downstreamFields,
              durationMs: scopeIncomplete ? { min: 1500, max: 4500 } : undefined,
            },
          },
        })
      );
      fieldOperationMocks.convertField.mockResolvedValue(editableField);
      render(
        <TestAnchorProvider>
          <FieldSetting visible field={editableField} operator={FieldOperator.Edit} />
        </TestAnchorProvider>
      );

      await userEvent.click(screen.getByRole('button', { name: calculatedField }));
      await userEvent.click(screen.getByRole('button', { name: 'Mock editor save' }));
      const dialog = await screen.findByRole('dialog', { name: confirmTitle });
      const review = within(dialog);
      const proceed = await review.findByRole('button', { name: saveAnyway });
      expect(review.getByText(`${impactKey}.medium`)).toBeVisible();
      expect(review.getByText(`${impactKey}.unknownRows`)).toBeVisible();
      if (scopeIncomplete) {
        expect(review.getByText(`${impactKey}.unknownScope`)).toBeVisible();
        expect(review.getByText(`${impactKey}.duration`)).toBeVisible();
        expect(review.queryByText(`${impactKey}.sync`)).not.toBeInTheDocument();
      } else {
        expect(review.getByText(`${impactKey}.sync`)).toBeVisible();
        expect(review.getByText(`${impactKey}.unknownDuration`)).toBeVisible();
        expect(review.queryByText(`${impactKey}.unknownScope`)).not.toBeInTheDocument();
      }
      expect(
        review.getByText('table:field.editor.computationRisk.reasons.largeBackfill')
      ).toBeVisible();
      expect(review.queryByRole('button', { name: runBackground })).not.toBeInTheDocument();
      expect(proceed).toBeEnabled();
      await waitFor(() => expect(dialog).toHaveFocus());
      await userEvent.keyboard('{Enter}');
      expect(dialog).toBeVisible();
      expect(fieldOperationMocks.convertField).not.toHaveBeenCalled();
      await userEvent.click(proceed);
      expect(fieldOperationMocks.convertField).toHaveBeenCalledTimes(1);
    }
  );

  it('blocks a critical save from the editor and returns keyboard focus without losing the draft', async () => {
    openapiMocks.useV2 = true;
    openapiMocks.post.mockResolvedValueOnce(
      createPreview({
        riskAssessmentFailed: true,
        computationRisk: {
          reasons: ['downstreamBackfill'],
          strategy: 'standard',
          impact: { level: 'critical', execution: 'blocked' },
        },
      })
    );
    const onConfirm = vi.fn();
    render(
      <TestAnchorProvider>
        <FieldSetting
          visible
          field={editableField}
          operator={FieldOperator.Edit}
          onConfirm={onConfirm}
        />
      </TestAnchorProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: calculatedField }));
    const editorSave = screen.getByRole('button', { name: 'Mock editor save' });
    const saveButton = screen.getByRole('button', { name: save });
    await userEvent.click(editorSave);
    const dialog = await screen.findByRole('dialog', { name: confirmTitle });
    expect(await within(dialog).findByText(`${impactKey}.blocked`)).toBeVisible();
    expect(within(dialog).getByText(`${impactKey}.critical`)).toBeVisible();
    expect(within(dialog).getByText(`${impactKey}.unknownScope`)).toBeVisible();
    expect(
      within(dialog).getByText('table:field.editor.computationRisk.reasons.downstreamBackfill')
    ).toBeVisible();
    expect(within(dialog).queryByText(riskUnavailable)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: saveAnyway })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: runBackground })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'common:actions.confirm' })).toBeNull();
    await waitFor(() => expect(dialog).toHaveFocus());
    await userEvent.keyboard('{Enter}');
    expect(dialog).toBeVisible();
    // Exercise both editor save entry points while the review owns focus.
    act(() => {
      editorSave.click();
      saveButton.click();
    });

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: confirmTitle })).toBeNull());
    expect(screen.getByTestId('editor-field-name')).toHaveTextContent('Calculated reply');
    await waitFor(() => expect(saveButton).toHaveFocus());
    expect(openapiMocks.post).toHaveBeenCalledTimes(1);
    expect(fieldOperationMocks.convertField).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('keeps the edit blocked when the unified preview fails', async () => {
    openapiMocks.useV2 = true;
    openapiMocks.post.mockRejectedValueOnce(new Error('Preview unavailable'));
    render(
      <TestAnchorProvider>
        <FieldSetting visible field={editableField} operator={FieldOperator.Edit} />
      </TestAnchorProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: calculatedField }));
    await userEvent.click(screen.getByRole('button', { name: save }));
    const dialog = await screen.findByRole('dialog', { name: confirmTitle });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('operationPreview.failed');
    const confirm = within(dialog).getByRole('button', { name: 'common:actions.confirm' });
    expect(confirm).toBeDisabled();
    await waitFor(() => expect(dialog).toHaveFocus());
    await userEvent.keyboard('{Enter}');
    expect(dialog).toBeVisible();
    await userEvent.click(confirm);
    expect(fieldOperationMocks.convertField).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'risk warning', latePlan: riskyPlan, warning: riskTitle },
    { label: 'assessment failure', latePlan: failedPlan, warning: riskUnavailable },
  ])(
    'discards a late $label after the draft changes and uses the new plan',
    async ({ latePlan, warning }) => {
      const assessment = Promise.withResolvers<OpenApi.IPlanFieldVo>();
      fieldOperationMocks.planFieldCreate
        .mockReturnValueOnce(assessment.promise)
        .mockResolvedValueOnce(safePlan);
      fieldOperationMocks.createField.mockResolvedValue(editableField);
      render(
        <TestAnchorProvider>
          <FieldSetting visible operator={FieldOperator.Add} />
        </TestAnchorProvider>
      );
      await userEvent.click(screen.getByRole('button', { name: calculatedField }));
      const saveButton = screen.getByRole('button', { name: save });
      await userEvent.click(saveButton);
      await userEvent.click(screen.getByRole('button', { name: 'Mock polluted user field' }));
      await act(async () => assessment.resolve(latePlan));
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
      expect(fieldOperationMocks.createField).not.toHaveBeenCalled();

      await userEvent.click(saveButton);
      expect(fieldOperationMocks.createField).toHaveBeenCalledExactlyOnceWith({
        tableId: 'tblTest0000000001',
        fieldRo: expect.objectContaining({ type: FieldType.User, name: 'User' }),
      });
    }
  );

  it.each([
    { field: editableField, change: 'Mock polluted user field' },
    {
      field: { ...editableField, type: FieldType.Formula, options: { expression: '1 + 2' } },
      change: 'Mock rename field',
    },
    {
      field: {
        ...editableField,
        type: FieldType.Formula,
        cellValueType: CellValueType.Number,
        dbFieldType: DbFieldType.Real,
        options: { expression: '1 + 2', formatting: defaultNumberFormatting },
      },
      change: changeNumberFormatting,
    },
    { field: conditionalRollup, change: 'Mock rename field' },
  ])(
    'uses unified conversion in CE without a separate risk plan for $change',
    async ({ field, change }) => {
      openapiMocks.useV2 = true;
      fieldOperationMocks.convertField.mockResolvedValue(field);
      openapiMocks.post.mockResolvedValueOnce(createPreview());
      render(
        <TestAnchorProvider>
          <FieldSetting visible field={field} operator={FieldOperator.Edit} />
        </TestAnchorProvider>
      );
      await userEvent.click(screen.getByRole('button', { name: change }));
      await userEvent.click(screen.getByRole('button', { name: save }));
      const title = await screen.findByText(confirmTitle);
      const dialog = title.closest<HTMLElement>('[role="dialog"]')!;
      const confirm = within(dialog).getByRole('button', { name: 'common:actions.confirm' });
      await waitFor(() => expect(confirm).toBeEnabled());
      expect(within(dialog).queryByRole('checkbox')).toBeNull();
      await userEvent.click(confirm);
      await waitFor(() => expect(fieldOperationMocks.convertField).toHaveBeenCalledTimes(1));
      expect(openapiMocks.post).toHaveBeenCalledTimes(1);
      expect(openapiMocks.post.mock.calls[0][1].input).toEqual({
        inputFormat: 'field-openapi',
        baseId: 'bseTest0000000001',
        tableId: 'tblTest0000000001',
        fieldId: field.id,
        field: fieldOperationMocks.convertField.mock.calls[0][0].fieldRo,
      });
      expect(fieldOperationMocks.planFieldConvert).not.toHaveBeenCalled();
    }
  );
});

describe('lookup option persistence', () => {
  it.each([true, false])('preserves isUnique=%s when saving a link lookup', (isUnique) => {
    const options = {
      foreignTableId: 'tblForeign000000001',
      linkFieldId: 'fldLink00000000001',
      lookupFieldId: 'fldSource000000001',
      isUnique,
    };
    expect(sanitizeLookupOptions(options)).toEqual(options);
  });

  it.each([true, false])('preserves isUnique=%s when saving a conditional lookup', (isUnique) => {
    const options = {
      foreignTableId: 'tblForeign000000001',
      lookupFieldId: 'fldSource000000001',
      filter: { conjunction: 'and' as const, filterSet: [] },
      isUnique,
    };
    expect(sanitizeLookupOptions(options)).toEqual(options);
  });
});
