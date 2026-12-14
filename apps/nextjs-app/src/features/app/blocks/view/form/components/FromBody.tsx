import { Loader2 } from '@teable/icons';
import { LocalStorageKeys } from '@teable/sdk/config';
import { useFields, useTableId, useView } from '@teable/sdk/hooks';
import { type FormView } from '@teable/sdk/model';
import { Button, cn } from '@teable/ui-lib/shadcn';
import { toast } from '@teable/ui-lib/shadcn/ui/sonner';
import { omit } from 'lodash';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocalStorage, useMap, useSet } from 'react-use';
import { usePreviewUrl } from '@/features/app/hooks/usePreviewUrl';
import { tableConfig } from '@/features/i18n/table.config';
import { getFormPrefillValues } from '../prefill';
import { generateUniqLocalKey, isEmptyFormValue, isProtectedField } from '../util';
import { FormField } from './FormField';

interface IFormBodyProps {
  className?: string;
  submit?: (fields: Record<string, unknown>) => Promise<void>;
}

export const FormBody = (props: IFormBodyProps) => {
  const { className, submit } = props;
  const tableId = useTableId();
  const view = useView() as FormView | undefined;
  const fields = useFields();
  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const localKey = generateUniqLocalKey(tableId, view?.id);
  const [formDataMap, setFormDataMap] = useLocalStorage<Record<string, Record<string, unknown>>>(
    LocalStorageKeys.ViewFromData,
    {}
  );
  const [formData, { set: setFormData, setAll: initFormData, remove: removeFormData }] = useMap<
    Record<string, unknown>
  >(formDataMap?.[localKey] ?? {});
  const [errors, { add: addError, remove: removeError, reset: resetErrors }] = useSet<string>(
    new Set([])
  );
  const [loading, setLoading] = useState(false);
  const previewUrl = usePreviewUrl();
  const router = useRouter();
  const prefillValuesRef = useRef<Record<string, unknown>>({});
  const prefillAppliedRef = useRef(false);
  const prefillViewIdRef = useRef<string | undefined>(undefined);

  const visibleFields = useMemo(
    () => fields.filter(({ isComputed, isLookup }) => !isComputed && !isLookup),
    [fields]
  );

  useEffect(() => {
    if (view == null) return;
    let currentFormData = formData;

    // Another form view has its own draft and URL values, so neither the prefill
    // state nor the previous view's answers may leak across a view switch.
    if (prefillViewIdRef.current !== view.id) {
      prefillViewIdRef.current = view.id;
      prefillAppliedRef.current = false;
      prefillValuesRef.current = {};
      currentFormData = formDataMap?.[localKey] ?? {};
      initFormData(currentFormData);
      resetErrors();
    }

    if (prefillAppliedRef.current) return;

    const prefillValues = getFormPrefillValues(visibleFields, router.query);
    if (!Object.keys(prefillValues).length) return;

    prefillAppliedRef.current = true;
    prefillValuesRef.current = prefillValues;

    const nextFormData = { ...currentFormData };
    let changed = false;
    Object.entries(prefillValues).forEach(([fieldId, value]) => {
      // A saved draft is user input; URL params only fill cells that are empty.
      if (nextFormData[fieldId] != null) return;
      nextFormData[fieldId] = value;
      changed = true;
    });

    if (changed) initFormData(nextFormData);
  }, [
    view,
    visibleFields,
    router.query,
    formData,
    initFormData,
    formDataMap,
    localKey,
    resetErrors,
  ]);

  if (view == null) return null;

  const { name, description, columnMeta } = view;

  const onChange = (fieldId: string, value: unknown) => {
    if (errors.has(fieldId) && !isEmptyFormValue(value)) {
      removeError(fieldId);
    }

    if (value == null) {
      removeFormData(fieldId);
      return setTimeout(() =>
        setFormDataMap({ ...formDataMap, [localKey]: omit(formData, fieldId) })
      );
    }

    setFormData(fieldId, value);

    // Store to local storage
    setTimeout(() =>
      setFormDataMap({
        ...formDataMap,
        [localKey]: {
          ...formData,
          [fieldId]: value,
        },
      })
    );
  };

  const onVerify = () => {
    resetErrors();

    const requiredFieldIds = visibleFields.reduce((acc, field) => {
      // Mirror the required marker in FormField: a not-null field that carries a
      // default value is not required here — the submission omits it and the
      // record takes the field default (the backend fills defaults for missing
      // fields). Only the form's own required switch keeps it mandatory.
      if (isProtectedField(field) || columnMeta[field.id]?.required) acc.push(field.id);
      return acc;
    }, [] as string[]);

    if (!requiredFieldIds.length) return true;

    let firstErrorFieldId = '';

    requiredFieldIds.forEach((fieldId) => {
      if (!isEmptyFormValue(formData[fieldId])) return;
      if (!firstErrorFieldId) firstErrorFieldId = fieldId;
      addError(fieldId);
    });

    if (!firstErrorFieldId) return true;

    document
      .getElementById(`form-field-${firstErrorFieldId}`)
      ?.scrollIntoView({ behavior: 'smooth' });
    return false;
  };

  const onReset = () => {
    setLoading(false);
    initFormData(prefillValuesRef.current);
    setFormDataMap(omit(formDataMap, [localKey]));
  };

  const onSubmit = async () => {
    if (!onVerify()) return;

    setLoading(true);
    if (submit) {
      const finalData = visibleFields.reduce(
        (acc, field) => {
          acc[field.id] = formData[field.id];
          return acc;
        },
        {} as Record<string, unknown>
      );
      await submit(finalData);
      setTimeout(() => {
        onReset();
        toast.success(t('actions.submitSucceed'));
      }, 1000);
    }
  };

  const { coverUrl, logoUrl, submitLabel } = view?.options ?? {};

  return (
    <div className={className}>
      <div
        className={cn(
          'relative h-36 w-full',
          !coverUrl &&
            'bg-gradient-to-tr from-green-400 via-blue-400 to-blue-600 dark:from-green-600 dark:via-blue-600 dark:to-blue-900'
        )}
      >
        {coverUrl && (
          <img
            src={previewUrl(coverUrl)}
            alt="card cover"
            className="absolute inset-0 size-full object-cover"
          />
        )}
      </div>

      {logoUrl && (
        <div className="group absolute start-1/2 top-[104px] ms-[-40px] size-20">
          <img
            className="absolute inset-0 size-full rounded-lg object-cover shadow-sm"
            src={previewUrl(logoUrl)}
            alt="card cover"
          />
        </div>
      )}

      <div
        className={cn(
          'mb-6 w-full px-6 text-center text-3xl leading-9 sm:px-12',
          logoUrl ? 'mt-16' : 'mt-8'
        )}
        style={{ overflowWrap: 'break-word' }}
      >
        {name ?? t('untitled')}
      </div>

      {description && <div className="mb-4 w-full whitespace-pre-line px-12">{description}</div>}

      {Boolean(visibleFields.length) && (
        <div className="w-full px-6 sm:px-12">
          {visibleFields.map((field) => {
            const { id: fieldId } = field;
            return (
              <FormField
                key={fieldId}
                field={field}
                value={formData[fieldId] ?? null}
                errors={errors}
                onChange={(value) => onChange(fieldId, value)}
              />
            );
          })}

          <div className="mb-12 mt-8 flex w-full justify-center sm:mb-0 sm:px-12">
            <Button
              className="w-full text-base sm:w-56"
              size={'lg'}
              onClick={onSubmit}
              disabled={loading || !submit}
            >
              {loading && <Loader2 className="size-4 animate-spin" />}
              {submitLabel || t('common:actions.submit')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};
