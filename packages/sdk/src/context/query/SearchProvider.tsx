import type { ReactNode } from 'react';
import { useCallback, useContext, useId, useMemo, useReducer, useRef, useState } from 'react';
import { AnchorContext } from '../anchor';
import { SearchContext } from './SearchContext';

export interface ISearchProviderProps {
  children?: ReactNode;
}

export const SearchProvider: React.FC<ISearchProviderProps> = ({ children }) => {
  const { tableId, viewId } = useContext(AnchorContext);
  const [fieldId, setFieldId] = useState<string | undefined>();
  const [value, setValue] = useState<string | undefined>();
  const [hideNotMatchRow, setHideNotMatchRow] = useState<boolean>(false);
  const refreshOwner = useRef<string>(undefined);
  const [highlightRevision, refreshHighlights] = useReducer((n: number) => n + 1, 0);

  const reset = useCallback(() => {
    setFieldId(undefined);
    setValue(undefined);
  }, []);

  const searchQuery = useMemo<[string, string, boolean] | undefined>(() => {
    if (value && fieldId) {
      if (fieldId === 'all_fields') {
        // url deal undefined will throw it, so use '' instead
        return [value, '', !!hideNotMatchRow];
      }
      return [value, fieldId, !!hideNotMatchRow];
    }
    return undefined;
  }, [fieldId, value, hideNotMatchRow]);

  const scope = useMemo(() => ({ searchQuery, tableId, viewId }), [searchQuery, tableId, viewId]);
  const id = useId();
  const [attemptState, setAttemptState] = useState({
    scope,
    version: 0,
    retried: false,
    required: false,
  });
  const attempt =
    attemptState.scope === scope
      ? attemptState
      : { scope, version: attemptState.version + 1, retried: false, required: false };
  if (attemptState !== attempt) setAttemptState(attempt);
  const { version } = attempt;
  const attemptKey = `${id}:${version}`;
  // Keep the denial even after the rejected data requests stop observing that attempt.
  const registerDenial = useCallback(() => {
    setAttemptState((previous) =>
      previous.version === version && !previous.required
        ? { ...previous, required: true }
        : previous
    );
  }, [version]);
  const retry = useCallback(() => {
    setAttemptState((previous) =>
      previous.version === version
        ? { ...previous, version: version + 1, retried: true, required: false }
        : previous
    );
  }, [version]);

  return (
    <SearchContext.Provider
      value={{
        value,
        fieldId,
        searchQuery,
        setFieldId,
        setValue,
        reset,
        hideNotMatchRow,
        setHideNotMatchRow,
        refreshOwner,
        highlightRevision,
        refreshHighlights,
        admission: searchQuery
          ? {
              required: attempt.required,
              registerDenial,
              attemptKey,
              retryKey: attempt.retried ? attemptKey : undefined,
              retry,
            }
          : undefined,
      }}
    >
      {children}
    </SearchContext.Provider>
  );
};
