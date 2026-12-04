import { tableFieldInputSchema } from '@teable/v2-core';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import {
  applyFieldFormattingToPayload,
  buildConditionalLookupFieldInput,
} from './adapters/extended-fields-http';
import {
  buildCreateTablesRelationFieldInput,
  buildFormulaFieldInput,
  buildUpdateFieldPayload,
  preAllocateDomainIds,
} from './adapters/v2-shared';
import * as Teable from './core';
import { withPrecision } from './core/formula';
import {
  assembleModel,
  Command,
  compileDomainSync,
  DomainCompileError,
  Entity,
  expr,
  fn,
  lookup,
  Model,
  Module,
  primary,
  Query,
  ref,
  rollup,
  type EntityBinding,
} from './index';

function captureCompileError(run: () => unknown): DomainCompileError {
  try {
    run();
  } catch (err) {
    if (err instanceof DomainCompileError) return err;
    throw err;
  }
  throw new Error('Expected compileDomainSync to throw DomainCompileError');
}

describe('Compiler duplicate Query/Command diagnostics & computed Teable.format support', () => {
  describe('Fix #3: DUPLICATE_QUERY_NAME and DUPLICATE_COMMAND_NAME', () => {
    const Branch = Entity('Branch', {
      name: Schema.NonEmptyString.pipe(primary),
      code: Schema.NonEmptyString,
      active: Schema.Boolean,
    });

    it('emits DUPLICATE_QUERY_NAME when two distinct queries share the same name', () => {
      const q1 = Query.records('branches', {
        from: Branch,
        select: (f) => [f.name],
      });
      const q2 = Query.records('branches', {
        from: Branch,
        select: (f) => [f.code],
      });

      const err = captureCompileError(() =>
        compileDomainSync(
          Model('DupQueryApp', {
            entities: [Branch],
            queries: [q1, q2],
          })
        )
      );

      expect(err.diagnostics).toEqual(
        expect.arrayContaining([
          {
            code: 'DUPLICATE_QUERY_NAME',
            path: 'Query.branches',
            message: "Duplicate query 'branches'",
          },
        ])
      );
    });

    it('emits DUPLICATE_COMMAND_NAME when two distinct commands share the same name', () => {
      const c1 = Command.create('saveBranch', {
        target: Branch,
        input: Schema.Struct({ name: Schema.NonEmptyString, code: Schema.NonEmptyString }),
      });
      const c2 = Command.update('saveBranch', {
        target: Branch,
        patch: { active: true },
      });

      const err = captureCompileError(() =>
        compileDomainSync(
          Model('DupCommandApp', {
            entities: [Branch],
            commands: [c1, c2],
          })
        )
      );

      expect(err.diagnostics).toEqual(
        expect.arrayContaining([
          {
            code: 'DUPLICATE_COMMAND_NAME',
            path: 'Command.saveBranch',
            message: "Duplicate command 'saveBranch'",
          },
        ])
      );
    });

    it('deduplicates identical Query/Command object references across modules without false positives', () => {
      const listBranches = Query.records('listBranches', {
        from: Branch,
        select: (f) => [f.name],
      });
      const createBranch = Command.create('createBranch', {
        target: Branch,
        input: Schema.Struct({
          name: Schema.NonEmptyString,
          code: Schema.NonEmptyString,
          active: Schema.Boolean,
        }),
      });

      const modA = Module('OrgA', {
        entities: [Branch],
        queries: [listBranches],
        commands: [createBranch],
      });
      const modB = Module('OrgB', {
        queries: [listBranches],
        commands: [createBranch],
      });

      const ir = compileDomainSync(assembleModel('SharedRefsApp', [modA, modB]));
      expect(ir.queries.map((q) => q.name)).toEqual(['listBranches']);
      expect(ir.commands.map((c) => c.name)).toEqual(['createBranch']);
    });
  });

  describe('Fix #4: Teable.format on FormulaExpr, Rollup, Lookup, and ConditionalLookup', () => {
    it('supports Teable.format on all computed types, preserves metadata through label/pipe chains, compiles IR, and emits clean adapter payloads', () => {
      const Department = Entity('Department', {
        name: Schema.NonEmptyString.pipe(primary),
        budget: Schema.Number,
        establishedAt: Schema.DateFromString,
      });

      const EmployeeBase = Entity('Employee', {
        name: Schema.NonEmptyString.pipe(primary),
        department: ref(Department),
        baseSalary: Schema.Number,
        bonusRate: Schema.Number,
        hiredAt: Schema.DateFromString,
      });

      const Employee = EmployeeBase.computed((f, e) => {
        const netSalaryExpr = f.baseSalary
          .mul(1.1)
          .pipe(Teable.label('净薪资'), Teable.format.currency({ symbol: '¥', precision: 2 }));

        const reversedChainExpr = f.baseSalary
          .add(100)
          .pipe(Teable.format.currency({ symbol: '$', precision: 0 }), Teable.label('总包'));

        const dotLabelExpr = withPrecision(
          expr<number>`${f.baseSalary} + ${f.bonusRate}`.pipe(
            Teable.format.decimal({ precision: 2 })
          ),
          2
        ).label('精度薪资');

        const bonusRatioExpr = fn
          .if(f.bonusRate.gt(0), f.bonusRate, 0)
          .pipe(Teable.format.percent({ precision: 1 }));

        const formattedDateFormula = expr<string>`DATETIME_FORMAT(${f.hiredAt}, 'YYYY-MM-DD')`.pipe(
          Teable.format.date({ date: 'YYYY/MM/DD', time: 'None', timeZone: 'Asia/Shanghai' })
        );

        const deptBudgetLookup = lookup(e.via('department', Department).budget)
          .pipe(Teable.format.currency({ symbol: '¥', precision: 0 }))
          .label('部门预算');

        const deptDateLookup = lookup(e.via('department', Department).establishedAt).pipe(
          Teable.format.date({ date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'UTC' }),
          Teable.label('部门成立时间')
        );

        const condLookupBudget = Teable.conditionalLookup(Department, 'budget', {
          filter: Department.f.budget.gte(1000),
          isUnique: true,
        }).pipe(Teable.label('大额部门预算'), Teable.format.decimal({ precision: 1 }));

        return {
          netSalary: netSalaryExpr,
          reversedChain: reversedChainExpr,
          dotLabel: dotLabelExpr,
          bonusRatio: bonusRatioExpr,
          formattedDateFormula,
          deptBudgetLookup,
          deptDateLookup,
          condLookupBudget,
        };
      });

      const DepartmentWithRollup = Department.computed((_f, e) => ({
        avgSalary: rollup(e.from(Employee, 'department').baseSalary, 'average')
          .pipe(Teable.format.decimal({ precision: 1 }))
          .label('平均薪资'),
        totalSalary: rollup(e.from(Employee, 'department').baseSalary, 'sum').pipe(
          Teable.label('总薪资'),
          Teable.format.currency({ symbol: '¥', precision: 2 })
        ),
        condRollupBudget: Teable.conditionalRollup(Employee, 'baseSalary', 'sum', {
          filter: Employee.f.baseSalary.gt(0),
          timeZone: 'Asia/Shanghai',
        }).pipe(Teable.format.currency({ symbol: '$', precision: 2 }), Teable.label('条件汇总')),
      }));

      const ir = compileDomainSync(
        assembleModel('PayrollApp', [{ Employee, Department: DepartmentWithRollup }])
      );

      const empIr = ir.entities.find((ent) => ent.name === 'Employee')!;
      const deptIr = ir.entities.find((ent) => ent.name === 'Department')!;

      const netSalary = empIr.fields.find((fld) => fld.logicalName === 'netSalary')!;
      expect(netSalary.displayName).toBe('净薪资');
      expect(netSalary.formatting).toEqual({ kind: 'currency', symbol: '¥', precision: 2 });

      const reversedChain = empIr.fields.find((fld) => fld.logicalName === 'reversedChain')!;
      expect(reversedChain.displayName).toBe('总包');
      expect(reversedChain.formatting).toEqual({ kind: 'currency', symbol: '$', precision: 0 });

      const dotLabel = empIr.fields.find((fld) => fld.logicalName === 'dotLabel')!;
      expect(dotLabel.displayName).toBe('精度薪资');
      expect(dotLabel.precision).toBe(2);
      expect(dotLabel.formula?.referencedFields).toEqual(['baseSalary', 'bonusRate']);
      expect(dotLabel.formatting).toEqual({ kind: 'decimal', precision: 2 });

      const bonusRatio = empIr.fields.find((fld) => fld.logicalName === 'bonusRatio')!;
      expect(bonusRatio.formatting).toEqual({ kind: 'percent', precision: 1 });

      const dateFormula = empIr.fields.find((fld) => fld.logicalName === 'formattedDateFormula')!;
      expect(dateFormula.formatting).toEqual({
        kind: 'date',
        date: 'YYYY/MM/DD',
        time: 'None',
        timeZone: 'Asia/Shanghai',
      });

      const deptBudgetLookup = empIr.fields.find((fld) => fld.logicalName === 'deptBudgetLookup')!;
      expect(deptBudgetLookup.displayName).toBe('部门预算');
      expect(deptBudgetLookup.formatting).toEqual({ kind: 'currency', symbol: '¥', precision: 0 });

      const deptDateLookup = empIr.fields.find((fld) => fld.logicalName === 'deptDateLookup')!;
      expect(deptDateLookup.displayName).toBe('部门成立时间');
      expect(deptDateLookup.formatting).toEqual({
        kind: 'date',
        date: 'YYYY-MM-DD',
        time: 'HH:mm',
        timeZone: 'UTC',
      });

      const condLookupBudget = empIr.fields.find((fld) => fld.logicalName === 'condLookupBudget')!;
      expect(condLookupBudget.displayName).toBe('大额部门预算');
      expect(condLookupBudget.conditionalLookup?.isUnique).toBe(true);
      expect(condLookupBudget.formatting).toEqual({ kind: 'decimal', precision: 1 });

      const avgSalary = deptIr.fields.find((fld) => fld.logicalName === 'avgSalary')!;
      expect(avgSalary.displayName).toBe('平均薪资');
      expect(avgSalary.rollup?.inverseSourceEntity).toBe('Employee');
      expect(avgSalary.rollup?.inverseLinkField).toBe('department');
      expect(avgSalary.formatting).toEqual({ kind: 'decimal', precision: 1 });

      const totalSalary = deptIr.fields.find((fld) => fld.logicalName === 'totalSalary')!;
      expect(totalSalary.displayName).toBe('总薪资');
      expect(totalSalary.formatting).toEqual({ kind: 'currency', symbol: '¥', precision: 2 });

      const condRollupBudget = deptIr.fields.find((fld) => fld.logicalName === 'condRollupBudget')!;
      expect(condRollupBudget.displayName).toBe('条件汇总');
      expect(condRollupBudget.conditionalRollup?.timeZone).toBe('Asia/Shanghai');
      expect(condRollupBudget.formatting).toEqual({ kind: 'currency', symbol: '$', precision: 2 });

      // Verify adapter payload emission for formula, rollup, lookup, and conditionalLookup
      const preAlloc = preAllocateDomainIds(ir);
      const empAlloc = preAlloc.get('Employee')!;
      const deptAlloc = preAlloc.get('Department')!;

      const formulaInput = buildFormulaFieldInput(
        netSalary,
        empAlloc.fieldIds.netSalary!,
        empAlloc.fieldIds
      );
      expect(tableFieldInputSchema.safeParse(formulaInput).success).toBe(true);
      expect(formulaInput).toMatchObject({
        type: 'formula',
        options: {
          formatting: { type: 'currency', symbol: '¥', precision: 2 },
        },
      });

      const rollupInput = buildCreateTablesRelationFieldInput(
        deptIr,
        avgSalary,
        deptAlloc.fieldIds.avgSalary!,
        ir,
        preAlloc
      );
      expect(tableFieldInputSchema.safeParse(rollupInput).success).toBe(true);
      expect(rollupInput).toMatchObject({
        type: 'rollup',
        options: {
          expression: 'average({values})',
          formatting: { type: 'decimal', precision: 1 },
        },
      });

      const lookupInput = buildCreateTablesRelationFieldInput(
        empIr,
        deptDateLookup,
        empAlloc.fieldIds.deptDateLookup!,
        ir,
        preAlloc
      );
      expect(tableFieldInputSchema.safeParse(lookupInput).success).toBe(true);
      if (!lookupInput) throw new Error('Expected lookupInput');
      expect(
        applyFieldFormattingToPayload(
          {
            type: String(lookupInput.type),
            ...(typeof lookupInput === 'object' &&
            lookupInput !== null &&
            'innerOptions' in lookupInput
              ? { innerOptions: lookupInput.innerOptions }
              : {}),
          },
          deptDateLookup.formatting
        )
      ).toMatchObject({
        type: 'lookup',
        innerOptions: {
          formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'UTC' },
        },
      });

      const formattedCondLookupSpec = Teable.conditionalLookup(Department, 'budget', {
        filter: Department.f.budget.gte(1000),
      }).pipe(Teable.format.currency({ symbol: '¥', precision: 2 }));
      const bindings: Record<string, EntityBinding> = {
        Employee: {
          tableId: empAlloc.tableId,
          primaryFieldId: empAlloc.primaryFieldId,
          writeMode: 'open',
          fields: empAlloc.fieldIds,
          fieldMeta: {},
          views: {},
        },
        Department: {
          tableId: deptAlloc.tableId,
          primaryFieldId: deptAlloc.primaryFieldId,
          writeMode: 'open',
          fields: deptAlloc.fieldIds,
          fieldMeta: {},
          views: {},
        },
      };
      const condLookupInput = buildConditionalLookupFieldInput({
        id: empAlloc.fieldIds.condLookupBudget,
        name: 'condLookupBudget',
        spec: formattedCondLookupSpec,
        bindings,
        hostEntityName: 'Employee',
      });
      expect(tableFieldInputSchema.safeParse(condLookupInput).success).toBe(true);
      expect(condLookupInput).toMatchObject({
        type: 'conditionalLookup',
        innerOptions: {
          formatting: { type: 'currency', symbol: '¥', precision: 2 },
        },
      });

      expect(buildUpdateFieldPayload(netSalary, bindings.Employee!)).toMatchObject({
        type: 'formula',
        options: { formatting: { type: 'currency', symbol: '¥', precision: 2 } },
      });
      expect(buildUpdateFieldPayload(avgSalary, bindings.Department!)).toMatchObject({
        type: 'rollup',
        options: { formatting: { type: 'decimal', precision: 1 } },
      });
      expect(buildUpdateFieldPayload(deptDateLookup, bindings.Employee!)).toMatchObject({
        type: 'lookup',
        innerOptions: { formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'UTC' } },
      });
      expect(buildUpdateFieldPayload(condLookupBudget, bindings.Employee!)).toMatchObject({
        type: 'conditionalLookup',
        innerOptions: { formatting: { type: 'decimal', precision: 1 } },
      });
    });

    it('preserves evaluate callback and hasRawBraces when formatting is attached to FormulaExpr', () => {
      const Invoice = Entity('Invoice', {
        name: Schema.NonEmptyString.pipe(primary),
        qty: Schema.Number,
        unitPrice: Schema.Number,
      });
      const f = Invoice.f;

      const subtotal = f.qty
        .mul(f.unitPrice)
        .pipe(Teable.format.currency({ symbol: '¥', precision: 2 }), Teable.label('小计'));

      expect(subtotal.evaluate?.({ qty: 3, unitPrice: 40 })).toBe(120);
      expect(subtotal.displayName).toBe('小计');
      expect(subtotal.formatting).toEqual({ kind: 'currency', symbol: '¥', precision: 2 });

      const rawBracesExpr = expr<number>`${f.qty} * {unitPrice}`.pipe(
        Teable.format.decimal({ precision: 2 })
      );
      expect(rawBracesExpr.hasRawBraces).toBe(true);
      expect(rawBracesExpr.formatting).toEqual({ kind: 'decimal', precision: 2 });

      const WithRaw = Invoice.computed(() => ({ badTotal: rawBracesExpr }));
      const rawErr = captureCompileError(() =>
        compileDomainSync(Model('RawBracesApp', { entities: [WithRaw] }))
      );
      expect(rawErr.diagnostics.some((d) => d.code === 'RAW_FORMULA_FIELD_REF')).toBe(true);
    });
  });
});
