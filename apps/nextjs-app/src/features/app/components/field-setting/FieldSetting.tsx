import type {
  IFieldRo,
  IFieldVo,
  ILookupConditionalOptions,
  ILookupLinkOptions,
  ILookupOptionsRo,
  ILookupOptionsVo,
} from '@teable/core';
import {
  validateFieldOptions,
  convertFieldRoSchema,
  createFieldRoSchema,
  FieldType,
  getOptionsSchema,
  isConditionalLookupOptions,
  isLinkLookupOptions,
  StatisticsFunc,
} from '@teable/core';
import {
  BaseNodeResourceType,
  fieldComputationRiskSchema,
  type IBaseNodeTableResourceMeta,
  type IPlanFieldConvertVo,
  getAggregation,
  updateFieldPeriodicRefresh,
} from '@teable/openapi';
import {
  useBase,
  useBaseId,
  useTableId,
  useView,
  useFieldOperations,
  useRowCount,
} from '@teable/sdk/hooks';
import { ConfirmDialog, Spin } from '@teable/ui-lib/base';
import { Button } from '@teable/ui-lib/shadcn/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@teable/ui-lib/shadcn/ui/dialog';
import { Sheet, SheetContent } from '@teable/ui-lib/shadcn/ui/sheet';
import { toast } from '@teable/ui-lib/shadcn/ui/sonner';
import { isEqual } from 'lodash';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'next-i18next';
import type { Ref } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fromZodError } from 'zod-validation-error';
import {
  OperationPreviewPanel,
  useOperationPreview,
} from '@/features/app/components/operation-preview';
import { useEnv } from '@/features/app/hooks/useEnv';
import { tableConfig } from '@/features/i18n/table.config';
import { FieldDeleteImpact, useFieldImpactConfirmation } from '@overridable/FieldDeleteImpact';
import { useBaseNodeContext } from '../../blocks/base/base-node/hooks/useBaseNodeContext';
import { DynamicFieldGraph } from '../../blocks/graph/DynamicFieldGraph';
import { ProgressBar } from '../../blocks/graph/ProgressBar';
import { LoginAppWarning } from '../../components/LoginAppWarning';
import { ComputationRiskWarning } from './ComputationImpact';
import type { AiAutoFillMode } from './dialog/AiAutoFillDialog';
import { AiAutoFillDialog } from './dialog/AiAutoFillDialog';
import { DynamicFieldEditor } from './DynamicFieldEditor';
import { useDefaultFieldName } from './hooks/useDefaultFieldName';
import type { IFieldEditorRo, IFieldSetting, IFieldSettingBase } from './type';
import { FieldOperator } from './type';

const asNonEmptyString = (value: unknown) =>
  typeof value === 'string' && value ? value : undefined;

const sanitizeLinkLookupOptions = (options: ILookupLinkOptions): ILookupOptionsRo | undefined => {
  const foreignTableId = asNonEmptyString(options.foreignTableId);
  const lookupFieldId = asNonEmptyString(options.lookupFieldId);
  const linkFieldId = asNonEmptyString(options.linkFieldId);
  if (!foreignTableId || !lookupFieldId || !linkFieldId) {
    return undefined;
  }
  const sanitized: ILookupOptionsRo = {
    foreignTableId,
    lookupFieldId,
    linkFieldId,
  };
  if (options.filter != null) {
    sanitized.filter = options.filter;
  }
  if (typeof options.isUnique === 'boolean') {
    sanitized.isUnique = options.isUnique;
  }
  return sanitized;
};

const sanitizeConditionalLookupOptions = (
  options: ILookupConditionalOptions
): ILookupOptionsRo | undefined => {
  const foreignTableId = asNonEmptyString(options.foreignTableId);
  const lookupFieldId = asNonEmptyString(options.lookupFieldId);
  const filter = options.filter;
  if (!foreignTableId || !lookupFieldId || !filter) {
    return undefined;
  }

  const sanitized: ILookupOptionsRo = {
    foreignTableId,
    lookupFieldId,
    filter,
  };

  const baseId = asNonEmptyString(options.baseId);
  if (baseId) {
    sanitized.baseId = baseId;
  }
  const sortFieldId = asNonEmptyString(options.sort?.fieldId);
  if (sortFieldId && options.sort) {
    sanitized.sort = options.sort;
  }
  if (typeof options.limit === 'number') {
    sanitized.limit = options.limit;
  }

  if (typeof options.isUnique === 'boolean') {
    sanitized.isUnique = options.isUnique;
  }
  return sanitized;
};

