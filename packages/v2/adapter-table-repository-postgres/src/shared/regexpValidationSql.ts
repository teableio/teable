// Seeded and embedded databases skip Prisma migrations. Keep this definition
// aligned with 20261230141500_add_valid_regex.
export const regexpValidationDefinition = `(pattern text)
RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $func$
BEGIN
  PERFORM regexp_replace('', pattern, '', 'g');
  RETURN pattern;
EXCEPTION WHEN invalid_regular_expression THEN
  RETURN NULL;
END;
$func$;`;

export const regexpValidationSql = `DO $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('teable_valid_regex:public', 0));
  IF to_regprocedure('public.teable_valid_regex(text)') IS NULL THEN
    CREATE FUNCTION public.teable_valid_regex${regexpValidationDefinition}
  END IF;
END;
$$;`;
