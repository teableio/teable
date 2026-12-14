import { sql } from 'kysely';

// Old partial continuations used affected_field_ids for the outputs changed so far.
// Read control targets separately so the worker can still propagate that exact set.
const controlIdsSql = (prefix: string) => {
  const stats = `${prefix}dirty_stats`;
  return `(case
    when ${prefix}change_type = 'seed' then
      case when ${stats} -> 'pausedTargetFieldIds' is not null
        then array(select jsonb_array_elements_text(${stats} -> 'pausedTargetFieldIds'))
        when ${stats} ->> 'pausedFieldId' is not null then array[${stats} ->> 'pausedFieldId']
        else array[]::text[] end
    when ${stats} ->> 'ledgerScopeId' <> ${prefix}id
      and ${stats} -> 'partialOutputFieldIds' is null then array(
        select jsonb_array_elements_text(step -> 'fieldIds') from jsonb_array_elements(${prefix}steps) step
        union select edge ->> 'toFieldId' from jsonb_array_elements(${prefix}edges) edge
          where edge ->> 'toFieldId' is not null
        union select jsonb_array_elements_text(edge -> 'propagationTargetFieldIds')
          from jsonb_array_elements(${prefix}edges) edge
      )
    else ${prefix}affected_field_ids end)`;
};

/** Shared by the worker and the host's raw maintenance queries (outbox alias o). */
export const COMPUTED_FIELD_CONTROL_IDS_SQL = controlIdsSql('o.');
const unqualifiedIds = sql.raw<string[]>(controlIdsSql(''));
const qualifiedIds = sql.raw<string[]>(COMPUTED_FIELD_CONTROL_IDS_SQL);
export const fieldControlIds = (alias?: string) => {
  if (alias === undefined) return unqualifiedIds;
  if (alias === 'o') return qualifiedIds;
  return sql.raw<string[]>(controlIdsSql(`"${alias.replaceAll('"', '""')}".`));
};