export const sanitizeLookupOptions = (
  options?: ILookupOptionsRo | ILookupOptionsVo
): ILookupOptionsRo | undefined => {
  if (!options) {
    return undefined;
  }

  if (isLinkLookupOptions(options)) {
    return sanitizeLinkLookupOptions(options);
  }

  if (isConditionalLookupOptions(options)) {
    return sanitizeConditionalLookupOptions(options);
  }

  return undefined;
};

const parseFieldEditorOptions = (originField: IFieldVo): IFieldEditorRo['options'] => {
  if (originField.options == null) {
    return undefined;
  }

  const result = getOptionsSchema(originField.type).safeParse(originField.options);
  return result.success ? result.data : undefined;
};

const toFieldEditorState = (originField?: IFieldVo): IFieldEditorRo =>
  originField
    ? {
        ...originField,
        options: parseFieldEditorOptions(originField),
        lookupOptions: sanitizeLookupOptions(originField.lookupOptions),
      }
    : {
        type: FieldType.SingleLineText,
      };

const toCreateFieldRoInput = (field: IFieldEditorRo): IFieldEditorRo => {
  const fieldRo = { ...field };
  delete fieldRo.order;
  return fieldRo;
};

const hasGraphImpact = (plan?: IPlanFieldConvertVo) =>
  (plan?.estimateTime ?? 0) > 1000 || (plan?.linkFieldCount ?? 0) > 0;

const getImpactConfirmLabelKey = (runsInBackground: boolean, needsExplicitProceed: boolean) => {
  if (runsInBackground) {
    return 'table:field.editor.computationRisk.impact.runBackground';
  }
  return needsExplicitProceed
    ? 'table:field.editor.computationRisk.saveAnyway'
    : 'common:actions.confirm';
};

const canProceedWithImpact = (
  unified: boolean,
  previewReady: boolean,
  requiresConfirmation: boolean,
  candidate: string,
  confirmation?: { key: string; ready: boolean }
) =>
  (!unified || previewReady) &&
  (!requiresConfirmation || (confirmation?.key === candidate && confirmation.ready));

interface IFieldSaveCandidate {
  fieldRo: IFieldRo;
  plan?: IPlanFieldConvertVo;
}

interface IFieldSaveConfirmation extends IFieldSaveCandidate {
  kind: 'impact' | 'login';
  autoFillMode?: AiAutoFillMode;
}

