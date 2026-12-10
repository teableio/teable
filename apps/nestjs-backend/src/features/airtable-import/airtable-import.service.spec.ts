import { FieldKeyType, FieldType, Relationship, ViewType } from '@teable/core';
import type { IViewRo } from '@teable/core';
import type { IImportAirtableIssue } from '@teable/openapi';
import { describe, expect, it, vi } from 'vitest';
import { AirtableImportService } from './airtable-import.service';
import type {
  IAirtableTablePlan,
  IPlannedDirectField,
  IPlannedLinkField,
} from './airtable-schema-mapper';

const service = new AirtableImportService(
  null as never,
  null as never,
  null as never,
  null as never,
  null as never,
  null as never,
  null as never,
  null as never,
  null as never,
  null as never,
  null as never,
  undefined
);

const linkField = (prefersSingle: boolean): IPlannedLinkField => ({
  airtableFieldId: 'fldLink',
  teableFieldId: 'fldTeable0000000001',
  name: 'Link',
  airtableForeignTableId: 'tblForeign',
  prefersSingle,
});

describe('AirtableImportService.decideRelationship', () => {
  it('follows the declared Airtable relationship', () => {
    expect(service['decideRelationship'](linkField(true))).toBe(Relationship.ManyOne);
    expect(service['decideRelationship'](linkField(false))).toBe(Relationship.ManyMany);
  });
});

describe('AirtableImportService.applyAiConfig', () => {
  const plannedAiField = (): IPlannedDirectField => ({
    airtableFieldId: 'fldAi',
    converter: 'aiText',
    aiPromptParts: [
      { text: 'Summarize ' },
      { airtableFieldId: 'fldTitle', fieldName: 'Title' },
      { airtableFieldId: 'fldGone', fieldName: 'Gone' },
    ],
    ro: { id: 'fldTeableAi00000001', name: 'Summary', type: FieldType.LongText, options: {} },
  });
  const fieldIdMap = { fldTitle: 'fldTeableTitle00001' };

  it('builds a customization AI config with mapped field references', () => {
    const issues: IImportAirtableIssue[] = [];
    const ro = service['applyAiConfig'](
      plannedAiField(),
      'openai@gpt@main',
      fieldIdMap,
      'T',
      issues
    );
    expect(ro.aiConfig).toMatchObject({
      type: 'customization',
      modelKey: 'openai@gpt@main',
      prompt: 'Summarize {fldTeableTitle00001}Gone',
      isAutoFill: false,
    });
    expect(issues).toHaveLength(0);
  });

  it('keeps the snapshot and reports when no AI model is configured', () => {
    const issues: IImportAirtableIssue[] = [];
    const ro = service['applyAiConfig'](plannedAiField(), undefined, fieldIdMap, 'T', issues);
    expect(ro.aiConfig).toBeUndefined();
    expect(issues[0]).toMatchObject({
      code: 'fieldDegraded',
      fieldName: 'Summary',
      fromType: 'aiText',
      reason: 'no AI model is configured',
    });
  });

  it('passes non-AI fields through untouched', () => {
    const issues: IImportAirtableIssue[] = [];
    const planned: IPlannedDirectField = {
      airtableFieldId: 'fldText',
      converter: 'string',
      ro: { name: 'Plain', type: FieldType.SingleLineText, options: {} },
    };
    expect(service['applyAiConfig'](planned, 'model@x@y', {}, 'T', issues)).toBe(planned.ro);
    expect(issues).toHaveLength(0);
  });
});

