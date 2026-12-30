CREATE OR REPLACE FUNCTION public.teable_valid_regex(pattern text)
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
$func$;
