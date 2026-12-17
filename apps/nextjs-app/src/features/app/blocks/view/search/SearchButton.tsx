import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ViewType } from '@teable/core';
import { AlertCircle, Search, X } from '@teable/icons';
import {
  getShareSearchAdmission,
  getTableSearchAdmission,
  getTableActivatedIndex,
  TableIndex,
  RecommendedIndexRow,
  getTableAbnormalIndex,
  repairTableIndex,
  DEFAULT_MAX_SEARCH_FIELD_COUNT,
} from '@teable/openapi';
import { LocalStorageKeys, useView } from '@teable/sdk';
import { ShareViewContext } from '@teable/sdk/context';
import type { ISearchContext } from '@teable/sdk/context/query';
import {
  useBase,
  useBaseId,
  useFields,
  useIsAnonymous,
  useIsReadOnlyPreview,
  useRowCount,
  useSearch,
  useTableId,
  useTablePermission,
} from '@teable/sdk/hooks';
import { Spin } from '@teable/ui-lib/base';
import {
  cn,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Button,
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
  Checkbox,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipPortal,
  TooltipTrigger,
} from '@teable/ui-lib/shadcn';
import { isEqual } from 'lodash';
import { useTranslation } from 'next-i18next';
import type { RefObject } from 'react';
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useHotkeys } from 'react-hotkeys-hook';
import { useDebounce, useLocalStorage } from 'react-use';
import { useShareUrlPrefix } from '@/features/app/context/ShareContext';
import { useEnv } from '@/features/app/hooks/useEnv';
import { canShowSearchAccelerationSettings } from '../../base/base-side-bar/BaseNodeMore.utils';
import { useGridSearchStore } from '../grid/useGridSearchStore';
import { ToolBarButton } from '../tool-bar/ToolBarButton';
import { SearchAccelerationEntry } from './SearchAccelerationEntry';
import type { ISearchCommandRef } from './SearchCommand';
import { SearchCommand } from './SearchCommand';
import type { ISearchCountPaginationRef } from './SearchCountPagination';
import { SearchCountPagination } from './SearchCountPagination';

export interface ISearchButtonProps {
  className?: string;
  textClassName?: string;
  shareView?: boolean;
}

interface ISearchAdmissionResult {
  required: boolean;
  applicable?: boolean;
}

function fetchSearchRequirement({
  memberBaseId,
  tableId,
  shareId,
}: {
  memberBaseId?: string;
  tableId?: string;
  shareId?: string;
}): Promise<ISearchAdmissionResult> | undefined {
  if (shareId) {
    return getShareSearchAdmission(shareId).then(({ data }) => data);
  }
  if (memberBaseId && tableId) {
    return getTableSearchAdmission(memberBaseId, tableId).then(({ data }) => data);
  }
}

function useSearchAccelerationAccess(
  shareView: boolean,
  isGrid: boolean,
  tableId: string | undefined
) {
  const permission = useTablePermission();
  const base = useBase();
  const share = useContext(ShareViewContext);
  const shareUrlPrefix = useShareUrlPrefix();
  const anonymous = useIsAnonymous();
  const readOnlyPreview = useIsReadOnlyPreview();
  const isShared = shareView || Boolean(shareUrlPrefix);
  const memberAcceleration =
    isGrid &&
    canShowSearchAccelerationSettings({
      base,
      canRead: permission['table|read'],
      isShared,
      anonymous,
      readOnlyPreview,
    });
  const shareId = shareView && isGrid ? share.shareId : undefined;
  const memberBaseId = memberAcceleration ? base?.id : undefined;
  const hasTableUpdatePermission = Boolean(permission['table|update']);

  return {
    isShared,
    shareId,
    hasTableUpdatePermission,
    memberBaseId,
    memberAcceleration,
    preflightEnabled: Boolean(
      memberAcceleration || (shareId && share.searchAccelerationStatusEnabled)
    ),
    canUseLegacyIndex: !isShared && !anonymous && !readOnlyPreview,
    member:
      memberBaseId && tableId && base && hasTableUpdatePermission
        ? { baseId: memberBaseId, tableId, spaceId: base.spaceId }
        : undefined,
  };
}

interface ISearchAdmissionOptions {
  active: boolean;
  isGrid: boolean;
  memberBaseId?: string;
  tableId?: string;
  shareId?: string;
  preflightEnabled: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  inputValue?: string;
  value?: string;
  admission: ISearchContext['admission'];
}

