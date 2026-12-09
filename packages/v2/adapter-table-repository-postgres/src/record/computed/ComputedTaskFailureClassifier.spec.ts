import { domainError } from '@teable/v2-core';
import { describe, expect, it } from 'vitest';

import {
  classifyComputedTaskFailure,
  isTableProvisionPendingError,
  TABLE_PROVISION_PENDING_CODE,
  normalizeComputedTaskError,
} from './ComputedTaskFailureClassifier';

describe('classifyComputedTaskFailure', () => {
  it('classifies deterministic postgres sql generation errors as non-retryable code bugs', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message:
          'Unexpected unit of work error: error: cannot cast type jsonb to timestamp with time zone',
      })
    );

    expect(failure).toEqual({
      failureKind: 'computed_code_bug',
      failureReason: 'postgres_sql_generation_error',
      retryable: false,
    });
  });

  it('classifies invalid-input-syntax (22P02) as a non-retryable sql generation bug', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message:
          'Unexpected unit of work error: error: invalid input syntax for type double precision: "[1.25]"',
      })
    );

    expect(failure).toEqual({
      failureKind: 'computed_code_bug',
      failureReason: 'postgres_sql_generation_error',
      retryable: false,
    });
  });

  it('classifies invalid-input-syntax by SQLSTATE 22P02 as a non-retryable sql generation bug', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message: 'unexpected database error (SQLSTATE 22P02)',
      })
    );

    expect(failure).toEqual({
      failureKind: 'computed_code_bug',
      failureReason: 'postgres_sql_generation_error',
      retryable: false,
    });
  });

  it('classifies statement timeouts separately as retryable', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message: 'canceling statement due to statement timeout',
      })
    );

    expect(failure).toEqual({
      failureKind: 'statement_timeout',
      failureReason: 'statement_timeout',
      retryable: true,
    });
  });

  it('classifies deterministic computed cell limits as non-retryable', () => {
    const failure = classifyComputedTaskFailure(
      domainError.validation({
        code: 'validation.limit.computed_cell_value_max_bytes',
        message: 'Table data safety limit exceeded: validation.limit.computed_cell_value_max_bytes',
      })
    );

    expect(failure).toEqual({
      failureKind: 'data_safety_limit',
      failureReason: 'computed_cell_value_max_bytes',
      retryable: false,
    });
  });

  it('classifies not-null constraint violations as non-retryable data constraints', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message:
          'Unexpected unit of work error: error: null value in column "Status" of relation "New_tablefp58qAZIDM" violates not-null constraint',
      })
    );

    expect(failure).toEqual({
      failureKind: 'data_constraint',
      failureReason: 'integrity_constraint_violation',
      retryable: false,
    });
  });

  it('classifies unique constraint violations as non-retryable data constraints', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message:
          'error: duplicate key value violates unique constraint "New_tablefp58qAZIDM_Product_ID_key"',
      })
    );

    expect(failure).toEqual({
      failureKind: 'data_constraint',
      failureReason: 'integrity_constraint_violation',
      retryable: false,
    });
  });

  it('classifies stale field references as non-retryable obsolete plans', () => {
    const failure = classifyComputedTaskFailure(
      domainError.notFound({
        message: 'Field not found',
      })
    );

    expect(failure).toEqual({
      failureKind: 'obsolete_plan',
      failureReason: 'stale_field_reference',
      retryable: false,
    });
  });

  it('classifies context-enriched stale field references as non-retryable obsolete plans', () => {
    const failure = classifyComputedTaskFailure(
      domainError.notFound({
        code: 'record.computed.field_not_found',
        message:
          'Field not found: fldAAAAAAAAAAAAAAAA on table tblBBBBBBBBBBBBBBBB (resolving conditional field-reference foreign key)',
      })
    );

    expect(failure).toEqual({
      failureKind: 'obsolete_plan',
      failureReason: 'stale_field_reference',
      retryable: false,
    });
  });

  it('classifies stale table references by error code as non-retryable obsolete plans', () => {
    const failure = classifyComputedTaskFailure(
      domainError.notFound({
        code: 'table.not_found',
        message: 'Table not found (TableByIdSpec) tableId=tbl8NGJLE54NQY50VUu',
      })
    );

    expect(failure).toEqual({
      failureKind: 'obsolete_plan',
      failureReason: 'stale_table_reference',
      retryable: false,
    });
  });

  it('classifies a pending provision table as retryable instead of obsolete', () => {
    const error = domainError.notFound({
      code: TABLE_PROVISION_PENDING_CODE,
      message:
        'Table not found (TableByIdSpec) tableId=tbl8NGJLE54NQY50VUu (provision_state=pending)',
    });
    expect(classifyComputedTaskFailure(error)).toEqual({
      failureKind: 'transient',
      failureReason: 'provision_pending',
      retryable: true,
    });
    expect(isTableProvisionPendingError(error)).toBe(true);
  });

  it('classifies a table.not_found wait-budget message as retryable provision pending', () => {
    const failure = classifyComputedTaskFailure(
      domainError.notFound({
        code: 'table.not_found',
        message:
          'Table not found (TableByIdSpec) tableId=tbl8NGJLE54NQY50VUu (provision_state=pending after 10000ms wait)',
      })
    );

    expect(failure).toEqual({
      failureKind: 'transient',
      failureReason: 'provision_pending',
      retryable: true,
    });
  });

  it('does not treat a table-not-found message without the code as a stale table reference', () => {
    const failure = classifyComputedTaskFailure(
      domainError.notFound({
        message: 'Table not found (TableByIdSpec) tableId=tbl8NGJLE54NQY50VUu',
      })
    );

    expect(failure).toEqual({
      failureKind: 'transient',
      failureReason: 'unknown',
      retryable: true,
    });
  });

  it('classifies TypeError during dirty propagation as a non-retryable code bug', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message:
          'Failed to propagate dirty records: TypeError: linkField.relationship is not a function',
      })
    );

    expect(failure).toEqual({
      failureKind: 'computed_code_bug',
      failureReason: 'runtime_type_error',
      retryable: false,
    });
  });

  it('classifies missing physical relations as non-retryable storage errors', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message:
          'Failed to propagate dirty records: error: relation "bseQKmXLJBzVxn1zqnR.tbl3UUEXhxH8e0q84MW" does not exist',
      })
    );

    expect(failure).toEqual({
      failureKind: 'storage_missing',
      failureReason: 'missing_relation',
      retryable: false,
    });
  });

  it('classifies a crafted relation message in linear time', () => {
    const start = performance.now();
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({ message: 'relation '.repeat(20_000) })
    );
    expect(failure.failureReason).not.toBe('missing_relation');
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it.each([
    'error: function concat_ws(integer, unknown, text[]) does not exist',
    'error: CASE types integer and text cannot be matched',
    'error: column "Status" does not exist',
  ])('classifies %s as a sql generation bug', (message) => {
    expect(classifyComputedTaskFailure(domainError.infrastructure({ message })).failureReason).toBe(
      'postgres_sql_generation_error'
    );
  });

  it.each(['cannot cast type ', 'function ', 'case types ', 'column '])(
    'classifies a message repeating %j in linear time',
    (prefix) => {
      const start = performance.now();
      const failure = classifyComputedTaskFailure(
        domainError.infrastructure({ message: prefix.repeat(20_000) })
      );
      expect(failure.failureReason).not.toBe('postgres_sql_generation_error');
      expect(performance.now() - start).toBeLessThan(1000);
    }
  );

  it('classifies read-only database rejections as non-retryable storage errors', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message:
          'Outbox transaction failed: error: cannot execute SELECT FOR UPDATE in a read-only transaction',
      })
    );

    expect(failure).toEqual({
      failureKind: 'storage_readonly',
      failureReason: 'readonly_database',
      retryable: false,
    });
  });

  it('classifies read-only database rejections by SQLSTATE code as non-retryable storage errors', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message: 'unexpected database error (SQLSTATE 25006)',
      })
    );

    expect(failure).toEqual({
      failureKind: 'storage_readonly',
      failureReason: 'readonly_database',
      retryable: false,
    });
  });

  it('classifies JavaScript call-stack overflows as non-retryable code bugs', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message: 'Unexpected unit of work error: RangeError: Maximum call stack size exceeded',
      })
    );

    expect(failure).toEqual({
      failureKind: 'computed_code_bug',
      failureReason: 'call_stack_overflow',
      retryable: false,
    });
  });

  it('keeps unknown infrastructure errors retryable', () => {
    const failure = classifyComputedTaskFailure(
      domainError.infrastructure({
        message: 'connection terminated unexpectedly',
      })
    );

    expect(failure).toEqual({
      failureKind: 'transient',
      failureReason: 'unknown',
      retryable: true,
    });
  });
  it('classifies exact structured formula budget codes without accepting similar text', () => {
    const budget = domainError.infrastructure({
      message: 'limit reached',
      details: { cause: { code: 'validation.limit.formula_compile_nodes_max' } },
    });
    expect(classifyComputedTaskFailure(budget)).toMatchObject({
      failureKind: 'data_safety_limit',
      failureReason: 'formula_compile_budget',
      retryable: false,
    });
    expect(
      classifyComputedTaskFailure(
        domainError.infrastructure({ message: 'validation.limit.formula_compile_nodes_max' })
      ).failureKind
    ).toBe('transient');
  });

  it('classifies stage exhaustion and structured PostgreSQL program limits as non-retryable', () => {
    expect(
      classifyComputedTaskFailure(
        domainError.infrastructure({
          code: 'computed.stage_depth_exhausted',
          message: 'incomplete',
        })
      )
    ).toMatchObject({
      failureKind: 'data_safety_limit',
      failureReason: 'stage_depth_exhausted',
      retryable: false,
    });
    expect(
      classifyComputedTaskFailure(
        domainError.infrastructure({ message: 'resource', cause: { sqlState: '54000' } })
      )
    ).toMatchObject({
      failureKind: 'data_safety_limit',
      failureReason: 'computed_resource_limit',
      retryable: false,
    });
    expect(
      classifyComputedTaskFailure(domainError.infrastructure({ message: 'SQLSTATE 54000' }))
        .failureKind
    ).toBe('transient');
  });

  it('normalizes structured PostgreSQL program limits while preserving unrelated errors', () => {
    const original = domainError.infrastructure({
      message: 'resource',
      details: { code: '54001' },
    });
    const normalized = normalizeComputedTaskError(original);
    expect(normalized.code).toBe('computed.resource_limit');
    expect(normalized.message).not.toContain('54001');
    const untouched = domainError.infrastructure({ message: 'SQLSTATE 54001' });
    expect(normalizeComputedTaskError(untouched)).toBe(untouched);
    expect(
      normalizeComputedTaskError(domainError.infrastructure({ message: 'ordinary failure' })).code
    ).toBe('infrastructure');
  });

  it('classifies an invalid persisted condition operator as a non-retryable obsolete plan', () => {
    const failure = classifyComputedTaskFailure(
      domainError.validation({
        code: 'field.condition.invalid_operator_for_field',
        message: 'Invalid record condition operator "is" for field fldInvalidOperator',
      })
    );

    expect(failure).toEqual({
      failureKind: 'obsolete_plan',
      failureReason: 'invalid_condition',
      retryable: false,
    });
  });

  it('classifies invariant violations as non-retryable code bugs', () => {
    const failure = classifyComputedTaskFailure(
      domainError.invariant({
        message: 'Conditional rollup field-reference set-based path requires a filter',
      })
    );

    expect(failure).toEqual({
      failureKind: 'computed_code_bug',
      failureReason: 'computed_invariant_violation',
      retryable: false,
    });
  });

  it('classifies a collapsed multi-error condition builder as a non-retryable obsolete plan', () => {
    const failure = classifyComputedTaskFailure(
      domainError.validation({
        code: 'spec.builder',
        message: 'Specification builder errors',
        details: {
          errors: [
            'Invalid record condition operator for field fldOne: "is"',
            'Invalid record condition operator for field fldTwo: "is"',
          ],
        },
      })
    );

    expect(failure).toEqual({
      failureKind: 'obsolete_plan',
      failureReason: 'invalid_condition',
      retryable: false,
    });
  });

  it('classifies custom invariant codes as non-retryable code bugs', () => {
    const failure = classifyComputedTaskFailure(
      domainError.invariant({
        code: 'invariant.missing_db_field_name',
        message: 'Missing db field name',
      })
    );

    expect(failure).toEqual({
      failureKind: 'computed_code_bug',
      failureReason: 'computed_invariant_violation',
      retryable: false,
    });
  });
});
