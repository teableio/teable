import { noop } from 'lodash';
import { useContext } from 'react';
import { SearchContext } from '../context/query';

export function useSearch() {
  const search = useContext(SearchContext);

  return {
    ...search,
    // Keep the typed query for recovery while data consumers use the ordinary view again.
    filteringSearchQuery:
      search.searchQuery?.[2] && !search.admission?.required ? search.searchQuery : undefined,
    setFieldId: search.setFieldId || noop,
    setValue: search.setValue || noop,
    reset: search.reset || noop,
    setHideNotMatchRow: search.setHideNotMatchRow || noop,
  };
}
