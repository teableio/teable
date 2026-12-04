import { z } from 'zod';

/**
 * The `ids` query of the view, field and share `socket/snapshot-bulk` GET routes. The query parser
 * hands `?ids=x` over as a bare string, and array helpers that authorize the ids (lodash
 * `difference`, `includes`) do not fail on a string, they report nothing to deny. Parse to a real
 * array before any such check. A missing value is an empty list: axios leaves an empty array out
 * of the query.
 *
 * Not for the table route, which answers a bare or missing `ids` with 400 by contract (README,
 * "Table socket snapshot queries"), nor for the record routes, whose `ids` come in a JSON body and
 * are always an array.
 */
export const snapshotBulkIdsSchema = z.preprocess((ids) => {
  if (ids === undefined) return [];
  return typeof ids === 'string' ? [ids] : ids;
}, z.array(z.string()));