export const FieldSetting = (props: IFieldSetting) => {
  const { operator, order } = props;

  const view = useView();
  const tableId = useTableId() as string;
  const editorKey = JSON.stringify([
    tableId,
    view?.id,
    operator,
    props.field?.id,
    order,
    props.visible,
  ]);
  const rowCount = useRowCount();
  const getDefaultFieldName = useDefaultFieldName();
  const { createField, convertField, planFieldCreate, planFieldConvert, autoFillField } =
    useFieldOperations();

  const [confirmation, setConfirmation] = useState<IFieldSaveConfirmation>();
  const [processingPlan, setProcessingPlan] = useState<IPlanFieldConvertVo>();
  const [aiCandidate, setAiCandidate] = useState<IFieldRo>();
  const draftRevision = useRef(0);
  const saveInFlight = useRef(false);
  const [conversionPending, setConversionPending] = useState(false);
  const saveButton = useRef<HTMLButtonElement>(null);
  const impactDialog = useRef<HTMLDivElement>(null);
  const restoreEditorFocus = useRef(false);
  const graphVisible = confirmation?.kind === 'impact';
  const loginConvertVisible = confirmation?.kind === 'login';
  const { plan, fieldRo } = confirmation ?? {};
  const supportsQueryConfirmation = useFieldImpactConfirmation();
  const requiresQueryConfirmation = supportsQueryConfirmation && operator === FieldOperator.Edit;
  const baseId = useBaseId();
  const base = useBase();
  const { forceV2All } = useEnv();
  const unifiedConversion =
    operator === FieldOperator.Edit &&
    Boolean(requiresQueryConfirmation || forceV2All || (base.v2Status?.useV2 ?? base.isCanary));
  const [impactReady, setImpactReady] = useState<{ key: string; ready: boolean }>();
  const [impactConfirmationContainer, setImpactConfirmationContainer] =
    useState<HTMLDivElement | null>(null);
  const [aiFieldStats, setAiFieldStats] = useState<{
    emptyCount?: number;
    filledCount?: number;
    isLoading: boolean;
  }>({ isLoading: false });
  const { t } = useTranslation(tableConfig.i18nNamespaces);

  const clearConfirmation = useCallback(() => {
    draftRevision.current += 1;
    setConfirmation(undefined);
    setAiCandidate(undefined);
    setImpactReady(undefined);
  }, []);

  useEffect(() => {
    clearConfirmation();
    return () => {
      draftRevision.current += 1;
    };
  }, [clearConfirmation, editorKey]);

  const { treeItems } = useBaseNodeContext();
  const loginAppsForField = useMemo(() => {
    if (operator !== FieldOperator.Edit || !props.field?.id) return undefined;
    const node = Object.values(treeItems).find(
      (n) => n.resourceType === BaseNodeResourceType.Table && n.resourceId === tableId
    );
    const meta = node?.resourceMeta as IBaseNodeTableResourceMeta | undefined;
    const apps = meta?.loginApps?.filter((a) => a.emailFieldId === props.field?.id);
    return apps?.length ? apps : undefined;
  }, [treeItems, tableId, operator, props.field?.id]);

  const preview = useOperationPreview(
    {
      operation: 'field.convert',
      input: {
        inputFormat: 'field-openapi',
        baseId,
        tableId,
        fieldId: props.field?.id,
        field: fieldRo,
      },
      options: { detail: 'full' },
    },
    Boolean(unifiedConversion && graphVisible && props.field?.id && fieldRo)
  );
  const hostChecks = unifiedConversion ? preview.data?.hostChecks : undefined;
  const previewRisk = hostChecks?.computationRisk;
  const unifiedComputationRisk = useMemo(() => {
    if (previewRisk === undefined) return undefined;
    const result = fieldComputationRiskSchema.safeParse(previewRisk);
    return result.success ? result.data : undefined;
  }, [previewRisk]);
  const computationRisk = unifiedConversion ? unifiedComputationRisk : plan?.computationRisk;
  const execution = computationRisk?.impact?.execution;
  const isBlocked = execution === 'blocked';
  const riskAssessmentFailed =
    (unifiedConversion ? hostChecks : plan)?.riskAssessmentFailed === true;
  const needsExplicitProceed = Boolean(computationRisk || riskAssessmentFailed);
  const reviewTitle = t('table:field.editor.confirmFieldChange');
  const impactAction = t(
    getImpactConfirmLabelKey(execution === 'background', needsExplicitProceed)
  );

  const dismissImpactReview = () => {
    restoreEditorFocus.current = true;
    clearConfirmation();
  };

  const impactCandidateKey = JSON.stringify({
    tableId,
    fieldId: props.field?.id,
    fieldRo,
    updatedAt: preview.dataUpdatedAt,
  });
  const canConfirmImpact =
    !isBlocked &&
    canProceedWithImpact(
      unifiedConversion,
      preview.canConfirm,
      requiresQueryConfirmation,
      impactCandidateKey,
      impactReady
    );
  const handleImpactReady = useCallback(
    (ready: boolean) => setImpactReady({ key: impactCandidateKey, ready }),
    [impactCandidateKey]
  );

  const getEditFieldId = () => {
    if (operator !== FieldOperator.Edit) {
      return undefined;
    }

    return props.field?.id;
  };

  const notifyMissingEditField = () => {
    toast.error(t('table:field.editor.fieldUnavailable'));
  };

  // Fetch field stats (empty/filled count) for AI field dialog
  const fetchFieldStats = async (fieldId: string) => {
    if (!tableId) return;

    const revision = draftRevision.current;
    setAiFieldStats({ isLoading: true });
    try {
      const query = view?.id ? { viewId: view.id } : {};
      const result = await getAggregation(tableId, {
        ...query,
        field: {
          [StatisticsFunc.Empty]: [fieldId],
          [StatisticsFunc.Filled]: [fieldId],
        },
      });

      if (revision !== draftRevision.current) return;
      const aggregations = result.data.aggregations;
      if (aggregations && aggregations.length > 0) {
        const parseValue = (value: string | number | null | undefined): number | undefined => {
          if (value == null) return undefined;
          return typeof value === 'string' ? Number.parseInt(value, 10) : value;
        };

        // Find empty and filled stats from aggregations
        const emptyAgg = aggregations.find(
          (agg) => agg.fieldId === fieldId && agg.total?.aggFunc === StatisticsFunc.Empty
        );
        const filledAgg = aggregations.find(
          (agg) => agg.fieldId === fieldId && agg.total?.aggFunc === StatisticsFunc.Filled
        );

        setAiFieldStats({
          emptyCount: parseValue(emptyAgg?.total?.value),
          filledCount: parseValue(filledAgg?.total?.value),
          isLoading: false,
        });
      } else {
        setAiFieldStats({ isLoading: false });
      }
    } catch (e) {
      console.error('Failed to fetch field stats', e);
      if (revision === draftRevision.current) setAiFieldStats({ isLoading: false });
    }
  };

  const runAutoFillIfNeeded = async (result?: IFieldVo, mode?: AiAutoFillMode) => {
    if (!result || !mode || mode === 'saveOnly') return;

    try {
      if (tableId && result.id) {
        const query = view?.id ? { viewId: view.id, mode } : { mode };
        await autoFillField({ tableId, fieldId: result.id, query });
      }
    } catch (e) {
      toast.error(t('table:field.aiConfig.autoFillConfirm.generateFailed'));
      console.error('autoFillField error', e);
    }
  };

  const periodicRefreshStateRef = useRef<{ dirty: boolean; enabled: boolean }>({
    dirty: false,
    enabled: Boolean(props.field?.periodicRefresh?.enabled),
  });

  useEffect(() => {
    periodicRefreshStateRef.current = {
      dirty: false,
      enabled: Boolean(props.field?.periodicRefresh?.enabled),
    };
  }, [props.field?.id, props.field?.periodicRefresh?.enabled, props.visible]);

  const onCancel = () => {
    clearConfirmation();
    props.onCancel?.();
  };

  const handlePeriodicRefreshOnlySave = async (enabled: boolean) => {
    const fieldId = getEditFieldId();
    if (!tableId || !fieldId) {
      notifyMissingEditField();
      return;
    }
    try {
      const { data } = await updateFieldPeriodicRefresh(tableId, fieldId, { enabled });
      periodicRefreshStateRef.current = { dirty: false, enabled };
      toast(t('table:field.editor.fieldUpdated'));
      props.onConfirm?.(
        props.field ? { ...props.field, periodicRefresh: data.periodicRefresh } : undefined
      );
    } catch (error) {
      console.error('Failed to update periodic refresh state', error);
      toast.error(t('table:field.editor.periodicRefresh.saveFailed'));
    }
  };

  const createNewField = async (field: IFieldRo) => {
    const fieldName = field.name ?? (await getDefaultFieldName(field));
    return await createField({ tableId, fieldRo: { ...field, name: fieldName } });
  };

  const syncPendingPeriodicRefresh = async (
    savedField: IFieldVo | undefined
  ): Promise<{ field: IFieldVo | undefined; periodicRefreshFailed: boolean }> => {
    if (!tableId || !savedField?.id || !periodicRefreshStateRef.current.dirty) {
      return { field: savedField, periodicRefreshFailed: false };
    }
    try {
      const { data } = await updateFieldPeriodicRefresh(tableId, savedField.id, {
        enabled: periodicRefreshStateRef.current.enabled,
      });
      periodicRefreshStateRef.current.dirty = false;
      return {
        field: { ...savedField, periodicRefresh: data.periodicRefresh },
        periodicRefreshFailed: false,
      };
    } catch (error) {
      console.error('Failed to update periodic refresh state after field save', error);
      return { field: savedField, periodicRefreshFailed: true };
    }
  };

  const notifyPerformActionResult = (periodicRefreshFailed: boolean) => {
    if (periodicRefreshFailed) {
      toast.error(t('table:field.editor.periodicRefresh.saveFailedAfterFieldSaved'));
      return;
    }
    toast(
      operator === FieldOperator.Edit
        ? t('table:field.editor.fieldUpdated')
        : t('table:field.editor.fieldCreated')
    );
  };

  const performAction = async (
    { fieldRo: field, plan }: IFieldSaveCandidate,
    autoFillMode?: AiAutoFillMode
  ) => {
    if (saveInFlight.current) return;
    const revision = draftRevision.current;
    saveInFlight.current = true;
    setConversionPending(unifiedConversion);
    setConfirmation(undefined);
    if (plan && (plan.estimateTime || 0) > 1000) {
      setProcessingPlan(plan);
    }
    let result: IFieldVo | undefined;
    try {
      if (operator === FieldOperator.Add) {
        result = await createNewField({
          ...field,
          viewId: view?.id,
        });
      }

      if (operator === FieldOperator.Insert) {
        result = await createNewField({
          ...field,
          order:
            view && typeof order === 'number' && Number.isFinite(order)
              ? {
                  viewId: view.id,
                  orderIndex: order,
                }
              : undefined,
        });
      }

      if (operator === FieldOperator.Edit) {
        const fieldId = getEditFieldId();
        if (tableId && fieldId) {
          result = await convertField({ tableId, fieldId, fieldRo: field });
        } else {
          notifyMissingEditField();
          return;
        }
      }

      const { field: syncedField, periodicRefreshFailed } =
        await syncPendingPeriodicRefresh(result);
      result = syncedField;
      notifyPerformActionResult(periodicRefreshFailed);
      await runAutoFillIfNeeded(result, autoFillMode);
      if (revision === draftRevision.current) {
        props.onConfirm?.(result);
      }
    } finally {
      saveInFlight.current = false;
      setConversionPending(false);
      setProcessingPlan(undefined);
    }
  };

  const planCurrentDraft = async (fieldRo: IFieldRo) => {
    const revision = draftRevision.current;
    const fieldId = getEditFieldId();
    try {
      const plan = fieldId
        ? await planFieldConvert({ tableId, fieldId, fieldRo })
        : await planFieldCreate({ tableId, fieldRo });
      return revision === draftRevision.current ? plan : undefined;
    } catch (error) {
      if (revision === draftRevision.current) throw error;
      return undefined;
    }
  };

  const reviewOrSave = async (fieldRo: IFieldRo, autoFillMode?: AiAutoFillMode) => {
    const plan = unifiedConversion ? undefined : await planCurrentDraft(fieldRo);
    if (!unifiedConversion && !plan) return false;

    const candidate = { fieldRo, plan };
    const isTypeChanging =
      operator === FieldOperator.Edit && props.field?.type && fieldRo.type !== props.field.type;
    if (
      unifiedConversion ||
      plan?.computationRisk ||
      plan?.riskAssessmentFailed === true ||
      hasGraphImpact(plan)
    ) {
      setImpactReady(undefined);
      setConfirmation({ ...candidate, kind: 'impact', autoFillMode });
    } else if (isTypeChanging && loginAppsForField) {
      setConfirmation({ ...candidate, kind: 'login', autoFillMode });
    } else {
      await performAction(candidate, autoFillMode);
    }
    return true;
  };

  const onConfirm = async (fieldRo?: IFieldRo) => {
    if (saveInFlight.current) return;
    if (!fieldRo) return onCancel();

    const fieldId = getEditFieldId();
    if (operator === FieldOperator.Edit && !fieldId) return notifyMissingEditField();

    const needsAutoFillChoice =
      Boolean(fieldRo.aiConfig?.isAutoFill) &&
      (operator !== FieldOperator.Edit || !isEqual(props.field?.aiConfig, fieldRo.aiConfig));
    if (!needsAutoFillChoice) {
      await reviewOrSave(fieldRo);
      return;
    }

    setAiCandidate(fieldRo);
    if (fieldId) {
      void fetchFieldStats(fieldId);
    } else {
      setAiFieldStats({ emptyCount: rowCount ?? 0, filledCount: 0, isLoading: false });
    }
  };

  const handleConfirmWithAutoFill = async (mode: AiAutoFillMode) => {
    if (!aiCandidate) return;
    const proceeded = await reviewOrSave(aiCandidate, mode);
    if (proceeded) {
      setAiCandidate((current) => (current === aiCandidate ? undefined : current));
    }
  };

  return (
    <>
      <FieldSettingBase
        key={editorKey}
        {...props}
        saveButtonRef={saveButton}
        conversionPending={conversionPending}
        onCancel={onCancel}
        onConfirm={onConfirm}
        onDraftChange={clearConfirmation}
        reviewOpen={Boolean(confirmation || aiCandidate)}
        onPeriodicRefreshStateChange={(state) => {
          clearConfirmation();
          periodicRefreshStateRef.current = state;
        }}
        onPeriodicRefreshOnlySave={handlePeriodicRefreshOnlySave}
      />
      <Dialog open={graphVisible} onOpenChange={(open) => !open && dismissImpactReview()}>
        <DialogContent
          ref={impactDialog}
          tabIndex={-1}
          className="flex max-h-[80dvh] flex-col overflow-hidden p-4 text-start sm:p-6"
          aria-describedby={undefined}
          onPointerDownOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            impactDialog.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            if (!restoreEditorFocus.current) return;
            restoreEditorFocus.current = false;
            event.preventDefault();
            saveButton.current?.focus();
          }}
        >
          <DialogHeader className="shrink-0 pe-7 text-start">
            <DialogTitle>{reviewTitle}</DialogTitle>
          </DialogHeader>
          {/* The details scroll independently of acknowledgement and actions. */}
          <section
            aria-label={reviewTitle}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            className="min-h-0 min-w-0 space-y-3 overflow-y-auto overscroll-contain rounded p-0.5 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          >
            {computationRisk && (
              <ComputationRiskWarning
                risk={computationRisk}
                scopeIncomplete={riskAssessmentFailed}
              />
            )}
            {riskAssessmentFailed && !computationRisk?.impact && (
              <p className="flex items-start gap-2 text-sm">
                <AlertTriangle
                  aria-hidden
                  className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                />
                {t('table:field.editor.computationRisk.assessmentFailed')}
              </p>
            )}
            {loginAppsForField && fieldRo?.type !== props.field?.type && (
              <div className="mb-2">
                <LoginAppWarning
                  message={t('table:field.editor.deleteField.loginEmailFieldConvertWarning')}
                  apps={loginAppsForField}
                />
              </div>
            )}
            {!unifiedConversion && hasGraphImpact(plan) && (
              <DynamicFieldGraph tableId={tableId} fieldId={props.field?.id} fieldRo={fieldRo} />
            )}
            {unifiedConversion && (
              <OperationPreviewPanel
                preview={preview.data}
                error={preview.error}
                isLoading={preview.isPending || preview.isFetching}
                onRetry={() => preview.refetch()}
                targetFieldName={props.field?.name}
              >
                {props.field?.id && fieldRo && (
                  <FieldDeleteImpact
                    key={impactCandidateKey}
                    open={graphVisible}
                    tableId={tableId}
                    fieldIds={[props.field.id]}
                    fieldNames={{ [props.field.id]: props.field.name }}
                    fieldRo={fieldRo}
                    confirmationContainer={impactConfirmationContainer}
                    preview={{
                      data: preview.data,
                      pending: preview.isPending || preview.isFetching,
                      error: preview.error,
                      refetch: preview.refetch,
                      updatedAt: preview.dataUpdatedAt,
                    }}
                    onReadyChange={handleImpactReady}
                  />
                )}
              </OperationPreviewPanel>
            )}
            {!needsExplicitProceed && (
              <p className="text-sm">{t('table:field.editor.areYouSurePerformIt')}</p>
            )}
          </section>
          <div
            ref={setImpactConfirmationContainer}
            className="shrink-0 [overflow-wrap:anywhere] empty:hidden"
          />
          <DialogFooter className="shrink-0 flex-col gap-2 sm:flex-wrap sm:space-x-0">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-auto min-h-8 whitespace-normal [overflow-wrap:anywhere]"
              onClick={dismissImpactReview}
            >
              {t(
                needsExplicitProceed
                  ? 'table:field.editor.computationRisk.adjust'
                  : 'common:actions.cancel'
              )}
            </Button>
            {!isBlocked && (
              <Button
                type="button"
                size="sm"
                className="h-auto min-h-8 whitespace-normal [overflow-wrap:anywhere]"
                disabled={!canConfirmImpact}
                onClick={async () => {
                  if (confirmation?.kind !== 'impact' || !canConfirmImpact) return;
                  await performAction(confirmation, confirmation.autoFillMode);
                }}
              >
                {impactAction}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        title={reviewTitle}
        open={loginConvertVisible}
        onOpenChange={(open) => !open && clearConfirmation()}
        content={
          <LoginAppWarning
            message={t('table:field.editor.deleteField.loginEmailFieldConvertWarning')}
            apps={loginAppsForField ?? []}
          />
        }
        cancelText={t('common:actions.cancel')}
        confirmText={t('common:actions.confirm')}
        onCancel={clearConfirmation}
        onConfirm={async () => {
          if (confirmation) await performAction(confirmation, confirmation.autoFillMode);
        }}
      />
      <AiAutoFillDialog
        open={Boolean(aiCandidate) && !confirmation}
        title={t('table:field.aiConfig.autoFillConfirm.title')}
        rowCount={rowCount ?? 0}
        emptyCount={aiFieldStats.emptyCount}
        filledCount={aiFieldStats.filledCount}
        isLoadingStats={aiFieldStats.isLoading}
        cancelText={t('common:actions.cancel')}
        hideEmptyOnly={operator !== FieldOperator.Edit}
        labels={{
          description: t('table:field.aiConfig.autoFillConfirm.description'),
          emptyOnly: t('table:field.aiConfig.autoFillConfirm.emptyOnlyMode'),
          emptyOnlyDesc: t('table:field.aiConfig.autoFillConfirm.emptyOnlyModeDesc'),
          all: t('table:field.aiConfig.autoFillConfirm.allMode'),
          allDesc: t('table:field.aiConfig.autoFillConfirm.allModeDesc'),
          saveOnly: t('table:field.aiConfig.autoFillConfirm.saveOnlyMode'),
          saveOnlyDesc: t('table:field.aiConfig.autoFillConfirm.saveOnlyModeDesc'),
          recommended: t('table:field.aiConfig.autoFillConfirm.recommended'),
          limitWarning: t('table:field.aiConfig.autoFillConfirm.limitWarning'),
        }}
        confirmLabels={{
          emptyOnly: t('table:field.aiConfig.autoFillConfirm.fillEmptyCells'),
          all: t('table:field.aiConfig.autoFillConfirm.generateAll'),
          saveOnly: t('table:field.aiConfig.autoFillConfirm.saveConfigOnly'),
        }}
        onClose={clearConfirmation}
        onConfirm={handleConfirmWithAutoFill}
      />
      <ConfirmDialog
        open={Boolean(processingPlan)}
        onOpenChange={(open) => !open && setProcessingPlan(undefined)}
        title={t('table:field.editor.calculating')}
        content={
          <ProgressBar
            duration={processingPlan?.estimateTime || 0}
            cellCount={processingPlan?.updateCellCount || 0}
          />
        }
      />
    </>
  );
};

