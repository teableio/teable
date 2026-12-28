import { CellValueType, FormulaFieldCore } from '@teable/core';
import {
  listReferencedFieldIds,
  replaceReferencedFieldIds,
  translateAirtableFormula,
} from './airtable-formula-translator';

const expr = (formula: string): string => {
  const result = translateAirtableFormula(formula);
  if (!result.ok) throw new Error(`expected ok, got: ${result.reason}`);
  return result.expression;
};

describe('translateAirtableFormula', () => {
  it('preserves field references, operators, and literals verbatim', () => {
    expect(expr('{fldabTo0bWtgfSrxf}+1')).toBe('{fldabTo0bWtgfSrxf}+1');
    expect(expr('{fldA} & " - " & {fldB}')).toBe('{fldA} & " - " & {fldB}');
    expect(expr('({fldA} + {fldB}) / 2 >= 10')).toBe('({fldA} + {fldB}) / 2 >= 10');
  });

  it('maps identical and renamed function names', () => {
    expect(expr('CONCATENATE({fldA},"x")')).toBe('CONCATENATE({fldA},"x")');
    expect(expr('ARRAYJOIN({fldA},", ")')).toBe('ARRAY_JOIN({fldA},", ")');
    expect(expr('DATEADD({fldA},1,"days")')).toBe('DATE_ADD({fldA},1,"days")');
    expect(expr('REGEX_REPLACE({fldA},"a","b")')).toBe('REGEXP_REPLACE({fldA},"a","b")');
    expect(expr('ISERROR({fldA})')).toBe('IS_ERROR({fldA})');
  });

  it('resolves function names case-insensitively to the Teable canonical name', () => {
    expect(expr('if({fldA}>5,1,2)')).toBe('IF({fldA}>5,1,2)');
  });

  it('converts TRUE()/FALSE() calls into boolean literals', () => {
    expect(expr('IF({fldA},TRUE(),FALSE())')).toBe('IF({fldA},TRUE,FALSE)');
  });

  it('gives an IF without an else value a blank one', () => {
    expect(expr('IF({fldA}, "yes")')).toBe('IF({fldA}, "yes", BLANK())');
    expect(expr('IF({fldA},IF({fldB},1),2)')).toBe('IF({fldA},IF({fldB},1, BLANK()),2)');
    expect(expr('IF({fldA},IF({fldB},1))')).toBe('IF({fldA},IF({fldB},1, BLANK()), BLANK())');
    expect(expr('IF(AND({fldA},{fldB}),CONCATENATE("a, b",({fldA} & "c")))')).toBe(
      'IF(AND({fldA},{fldB}),CONCATENATE("a, b",({fldA} & "c")), BLANK())'
    );
  });

  it('leaves an IF with an else value and other two-argument functions unchanged', () => {
    expect(expr('IF({fldA},"yes","no")')).toBe('IF({fldA},"yes","no")');
    expect(expr('ROUND({fldA},IF({fldB},1,2))')).toBe('ROUND({fldA},IF({fldB},1,2))');
  });

  it('produces an expression Teable accepts for an IF without an else value', () => {
    const translated = expr('IF(1 > 0, "https://example.com/" & ENCODE_URL_COMPONENT("(a b)"))');
    expect(FormulaFieldCore.getParsedValueType(translated, {})).toMatchObject({
      cellValueType: CellValueType.String,
    });
  });

  it('does not translate text that merely looks like a function inside a string', () => {
    expect(expr('"ARRAYJOIN(x)"')).toBe('"ARRAYJOIN(x)"');
  });

  it('rejects unsupported functions so the importer can fall back to a snapshot', () => {
    expect(translateAirtableFormula('REGEX_MATCH({fldA},"x")').ok).toBe(false);
    expect(translateAirtableFormula('ARRAYSLICE({fldA},1,2)').ok).toBe(false);
  });

  it('rejects the unsupported "^" power operator', () => {
    const result = translateAirtableFormula('{fldA}^2');
    expect(result.ok).toBe(false);
  });

  it('rejects an unrecognized bare identifier', () => {
    expect(translateAirtableFormula('FOO').ok).toBe(false);
  });
});

describe('field references of a formula', () => {
  const formula = `IF({fldA}, "{fldB}", '\\'{fldB}' & {fldC})`;

  it('lists the referenced fields and not the ids written inside a string', () => {
    expect(listReferencedFieldIds(formula)).toEqual(['fldA', 'fldC']);
  });

  it('replaces the referenced ids it has a new id for and keeps strings as they are', () => {
    const newIds: Record<string, string> = { fldA: 'fldNewA', fldB: 'fldNewB' };
    expect(replaceReferencedFieldIds(formula, (id) => newIds[id])).toBe(
      `IF({fldNewA}, "{fldB}", '\\'{fldB}' & {fldC})`
    );
  });
});
