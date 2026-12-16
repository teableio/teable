import { sortBy } from 'lodash';
import type { ISelectOption } from '../../cell-value';

/**
 * Options whose label contains the search, the closest match first: Enter picks the first one, so
 * "male" must not put "Female" above "Male". Equally close options keep their order.
 */
export const searchOptions = (options: ISelectOption[], search: string): ISelectOption[] => {
  if (!search) return options;

  const term = search.toLowerCase();
  const matched = options.filter(({ label }) => label.toLowerCase().includes(term));
  return sortBy(matched, ({ label }) => {
    if (label === search) return 0;
    const lowerLabel = label.toLowerCase();
    if (lowerLabel === term) return 1;
    return lowerLabel.startsWith(term) ? 2 : 3;
  });
};
