import type { IQueryBaseRo } from '@teable/openapi';
import React from 'react';
export interface ISearchContext {
  refreshOwner?: React.RefObject<string | undefined>;
  highlightRevision?: number;
  refreshHighlights?: () => void;
  fieldId?: string;
  value?: string;
  searchQuery?: IQueryBaseRo['search'];
  setFieldId?: (fieldId: string) => void;
  setValue?: (value: string | undefined) => void;
  reset?: () => void;
  hideNotMatchRow?: boolean;
  setHideNotMatchRow?: (hideNotMatchRow: boolean) => void;
  admission?: {
    required: boolean;
    attemptKey: string;
    retryKey?: string;
    retry: () => void;
    registerDenial: () => void;
  };
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export const SearchContext = React.createContext<ISearchContext>({});
