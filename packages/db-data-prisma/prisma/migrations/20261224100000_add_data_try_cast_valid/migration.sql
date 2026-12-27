-- BYODB runs migrations with search_path set to the connection's internal schema.
-- A shared default database may already have the helper from the main migrations.
DO $$
BEGIN
  IF to_regprocedure('pg_catalog.pg_input_is_valid(text,text)') IS NOT NULL
     OR to_regprocedure(format('%I.teable_try_cast_valid(text,text)', current_schema())) IS NOT NULL THEN
    RETURN;
  END IF;

  -- Keep the supported casts in sync with 20260907111000_extend_try_cast_double_precision.
  -- Timestamp casts depend on session settings, so this function must stay STABLE.
  CREATE FUNCTION teable_try_cast_valid(input_text text, target_type text)
  RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  AS $func$
  BEGIN
    IF input_text IS NULL THEN
      RETURN TRUE;
    END IF;

    CASE target_type
      WHEN 'jsonb' THEN
        PERFORM input_text::jsonb;
      WHEN 'numeric' THEN
        PERFORM input_text::numeric;
      WHEN 'double precision' THEN
        PERFORM input_text::double precision;
      WHEN 'timestamptz' THEN
        PERFORM input_text::timestamptz;
      WHEN 'timestamp' THEN
        PERFORM input_text::timestamp;
      ELSE
        RETURN FALSE;
    END CASE;
    RETURN TRUE;
  EXCEPTION WHEN OTHERS THEN
    RETURN FALSE;
  END;
  $func$;
END;
$$;
