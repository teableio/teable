-- BYODB sets search_path to the data schema. Shared databases may already
-- have the function from the main migration under a different owner.
DO $$
BEGIN
  IF to_regprocedure(format('%I.teable_valid_regex(text)', current_schema())) IS NULL THEN
    CREATE FUNCTION teable_valid_regex(pattern text)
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
  END IF;
END;
$$;