export const FieldSettingBase = (
  props: IFieldSettingBase & {
    onDraftChange?: () => void;
    reviewOpen?: boolean;
    conversionPending?: boolean;
    saveButtonRef?: Ref<HTMLButtonElement>;
    onPeriodicRefreshStateChange?: (state: { dirty: boolean; enabled: boolean }) => void;
    onPeriodicRefreshOnlySave?: (enabled: boolean) => Promise<void>;
  }
) => {
  const {
    visible,
    field: originField,
    operator,
    onConfirm,
    onCancel,
    onDraftChange,
    reviewOpen,
    conversionPending = false,
    saveButtonRef,
    onPeriodicRefreshStateChange,
    onPeriodicRefreshOnlySave,
  } = props;
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const [field, setField] = useState<IFieldEditorRo>(() => toFieldEditorState(originField));
  const [alertVisible, setAlertVisible] = useState<boolean>(false);
  const [updateCount, setUpdateCount] = useState<number>(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSaving = isSubmitting || conversionPending;
  const initialPeriodicEnabled = Boolean(originField?.periodicRefresh?.enabled);
  const [periodicRefreshEnabled, setPeriodicRefreshEnabled] =
    useState<boolean>(initialPeriodicEnabled);
  const periodicRefreshDirty =
    operator === FieldOperator.Edit
      ? periodicRefreshEnabled !== initialPeriodicEnabled
      : periodicRefreshEnabled;
  const hasAnyUnsavedChange = updateCount > 0 || periodicRefreshDirty;
  const isMissingEditField = operator === FieldOperator.Edit && !originField?.id;

  useEffect(() => {
    if (reviewOpen) setAlertVisible(false);
  }, [reviewOpen]);

  useEffect(() => {
    if (updateCount > 0) {
      return;
    }
    setField(toFieldEditorState(originField));
    setPeriodicRefreshEnabled(Boolean(originField?.periodicRefresh?.enabled));
  }, [originField, updateCount]);

  const onOpenChange = (open?: boolean) => {
    if (open || conversionPending) {
      return;
    }
    onCancelInner();
  };

  const onFieldEditorChange = useCallback(
    (nextField: IFieldEditorRo) => {
      const sanitizedLookupOptions = sanitizeLookupOptions(nextField.lookupOptions);
      const normalizedField: IFieldEditorRo = {
        ...nextField,
        lookupOptions:
          sanitizedLookupOptions ??
          (nextField.isConditionalLookup ? nextField.lookupOptions : undefined),
      };
      onDraftChange?.();
      setField(normalizedField);
      setUpdateCount(1);
    },
    [onDraftChange]
  );

  const handlePeriodicRefreshEnabledChange = useCallback(
    (enabled: boolean) => {
      setPeriodicRefreshEnabled(enabled);
      const dirty = operator === FieldOperator.Edit ? enabled !== initialPeriodicEnabled : enabled;
      onPeriodicRefreshStateChange?.({ dirty, enabled });
    },
    [initialPeriodicEnabled, onPeriodicRefreshStateChange, operator]
  );

  const onCancelInner = () => {
    if (hasAnyUnsavedChange) {
      setAlertVisible(true);
      return;
    }
    onCancel?.();
  };

  const onSave = async () => {
    if (isSaving || reviewOpen) return;
    if (isMissingEditField) {
      toast.error(t('table:field.editor.fieldUnavailable'));
      return;
    }

    if (operator === FieldOperator.Edit && !updateCount) {
      if (periodicRefreshDirty && onPeriodicRefreshOnlySave) {
        setIsSubmitting(true);
        try {
          await onPeriodicRefreshOnlySave(periodicRefreshEnabled);
        } finally {
          setIsSubmitting(false);
        }
        return;
      }
      onConfirm?.();
      return;
    }

    const normalizedField: IFieldEditorRo = {
      ...field,
      lookupOptions: sanitizeLookupOptions(field.lookupOptions),
    };

    const validateRes = validateFieldOptions({
      type: normalizedField.type as FieldType,
      isLookup: normalizedField.isLookup,
      isConditionalLookup: normalizedField.isConditionalLookup,
      lookupOptions: normalizedField.lookupOptions,
      options: normalizedField.options,
      aiConfig: normalizedField.aiConfig,
    });
    if (validateRes.length > 0) {
      toast.error(
        t(validateRes[0].i18nKey, {
          ...validateRes[0].context,
          defaultValue: validateRes[0].message,
        })
      );
      return;
    }

    const fieldRoSchema =
      operator === FieldOperator.Edit ? convertFieldRoSchema : createFieldRoSchema;
    const fieldRoInput =
      operator === FieldOperator.Edit ? normalizedField : toCreateFieldRoInput(normalizedField);
    const result = fieldRoSchema.safeParse(fieldRoInput);
    if (result.success) {
      setIsSubmitting(true);
      try {
        const confirmField: IFieldRo = {
          ...(result.data as IFieldRo),
          options: (result.data as IFieldRo).options ?? undefined,
        };
        await onConfirm?.(confirmField);
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    console.error('fieldConFirm', fieldRoInput);
    console.error('fieldConFirmResult', fromZodError(result.error).message);
    const errorMessage = fromZodError(result.error).message;
    toast.error(`Validation Error`, {
      description: errorMessage,
    });
  };

  const title = useMemo(() => {
    switch (operator) {
      case FieldOperator.Add:
        return t('table:field.editor.addField');
      case FieldOperator.Edit:
        return t('table:field.editor.editField');
      case FieldOperator.Insert:
        return t('table:field.editor.insertField');
    }
  }, [operator, t]);

  return (
    <>
      <Sheet open={visible} onOpenChange={onOpenChange}>
        <SheetContent
          className="w-screen p-0 sm:w-[400px] sm:max-w-[400px]"
          side="right"
          closeable={!conversionPending}
          onInteractOutside={(event) => {
            const target = event.target as HTMLElement;
            if (target.closest('.toaster')) {
              event.preventDefault();
            }
          }}
        >
          <div className="flex h-full flex-col">
            {/* Header */}
            <div className="text-md w-full border-b px-4 py-3 font-semibold">{title}</div>
            {/* Content Form */}
            {
              <DynamicFieldEditor
                isPrimary={originField?.isPrimary}
                field={field}
                operator={operator}
                onChange={onFieldEditorChange}
                onSave={onSave}
                periodicRefreshEnabled={periodicRefreshEnabled}
                onPeriodicRefreshEnabledChange={handlePeriodicRefreshEnabledChange}
              />
            }
            {/* Footer */}
            <div className="flex w-full shrink-0 justify-end gap-2 border-t p-4">
              <Button size={'sm'} variant={'ghost'} onClick={onCancel} disabled={isSaving}>
                {t('common:actions.cancel')}
              </Button>
              <Button
                ref={saveButtonRef}
                size={'sm'}
                onClick={onSave}
                disabled={isSaving || isMissingEditField}
                aria-label={t('common:actions.save')}
                aria-busy={isSaving}
              >
                {isSaving ? <Spin className="size-4" /> : t('common:actions.save')}
              </Button>
            </div>
          </div>
        </SheetContent>
      </Sheet>
      <ConfirmDialog
        open={alertVisible && !reviewOpen}
        closeable={true}
        onOpenChange={setAlertVisible}
        title={t('table:field.editor.doSaveChanges')}
        onCancel={onCancel}
        cancelText={t('common:actions.doNotSave')}
        confirmText={t('common:actions.save')}
        confirmLoading={isSaving}
        confirmDisabled={isSaving}
        onConfirm={onSave}
      />
    </>
  );
};