describe('AirtableImportService.createTableWithViews', () => {
  const viewLimits = { maxCreateTableViews: 20, maxViewsPerTable: 100 };
  const createRo = { name: 'T', fieldKeyType: FieldKeyType.Id, fields: [], records: [] };

  const planWithViews = (count: number): IAirtableTablePlan => ({
    airtableTableId: 'tblAirtable',
    name: 'T',
    fields: [],
    views: Array.from({ length: count }, (_, i) => ({ name: `V${i}`, type: ViewType.Grid })),
    viewSources: Array.from({ length: count }, (_, i) => ({
      airtableViewId: `viw${i}`,
      teableViewType: ViewType.Grid,
    })),
    linkFields: [],
    lookupFields: [],
    countFields: [],
    formulaFields: [],
    rollupFields: [],
  });

  const setup = (failViewName?: string) => {
    const createTable = vi.fn(async (_baseId: string, ro: { views: IViewRo[] }) => ({
      id: 'tblNew',
      views: ro.views.map((view, i) => ({
        id: `viwInitial${i}`,
        name: view.name,
        type: view.type,
      })),
    }));
    const createView = vi.fn(async (_tableId: string, view: IViewRo) => {
      if (view.name === failViewName) throw new Error('boom');
      return { id: `viwAdded_${view.name}`, name: view.name, type: view.type };
    });
    const instance = new AirtableImportService(
      null as never,
      { createTable } as never,
      null as never,
      null as never,
      { createView } as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      undefined
    );
    return { instance, createTable, createView };
  };

  it('creates every view with the table when they fit in one request', async () => {
    const { instance, createTable, createView } = setup();
    const issues: IImportAirtableIssue[] = [];
    const result = await instance['createTableWithViews']({
      baseId: 'bse',
      tablePlan: planWithViews(3),
      createRo,
      viewLimits,
      issues,
    });
    expect(createTable.mock.calls[0][1].views).toHaveLength(3);
    expect(createView).not.toHaveBeenCalled();
    expect(result.views.map((view) => view?.name)).toEqual(['V0', 'V1', 'V2']);
    expect(issues).toHaveLength(0);
  });

  it('adds views past the per-request limit after the table is created', async () => {
    const { instance, createTable, createView } = setup();
    const issues: IImportAirtableIssue[] = [];
    const result = await instance['createTableWithViews']({
      baseId: 'bse',
      tablePlan: planWithViews(25),
      createRo,
      viewLimits,
      issues,
    });
    expect(createTable.mock.calls[0][1].views).toHaveLength(20);
    expect(createView).toHaveBeenCalledTimes(5);
    expect(result.views).toHaveLength(25);
    expect(result.views[24]).toMatchObject({ id: 'viwAdded_V24', name: 'V24' });
    expect(issues).toHaveLength(0);
  });

  it('skips views past the per-table total and reports them', async () => {
    const { instance, createView } = setup();
    const issues: IImportAirtableIssue[] = [];
    const result = await instance['createTableWithViews']({
      baseId: 'bse',
      tablePlan: planWithViews(103),
      createRo,
      viewLimits,
      issues,
    });
    expect(createView).toHaveBeenCalledTimes(80);
    expect(result.views).toHaveLength(103);
    expect(result.views.slice(100)).toEqual([undefined, undefined, undefined]);
    expect(issues.map((issue) => issue.viewName)).toEqual(['V100', 'V101', 'V102']);
    expect(issues[0]).toMatchObject({ code: 'viewSkipped', tableName: 'T', fromType: 'grid' });
  });

  it('keeps view alignment when adding one view fails', async () => {
    const { instance } = setup('V21');
    const issues: IImportAirtableIssue[] = [];
    const result = await instance['createTableWithViews']({
      baseId: 'bse',
      tablePlan: planWithViews(23),
      createRo,
      viewLimits,
      issues,
    });
    expect(result.views[21]).toBeUndefined();
    expect(result.views[22]).toMatchObject({ name: 'V22' });
    expect(issues).toEqual([
      expect.objectContaining({ code: 'viewSkipped', viewName: 'V21', reason: 'boom' }),
    ]);
  });

  it('does not count a failed view toward the per-table total', async () => {
    const { instance, createView } = setup('V50');
    const issues: IImportAirtableIssue[] = [];
    const result = await instance['createTableWithViews']({
      baseId: 'bse',
      tablePlan: planWithViews(102),
      createRo,
      viewLimits,
      issues,
    });
    expect(createView).toHaveBeenCalledTimes(81);
    expect(result.views).toHaveLength(102);
    expect(result.views[50]).toBeUndefined();
    expect(result.views[100]).toMatchObject({ name: 'V100' });
    expect(result.views[101]).toBeUndefined();
    expect(result.views.filter(Boolean)).toHaveLength(100);
    expect(issues.map((issue) => issue.viewName)).toEqual(['V50', 'V101']);
  });
});