function useSearchAdmission({
  active,
  isGrid,
  memberBaseId,
  tableId,
  shareId,
  preflightEnabled,
  inputRef,
  inputValue,
  value,
  admission,
}: ISearchAdmissionOptions) {
  const queryClient = useQueryClient();
  const inputRevision = useRef(0);
  const admissionRevision = useRef(0);
  const promptScope = useMemo(
    () => (active ? { memberBaseId, tableId, shareId } : undefined),
    [active, memberBaseId, tableId, shareId]
  );
  const [blockedScope, setBlockedScope] = useState<typeof promptScope>(undefined);
  const [memberAdmission, setMemberAdmission] = useState<{
    scope: NonNullable<typeof promptScope>;
    applicable: boolean;
  }>();
  useEffect(() => {
    if (!promptScope || !preflightEnabled) return;
    const startedEmpty = inputRef.current?.value === '';
    if (!startedEmpty && !memberBaseId) return;
    const lookup = fetchSearchRequirement(promptScope);
    if (!lookup) return;
    const revision = inputRevision.current;
    const check = ++admissionRevision.current;
    // Sample once per search opening. A change after typing is handled by the search response.
    void lookup.then(
      ({ applicable, required }) => {
        if (check !== admissionRevision.current) return;
        if (applicable !== undefined) setMemberAdmission({ scope: promptScope, applicable });
        if (
          required &&
          startedEmpty &&
          inputRevision.current === revision &&
          inputRef.current?.value === ''
        ) {
          setBlockedScope(promptScope);
        }
      },
      // A failed preflight is unknown. The search endpoint remains authoritative.
      () => undefined
    );
    return () => {
      admissionRevision.current += 1;
    };
  }, [inputRef, memberBaseId, preflightEnabled, promptScope]);

  const searchRequired = Boolean(
    isGrid && inputValue && inputValue === value && admission?.required
  );
  const preflightRequired = Boolean(
    preflightEnabled && !inputValue && !value && promptScope && blockedScope === promptScope
  );
  const showAccelerationPrompt = searchRequired || preflightRequired;
  const recoveryAttempt = searchRequired ? admission?.attemptKey : undefined;
  const [recovery, setRecovery] = useState<
    { scope: typeof promptScope; attempt?: string; status: 'required' | 'error' } | undefined
  >(undefined);
  const recoveryStatus =
    recovery && recovery.scope === promptScope && recovery.attempt === recoveryAttempt
      ? recovery.status
      : undefined;
  const continuation = useRef<{ cancel: () => void } | undefined>(undefined);
  const [continuing, setContinuing] = useState(false);
  const continueFocusTimer = useRef<number | undefined>(undefined);

  const cancelContinuation = useCallback(() => continuation.current?.cancel(), []);
  const clearContinueFocus = useCallback(() => clearTimeout(continueFocusTimer.current), []);
  const onInputEdit = useCallback(() => {
    cancelContinuation();
    inputRevision.current += 1;
  }, [cancelContinuation]);
  useEffect(() => {
    return cancelContinuation;
  }, [cancelContinuation, promptScope, recoveryAttempt, showAccelerationPrompt]);
  useEffect(() => {
    return clearContinueFocus;
  }, [clearContinueFocus, promptScope]);

  const resumeSearch = () => {
    setBlockedScope(undefined);
    setRecovery(undefined);
    if (searchRequired) admission?.retry();
    clearContinueFocus();
    // Let the dialog release its focus trap before returning to the search field.
    continueFocusTimer.current = window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  const checkContinuation = async () => {
    if (!promptScope || continuation.current) return;
    const lookup = fetchSearchRequirement(promptScope);
    if (!lookup) return;
    // A fresh continuation check supersedes a pending preflight.
    admissionRevision.current += 1;

    const term = inputValue || '';
    const operation = {
      cancel: () => {
        continuation.current = undefined;
        setContinuing(false);
      },
    };
    continuation.current = operation;
    setContinuing(true);

    try {
      const { applicable, required } = await lookup;
      if (continuation.current !== operation || inputRef.current?.value !== term) return;
      if (applicable !== undefined) setMemberAdmission({ scope: promptScope, applicable });
      if (!required) {
        resumeSearch();
        return;
      }
      setRecovery({ scope: promptScope, attempt: recoveryAttempt, status: 'required' });
      if (memberBaseId && tableId) {
        void queryClient.invalidateQueries({
          queryKey: ['table-search-acceleration', memberBaseId, tableId],
        });
      }
    } catch {
      if (continuation.current === operation && inputRef.current?.value === term) {
        setRecovery({ scope: promptScope, attempt: recoveryAttempt, status: 'error' });
      }
    } finally {
      if (continuation.current === operation) operation.cancel();
    }
  };

  return {
    promptScope,
    preflightRequired,
    searchRequired,
    showAccelerationPrompt,
    memberAdmissionApplicable:
      memberAdmission && memberAdmission.scope === promptScope
        ? memberAdmission.applicable
        : undefined,
    recoveryStatus,
    continuing,
    onContinue: shareId || (memberBaseId && tableId) ? () => void checkContinuation() : undefined,
    cancelContinuation,
    clearContinueFocus,
    onInputEdit,
  };
}

export const SearchButton = (props: ISearchButtonProps) => {
  const { className, textClassName, shareView = false } = props;
  const { maxSearchFieldCount = DEFAULT_MAX_SEARCH_FIELD_COUNT } = useEnv();
  const [active, setActive] = useState(false);
  const fields = useFields();
  const tableId = useTableId();
  const view = useView();
  const viewId = view?.id;
  const isGrid = view?.type === ViewType.Grid;
  const rowCount = useRowCount();
  const { fieldId, value, setFieldId, setValue, hideNotMatchRow, setHideNotMatchRow, admission } =
    useSearch();
  const [alertVisible, setAlertVisible] = useState(false);
  const [shouldAlert, setShouldAlert] = useLocalStorage(LocalStorageKeys.SearchIndexAlert, true);
  const [shouldTips, setShouldTips] = useState(true);
  const [noPrompt, setNoPrompt] = useState(false);
  const baseId = useBaseId();
  const queryClient = useQueryClient();
  const {
    isShared,
    shareId,
    hasTableUpdatePermission,
    memberBaseId,
    memberAcceleration,
    preflightEnabled,
    canUseLegacyIndex,
    member,
  } = useSearchAccelerationAccess(shareView, isGrid, tableId);

  const [inputValue, setInputValue] = useState(value);
  const searchScopeKey = [baseId, tableId, viewId, shareId].join(':');
  const [inputScopeKey, setInputScopeKey] = useState(searchScopeKey);
  if (inputScopeKey !== searchScopeKey) {
    setInputScopeKey(searchScopeKey);
    setInputValue('');
    setAlertVisible(false);
    setActive(false);
  }
  const promptId = useId();
  const ref = useRef<HTMLInputElement>(null);
  const {
    promptScope,
    preflightRequired,
    searchRequired,
    showAccelerationPrompt,
    memberAdmissionApplicable,
    recoveryStatus,
    continuing,
    onContinue,
    cancelContinuation,
    clearContinueFocus,
    onInputEdit,
  } = useSearchAdmission({
    active,
    isGrid,
    memberBaseId,
    tableId,
    shareId,
    preflightEnabled,
    inputRef: ref,
    inputValue,
    value,
    admission,
  });
  const legacyIndex =
    canUseLegacyIndex &&
    !showAccelerationPrompt &&
    (!memberAcceleration || memberAdmissionApplicable === false);
  const [isFocused, setIsFocused] = useState(false);
  const [inputKey, setInputKey] = useState(0);
  const { t } = useTranslation(['common', 'table']);
  const searchComposition = useRef(false);
  useEffect(
    () => () => {
      searchComposition.current = false;
    },
    [promptScope]
  );
  const { setSearchCursor, setResetSearchHandler, registerSearchTarget } = useGridSearchStore();
  const [enableGlobalSearch, setEnableGlobalSearch] = useLocalStorage(
    LocalStorageKeys.EnableGlobalSearch,
    true
  );
  const [lsHideNotMatch, setLsHideNotMatchRow] = useLocalStorage<boolean>(
    LocalStorageKeys.SearchHideNotMatchRow,
    true
  );
  const [searchFieldMapCache, setSearchFieldMap] = useLocalStorage<Record<string, string[]>>(
    LocalStorageKeys.TableSearchFieldsCache,
    {}
  );

  const searchCommandRef = useRef<ISearchCommandRef>(null);
  useEffect(() => {
    if (!tableId || !viewId || shareView) return;
    let focusTimer: number | undefined;
    const unregister = registerSearchTarget({
      tableId,
      viewId,
      open: (query) => {
        if (query !== undefined) {
          onInputEdit();
          setInputValue(query);
        }
        setActive(true);
        // Let React mount the input and the palette restore focus before taking it.
        clearTimeout(focusTimer);
        focusTimer = window.setTimeout(() => {
          ref.current?.focus();
          ref.current?.select();
        }, 0);
      },
    });
    return () => {
      unregister();
      clearTimeout(focusTimer);
    };
  }, [onInputEdit, registerSearchTarget, shareView, tableId, viewId]);

  const commandTrigger = useRef<HTMLButtonElement>(null);

  const searchPaginationRef = useRef<ISearchCountPaginationRef>(null);

  const { data: tableActivatedIndex } = useQuery({
    queryKey: ['table-index', tableId],
    queryFn: () => getTableActivatedIndex(baseId!, tableId!).then(({ data }) => data),
    enabled: legacyIndex,
  });

  const enabledSearchIndex = tableActivatedIndex?.includes(TableIndex.search);

  const { data: searchAbnormalIndex = [] } = useQuery({
    queryKey: ['table-abnormal-index', baseId, tableId, TableIndex.search],
    queryFn: () =>
      getTableAbnormalIndex(baseId!, tableId!, TableIndex.search).then(({ data }) => data),
    enabled: Boolean(enabledSearchIndex && legacyIndex),
  });

  const { mutateAsync: repairIndexFn, isPending: repairIndexLoading } = useMutation({
    mutationFn: (type: TableIndex) => repairTableIndex(baseId!, tableId!, type),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ['table-abnormal-index', baseId, tableId, TableIndex.search],
      });
    },
  });

  useHotkeys(
    `mod+f`,
    (e) => {
      setActive(true);
      ref.current?.focus();
      ref.current?.select();
      e.preventDefault();
    },
    {
      enableOnFormTags: ['input', 'select', 'textarea'],
    }
  );

  const [, cancel] = useDebounce(
    () => {
      if (!preflightRequired && !searchComposition.current && inputValue) {
        setValue(inputValue);
      }
    },
    inputValue ? 500 : 0,
    [inputValue, preflightRequired]
  );

  const resetSearch = useCallback(() => {
    cancelContinuation();
    clearContinueFocus();
    cancel();
    setValue();
    setInputValue('');
    setSearchCursor(null);
    setActive(false);
  }, [cancel, cancelContinuation, clearContinueFocus, setSearchCursor, setValue]);

  useEffect(() => {
    setResetSearchHandler(resetSearch);
  }, [resetSearch, setResetSearchHandler]);

  const initSearchParams = useCallback(() => {
    if (!tableId || !viewId || fields.length === 0) {
      return;
    }

    const localSearchKey = `${tableId}-${viewId}`;

    if (view?.type === ViewType.Grid) {
      setHideNotMatchRow(lsHideNotMatch);
    } else {
      // other view type only support filter search, causing the search hit highlight
      setHideNotMatchRow(true);
    }

    if (enableGlobalSearch) {
      setFieldId('all_fields');
      return;
    }

    // set the first field as default search field
    if (!searchFieldMapCache?.[localSearchKey]?.length) {
      const newIds = [fields?.[0].id];
      setFieldId(newIds.join(','));
      setSearchFieldMap({ ...searchFieldMapCache, [localSearchKey]: newIds });
      return;
    }

    const currentFieldIds = fields.map((f) => f.id);
    const fieldIds = searchFieldMapCache[localSearchKey].filter((fieldId) =>
      currentFieldIds.includes(fieldId)
    );
    setFieldId(fieldIds.join(','));

    if (!isEqual(fieldIds, searchFieldMapCache[localSearchKey])) {
      setSearchFieldMap({ ...searchFieldMapCache, [localSearchKey]: fieldIds });
    }
  }, [
    enableGlobalSearch,
    fields,
    lsHideNotMatch,
    searchFieldMapCache,
    setFieldId,
    setHideNotMatchRow,
    setSearchFieldMap,
    tableId,
    view?.type,
    viewId,
  ]);

  useEffect(() => {
    setSearchCursor(null);
  }, [viewId, tableId, setSearchCursor]);

  useEffect(() => {
    if (!inputValue) {
      setValue(inputValue);
    }
  }, [inputValue, setValue]);

  const onFieldChangeHandler = useCallback(
    (fieldIds: string[] | null) => {
      if (!tableId || !viewId) {
        return;
      }
      cancelContinuation();
      const localSearchKey = `${tableId}-${viewId}`;
      // change the search mode to field search the default from local cache or the first field
      if (!fieldIds || fields.length === 0) {
        if (searchFieldMapCache?.[localSearchKey]?.length) {
          setFieldId(searchFieldMapCache[localSearchKey].join(','));
        } else {
          const newIds = [fields?.[0].id];
          setFieldId(newIds.join(','));
          setSearchFieldMap({ ...searchFieldMapCache, [tableId]: newIds });
        }
        setEnableGlobalSearch(false);
        return;
      }

      // switch to global search or update search field
      const ids = fieldIds.join(',');
      if (ids === 'all_fields') {
        setEnableGlobalSearch(true);
      } else {
        setEnableGlobalSearch(false);
        setSearchFieldMap({ ...searchFieldMapCache, [localSearchKey]: fieldIds });
        setFieldId(ids);
      }
    },
    [
      cancelContinuation,
      fields,
      searchFieldMapCache,
      setEnableGlobalSearch,
      setFieldId,
      setSearchFieldMap,
      tableId,
      viewId,
    ]
  );

  useEffect(() => {
    if (active) {
      ref.current?.focus();
      initSearchParams();
    }
  }, [active, initSearchParams]);

  useHotkeys<HTMLInputElement>(
    `esc`,
    () => {
      if (isFocused) {
        resetSearch();
        setActive(false);
      }
    },
    {
      enableOnFormTags: ['input'],
    }
  );

  const searchHeader = useMemo(() => {
    if (fieldId === 'all_fields') {
      return t('noun.global');
    }
    const fieldIds = fieldId?.split(',') || [];
    const fieldName = fields.find((f) => f.id === fieldIds[0])?.name;
    // A single field shows its bare name in every language; zh/ja carry no `_one`
    // plural form, so an explicit `field_one` lookup would fall back to English.
    if (fieldIds.length === 1) {
      return fieldName;
    }
    if (fieldIds.length > 1) {
      return t('table:view.search.field', { count: fieldIds.length, length: fieldIds.length });
    }
  }, [fieldId, fields, t]);

  const showAlert = useMemo(() => {
    if (fieldId === 'all_fields') {
      return fields.length > maxSearchFieldCount;
    }
    const fieldIds = fieldId?.split(',') || [];
    return fieldIds.length > maxSearchFieldCount;
  }, [fieldId, fields, maxSearchFieldCount]);

  if (!active) {
    return (
      <ToolBarButton
        aria-label={t('actions.search')}
        className={className}
        textClassName={textClassName}
        onClick={() => setActive(true)}
      >
        <Search className="size-4 shrink-0" />
      </ToolBarButton>
    );
  }

  return (
    <div
      className={cn(
        'start-6 top-60 flex h-7 w-80 shrink-0 items-center gap-1 rounded-xl border bg-background p-0 pe-[7px] text-xs outline-muted-foreground',
        {
          outline: isFocused,
          'absolute inset-x-1 top-auto z-20 w-auto @3xl/toolbar:static @3xl/toolbar:w-80':
            (memberAcceleration || shareId) && !showAccelerationPrompt,
          'absolute inset-x-1 top-auto z-20 w-auto @3xl/toolbar:relative @3xl/toolbar:inset-auto @3xl/toolbar:w-80':
            showAccelerationPrompt,
        }
      )}
    >
      <TooltipProvider>
        <Tooltip>
          <Popover modal>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size={'xs'}
                className="flex max-w-20 shrink-0 items-center justify-center overflow-hidden truncate rounded-none border-e px-2"
                ref={commandTrigger}
              >
                <TooltipTrigger>
                  <div className="flex min-w-0 items-center gap-1">
                    {showAlert && <AlertCircle className="size-3 shrink-0" />}

                    <span className="truncate" title={searchHeader}>
                      {searchHeader}
                    </span>
                  </div>
                </TooltipTrigger>
                {showAlert && (
                  <TooltipPortal>
                    <TooltipContent>
                      <p>
                        {t('table:table.searchTips.maxFieldTips_limited', {
                          count: maxSearchFieldCount,
                        })}
                      </p>
                    </TooltipContent>
                  </TooltipPortal>
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="max-w-96 p-0">
              {fieldId && tableId && (
                <SearchCommand
                  value={fieldId}
                  hideNotMatchRow={hideNotMatchRow}
                  onChange={onFieldChangeHandler}
                  legacyIndex={legacyIndex}
                  ref={searchCommandRef}
                  onHideSwitchChange={(checked) => {
                    cancelContinuation();
                    setLsHideNotMatchRow(checked);
                    setHideNotMatchRow(checked);
                  }}
                />
              )}
            </PopoverContent>
          </Popover>
        </Tooltip>
      </TooltipProvider>

      <div className="flex flex-1 justify-between overflow-hidden">
        <input
          key={inputKey}
          ref={ref}
          aria-label={t('actions.search')}
          aria-describedby={showAccelerationPrompt ? promptId : undefined}
          readOnly={preflightRequired}
          className="placeholder:text-muted-foregrounds w-0 min-w-12 grow rounded-md bg-transparent px-1 outline-none read-only:cursor-not-allowed read-only:text-muted-foreground"
          placeholder={t('actions.search')}
          autoComplete="off"
          autoCorrect="off"
          spellCheck="false"
          type="text"
          value={inputValue || ''}
          onCompositionStart={() => {
            searchComposition.current = true;
          }}
          onCompositionEnd={() => {
            searchComposition.current = false;
          }}
          onChange={(e) => {
            if (
              hasTableUpdatePermission &&
              shouldTips &&
              rowCount &&
              rowCount > RecommendedIndexRow &&
              shouldAlert &&
              legacyIndex &&
              !tableActivatedIndex?.includes(TableIndex.search) &&
              e.target.value
            ) {
              setAlertVisible(true);
              return;
            }
            if (legacyIndex && hasTableUpdatePermission && searchAbnormalIndex.length) {
              setAlertVisible(true);
            }
            onInputEdit();
            setInputValue(e.target.value);
            if (e.target.value === '') {
              setSearchCursor(null);
            }
          }}
          onBlur={() => {
            setIsFocused(false);
            setInputKey((k) => k + 1);
          }}
          onFocus={() => {
            setIsFocused(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              const actionFn = e.shiftKey
                ? searchPaginationRef?.current?.prevIndex
                : searchPaginationRef?.current?.nextIndex;
              actionFn?.();
            }
          }}
        />
        <div className="flex shrink-0 items-center">
          {view?.type === ViewType.Grid && (
            <SearchCountPagination shareView={shareView} ref={searchPaginationRef} />
          )}

          <button
            type="button"
            aria-label={t('actions.close')}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm hover:bg-accent focus-visible:outline"
            onClick={resetSearch}
          >
            <X aria-hidden="true" className="size-4 font-light" />
          </button>
          <Search className="size-4 shrink-0" />
        </div>
      </div>

      {showAccelerationPrompt && (
        <SearchAccelerationEntry
          key={searchScopeKey}
          id={promptId}
          denied={searchRequired}
          continuing={continuing}
          checkError={recoveryStatus === 'error'}
          stillRequired={recoveryStatus === 'required'}
          member={member}
          share={isShared}
          onContinue={onContinue}
        />
      )}

      <AlertDialog
        open={legacyIndex && hasTableUpdatePermission && alertVisible && !showAccelerationPrompt}
        onOpenChange={setAlertVisible}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('table:import.title.tipsTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {searchAbnormalIndex.length
                ? t('table:table.index.repairTip')
                : t('table:table.index.autoIndexTip', { rowCount: RecommendedIndexRow })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex items-center">
            <Checkbox
              id="noTips"
              checked={noPrompt}
              onCheckedChange={(should: boolean) => {
                setNoPrompt(should);
              }}
            />
            <label
              htmlFor="noTips"
              className="ps-2 text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
            >
              {t('table:import.tips.noTips')}
            </label>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel
              onClick={() => {
                setShouldAlert(!noPrompt);
                setShouldTips(false);
              }}
            >
              {searchAbnormalIndex?.length
                ? t('table:table.index.ignoreIndexError')
                : t('table:table.index.keepAsIs')}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={async (e) => {
                if (searchAbnormalIndex?.length) {
                  e.preventDefault();
                  e.stopPropagation();
                  tableId && baseId && (await repairIndexFn(TableIndex.search));
                  setAlertVisible(false);
                  return;
                }
                commandTrigger?.current?.click();
                setTimeout(() => {
                  searchCommandRef?.current?.toggleSearchIndex();
                  setShouldAlert(!noPrompt);
                }, 0);
              }}
            >
              {searchAbnormalIndex?.length
                ? t('table:table.index.repair')
                : t('table:table.index.enableIndex')}
              {repairIndexLoading && <Spin className="size-3" />}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};
