import { describe, expect, it } from 'vitest';

import { ClearFieldValueSpec } from '../../records/specs/values/ClearFieldValueSpec';
import { SetAttachmentValueSpec } from '../../records/specs/values/SetAttachmentValueSpec';
import { SetButtonValueSpec } from '../../records/specs/values/SetButtonValueSpec';
import { SetCheckboxValueSpec } from '../../records/specs/values/SetCheckboxValueSpec';
import { SetDateValueSpec } from '../../records/specs/values/SetDateValueSpec';
import { SetLinkValueByTitleSpec } from '../../records/specs/values/SetLinkValueByTitleSpec';
import { SetLinkValueSpec } from '../../records/specs/values/SetLinkValueSpec';
import type { SetLongTextValueSpec } from '../../records/specs/values/SetLongTextValueSpec';
import type { SetMultipleSelectValueSpec } from '../../records/specs/values/SetMultipleSelectValueSpec';
import { SetNumberValueSpec } from '../../records/specs/values/SetNumberValueSpec';
import type { SetRatingValueSpec } from '../../records/specs/values/SetRatingValueSpec';
import { SetSingleLineTextValueSpec } from '../../records/specs/values/SetSingleLineTextValueSpec';
import type { SetSingleSelectValueSpec } from '../../records/specs/values/SetSingleSelectValueSpec';
import { SetUserValueByIdentifierSpec } from '../../records/specs/values/SetUserValueByIdentifierSpec';
import { SetUserValueSpec } from '../../records/specs/values/SetUserValueSpec';
import { FieldId } from '../FieldId';
import { FieldName } from '../FieldName';
import { AttachmentField } from '../types/AttachmentField';
import { AutoNumberField } from '../types/AutoNumberField';
import { ButtonField } from '../types/ButtonField';
import { CheckboxField } from '../types/CheckboxField';
import { CreatedByField } from '../types/CreatedByField';
import { CreatedTimeField } from '../types/CreatedTimeField';
import { DateField } from '../types/DateField';
import { FormulaExpression } from '../types/FormulaExpression';
import { FormulaField } from '../types/FormulaField';
import { LastModifiedTimeField } from '../types/LastModifiedTimeField';
import { LinkField } from '../types/LinkField';
import { LinkFieldConfig } from '../types/LinkFieldConfig';
import { LongTextField } from '../types/LongTextField';
import { MultipleSelectField } from '../types/MultipleSelectField';
import { NumberField } from '../types/NumberField';
import { NumberFormatting } from '../types/NumberFormatting';
import { RatingField } from '../types/RatingField';
import { SelectOption } from '../types/SelectOption';
import { SingleLineTextField } from '../types/SingleLineTextField';
import { SingleSelectField } from '../types/SingleSelectField';
import { UserField } from '../types/UserField';
import { UserMultiplicity } from '../types/UserMultiplicity';
import { FieldToSpecVisitor } from './FieldToSpecVisitor';

const createFieldId = (seed: string) =>
  FieldId.create(`fld${seed.padEnd(16, '0').slice(0, 16)}`)._unsafeUnwrap();
const createFieldName = (name: string) => FieldName.create(name)._unsafeUnwrap();

describe('FieldToSpecVisitor', () => {
  describe('visitSingleSelectField', () => {
    const options = [
      SelectOption.create({ id: 'opt1', name: 'Option One', color: 'red' })._unsafeUnwrap(),
      SelectOption.create({ id: 'opt2', name: 'Option Two', color: 'blue' })._unsafeUnwrap(),
    ];

    const field = SingleSelectField.create({
      id: createFieldId('a'),
      name: createFieldName('Status'),
      options,
    })._unsafeUnwrap();

    it('rejects an option id that is not the choice name', () => {
      const visitor = FieldToSpecVisitor.create('opt1', false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('accepts option name in non-typecast mode (v1 compatibility)', () => {
      const visitor = FieldToSpecVisitor.create('Option One', false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('rejects invalid option in non-typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('Invalid', false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('accepts option ID in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('opt1', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('accepts option name in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('Option One', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('returns null for invalid option in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('Invalid', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      // In typecast mode, invalid options are silently ignored
    });

    it('accepts null value', () => {
      const visitor = FieldToSpecVisitor.create(null, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('extracts title from object input in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create({ title: 'Option One' }, true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetSingleSelectValueSpec).value.toValue()).toBe(
        'Option One'
      );
    });

    it('extracts name from object input in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create({ name: 'Option Two' }, true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetSingleSelectValueSpec).value.toValue()).toBe(
        'Option Two'
      );
    });

    it('falls back to json string for plain object input', () => {
      const jsonField = SingleSelectField.create({
        id: createFieldId('az'),
        name: createFieldName('Json Status'),
        options: [
          SelectOption.create({
            id: 'opt-json',
            name: '{"foo":"bar"}',
            color: 'green',
          })._unsafeUnwrap(),
        ],
      })._unsafeUnwrap();

      const visitor = FieldToSpecVisitor.create({ foo: 'bar' }, true);
      const result = jsonField.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetSingleSelectValueSpec).value.toValue()).toBe(
        '{"foo":"bar"}'
      );
    });
  });

  describe('visitMultipleSelectField', () => {
    const options = [
      SelectOption.create({ id: 'opt1', name: 'Option One', color: 'red' })._unsafeUnwrap(),
      SelectOption.create({ id: 'opt2', name: 'Option Two', color: 'blue' })._unsafeUnwrap(),
      SelectOption.create({ id: 'opt3', name: 'Option Three', color: 'green' })._unsafeUnwrap(),
    ];

    const field = MultipleSelectField.create({
      id: createFieldId('b'),
      name: createFieldName('Tags'),
      options,
    })._unsafeUnwrap();

    it('rejects option ids that are not choice names', () => {
      const visitor = FieldToSpecVisitor.create(['opt1', 'opt2'], false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('accepts option names in non-typecast mode (v1 compatibility)', () => {
      const visitor = FieldToSpecVisitor.create(['Option One', 'Option Two'], false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('rejects a mix of an option id and a choice name', () => {
      const visitor = FieldToSpecVisitor.create(['opt1', 'Option Two'], false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('rejects array with invalid option in non-typecast mode', () => {
      const visitor = FieldToSpecVisitor.create(['Option One', 'Invalid'], false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('accepts option IDs in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create(['opt1', 'opt2'], true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('accepts option names in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create(['Option One', 'Option Two'], true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('ignores invalid options in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create(['Option One', 'Invalid'], true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      // In typecast mode, invalid options are silently ignored
    });

    it('accepts null value', () => {
      const visitor = FieldToSpecVisitor.create(null, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('normalizes empty array to null', () => {
      const visitor = FieldToSpecVisitor.create([], false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetMultipleSelectValueSpec).value.toValue()).toBeNull();
    });
  });

  describe('visitUserField', () => {
    const field = UserField.create({
      id: createFieldId('c'),
      name: createFieldName('Assignee'),
      isMultiple: UserMultiplicity.single(),
    })._unsafeUnwrap();

    const multipleField = UserField.create({
      id: createFieldId('d'),
      name: createFieldName('Team'),
      isMultiple: UserMultiplicity.multiple(),
    })._unsafeUnwrap();

    it('accepts null value', () => {
      const visitor = FieldToSpecVisitor.create(null, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetUserValueSpec);
    });

    it('marks caller-controlled user objects as collaborator scoped', () => {
      const visitor = FieldToSpecVisitor.create({ id: 'usr123', title: 'John' }, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetUserValueSpec);
      expect((result._unsafeUnwrap() as SetUserValueSpec).requireCollaborator).toBe(true);
    });

    it('normalizes single user field array input to one object', () => {
      const visitor = FieldToSpecVisitor.create([{ id: 'usr123', title: 'John' }], true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      const value = (result._unsafeUnwrap() as SetUserValueSpec).value.toValue();
      expect(value).toEqual({ id: 'usr123', title: 'John' });
      expect((result._unsafeUnwrap() as SetUserValueSpec).requireCollaborator).toBe(true);
    });

    it('normalizes multiple user field object input to array', () => {
      const visitor = FieldToSpecVisitor.create({ id: 'usr123', title: 'John' }, true);
      const result = multipleField.accept(visitor);
      expect(result.isOk()).toBe(true);
      const value = (result._unsafeUnwrap() as SetUserValueSpec).value.toValue();
      expect(value).toEqual([{ id: 'usr123', title: 'John' }]);
      expect((result._unsafeUnwrap() as SetUserValueSpec).requireCollaborator).toBe(true);
    });

    it('treats empty string as null in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      // Empty string should result in SetUserValueSpec with null value, not SetUserValueByIdentifierSpec
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetUserValueSpec);
    });

    it('treats whitespace-only string as null in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('   ', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetUserValueSpec);
    });

    it('treats array of empty strings as null in typecast mode for multiple user field', () => {
      const visitor = FieldToSpecVisitor.create(['', '  '], true);
      const result = multipleField.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetUserValueSpec);
    });

    it('splits comma-separated typecast identifiers for multiple user fields', () => {
      const visitor = FieldToSpecVisitor.create('found@example.com, missing@example.com', true);
      const spec = multipleField.accept(visitor)._unsafeUnwrap();
      expect(spec).toBeInstanceOf(SetUserValueByIdentifierSpec);
      expect((spec as SetUserValueByIdentifierSpec).identifiers).toEqual([
        'found@example.com',
        'missing@example.com',
      ]);
    });

    it('keeps only the first identifier for single user fields', () => {
      const visitor = FieldToSpecVisitor.create('不存在的人, 李四', true);
      const spec = field.accept(visitor)._unsafeUnwrap();
      expect(spec).toBeInstanceOf(SetUserValueByIdentifierSpec);
      // v1 parity: a single-user field only considers the first token, so
      // resolving `不存在的人` (no collaborator match) clears the cell instead of
      // falling back to 李四.
      expect((spec as SetUserValueByIdentifierSpec).identifiers).toEqual(['不存在的人']);
    });

    it('keeps a leading empty token for single user fields', () => {
      const visitor = FieldToSpecVisitor.create(', 李四', true);
      const spec = field.accept(visitor)._unsafeUnwrap();
      expect(spec).toBeInstanceOf(SetUserValueByIdentifierSpec);
      // v1 parity: `cellValue[0]` is '' here, so the cell clears instead of
      // resolving 李四 from the second token.
      expect((spec as SetUserValueByIdentifierSpec).identifiers).toEqual(['']);
    });
  });

  describe('visitButtonField', () => {
    const field = ButtonField.create({
      id: createFieldId('e'),
      name: createFieldName('Action'),
    })._unsafeUnwrap();

    it.each([false, true])('persists button count (typecast=%s)', (typecast) => {
      const spec = field.accept(FieldToSpecVisitor.create({ count: 3 }, typecast))._unsafeUnwrap();
      expect(spec).toBeInstanceOf(SetButtonValueSpec);
      expect((spec as SetButtonValueSpec).value.toValue()).toEqual({ count: 3 });
    });

    it('rejects invalid input in non-typecast mode', () => {
      expect(field.accept(FieldToSpecVisitor.create('Click', false)).isErr()).toBe(true);
    });

    it('clears invalid input in typecast mode', () => {
      const spec = field.accept(FieldToSpecVisitor.create('Click', true))._unsafeUnwrap();
      expect(spec).toBeInstanceOf(ClearFieldValueSpec);
    });
  });

  describe('visitSingleLineTextField', () => {
    const field = SingleLineTextField.create({
      id: createFieldId('f'),
      name: createFieldName('Title'),
    })._unsafeUnwrap();

    it('converts any value to string', () => {
      const visitor = FieldToSpecVisitor.create(123, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetSingleLineTextValueSpec);
    });

    it('accepts null value', () => {
      const visitor = FieldToSpecVisitor.create(null, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetSingleLineTextValueSpec);
    });

    it('normalizes empty string to null', () => {
      const visitor = FieldToSpecVisitor.create('', false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetSingleLineTextValueSpec).value.toValue()).toBeNull();
    });

    it('converts boolean to string', () => {
      const visitor = FieldToSpecVisitor.create(true, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });
  });

  describe('visitLongTextField', () => {
    const field = LongTextField.create({
      id: createFieldId('fa'),
      name: createFieldName('Description'),
    })._unsafeUnwrap();

    it('converts object values to string', () => {
      const visitor = FieldToSpecVisitor.create({ foo: 'bar' }, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(
        (
          result._unsafeUnwrap() as
            | SetSingleLineTextValueSpec
            | { value: { toValue: () => unknown } }
        ).value.toValue()
      ).toBe('[object Object]');
    });

    it('accepts null value', () => {
      const visitor = FieldToSpecVisitor.create(null, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('trims only the ends of long text and keeps the internal newline', () => {
      const visitor = FieldToSpecVisitor.create('  第一行\n第二行  ', false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetLongTextValueSpec).value.toValue()).toBe(
        '第一行\n第二行'
      );
    });

    it('keeps internal newlines and tabs while trimming the ends', () => {
      const visitor = FieldToSpecVisitor.create('\t第一行\n\n第二行\t', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetLongTextValueSpec).value.toValue()).toBe(
        '第一行\n\n第二行'
      );
    });

    it('stores an empty long text string as null', () => {
      const visitor = FieldToSpecVisitor.create('', false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetLongTextValueSpec).value.toValue()).toBeNull();
    });

    it('stores whitespace-only long text as null', () => {
      const visitor = FieldToSpecVisitor.create('  \n\t  ', false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetLongTextValueSpec).value.toValue()).toBeNull();
    });
  });

  describe('visitNumberField', () => {
    const field = NumberField.create({
      id: createFieldId('g'),
      name: createFieldName('Count'),
    })._unsafeUnwrap();

    it('accepts number value', () => {
      const visitor = FieldToSpecVisitor.create(42, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetNumberValueSpec);
    });

    it('accepts null value', () => {
      const visitor = FieldToSpecVisitor.create(null, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('converts NaN to null', () => {
      const visitor = FieldToSpecVisitor.create(NaN, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('rejects string in non-typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('123', false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('converts string to number in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('123', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('converts currency-formatted string to number in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('$123.00', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetNumberValueSpec).value.toValue()).toBe(123);
    });

    it('distinguishes a configured currency prefix from an exponent', () => {
      const currency = NumberField.create({
        id: createFieldId('currency'),
        name: createFieldName('Amount'),
        formatting: NumberFormatting.create({
          type: 'currency',
          symbol: 'E',
          precision: 2,
        })._unsafeUnwrap(),
      })._unsafeUnwrap();
      const convert = (input: string) => {
        const spec = currency.accept(FieldToSpecVisitor.create(input, true))._unsafeUnwrap();
        return (spec as SetNumberValueSpec).value.toValue();
      };
      expect(convert('E42')).toBe(42);
      expect(convert('-E1,234.50')).toBe(-1234.5);
      expect(convert('E1.5E+06')).toBe(1500000);
      expect(convert('1.5E+06 E')).toBe(1500000);
    });

    it.each([
      ['  -.5e+2  ', -50],
      ['6.02E23', 6.02e23],
      ['1e3%', 10],
      ['$1,234.50', 1234.5],
      ['EUR 42', 42],
      ['1,234.50 EUR', 1234.5],
      ['EUR 1,234.50', 1234.5],
      ['-$1.5E+06', -1500000],
      ['2e-3 EUR', 0.002],
      ['abc', null],
      ['E42', null],
      ['10 eggs', 10],
      ['10 e-bikes', 10],
      ['10 e\u2011bikes', 10],
      ['10 e bikes', 10],
      ['3 e mails', 3],
      ['1 e+', 1],
      ['1.5 E+06', null],
      ['1E 3', null],
      ['1.5E+06 kg', null],
      ['3 e-mails', 3],
      ['123 e-books', 123],
      ['7 e-car', 7],
      ['116.4 E', 116.4],
      ['1ee3', null],
      ['1EE+3', null],
      ['1ee-2', null],
      ['12em', 12],
      ['100ea', 100],
      ['5 each', 5],
      ['12.5 euros', 12.5],
      ['12abc', 12],
      ['12e', null],
      ['1e309', null],
      ['1,000e2', 100000],
      ['1,00e2', null],
      ['1e+', null],
      ['1e', null],
      ['1e++2', null],
      ['1e2.5', null],
      ['1e2e3', null],
      ['1e999', null],
    ] as const)('typecasts %s to %s', (input, expected) => {
      const spec = field.accept(FieldToSpecVisitor.create(input, true))._unsafeUnwrap();
      expect((spec as SetNumberValueSpec).value.toValue()).toBe(expected);
    });
  });

  describe('visitRatingField', () => {
    const field = RatingField.create({
      id: createFieldId('gb'),
      name: createFieldName('Score'),
    })._unsafeUnwrap();

    const ratingValue = (input: unknown, typecast: boolean) => {
      const result = field.accept(FieldToSpecVisitor.create(input, typecast));
      expect(result.isOk()).toBe(true);
      return (result._unsafeUnwrap() as SetRatingValueSpec).value.toValue();
    };

    it('rejects out-of-range values in non-typecast mode', () => {
      const visitor = FieldToSpecVisitor.create(9, false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('rejects non-integer values in non-typecast mode', () => {
      const visitor = FieldToSpecVisitor.create(2.7, false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('accepts integer values in non-typecast mode', () => {
      expect(ratingValue(3, false)).toBe(3);
    });

    it('clamps out-of-range values in typecast mode', () => {
      expect(ratingValue(9, true)).toBe(5);
      expect(ratingValue(5.5, true)).toBe(5);
    });

    it('rounds in-range fractional numbers in typecast mode', () => {
      // Regression: previously only out-of-range values were rounded/clamped,
      // so 2.7 was stored as-is and broke equality filters / strict rewrite.
      expect(ratingValue(2.7, true)).toBe(3);
      expect(ratingValue(4.6, true)).toBe(5);
      expect(ratingValue(2.4, true)).toBe(2);
    });

    it('maps below-one values to null in typecast mode', () => {
      // Teable ratings are null-empty; 0/negatives must not become 1 star.
      expect(ratingValue(0, true)).toBeNull();
      expect(ratingValue(0.4, true)).toBeNull();
      expect(ratingValue(-3, true)).toBeNull();
    });

    it('parses and rounds string values consistently in typecast mode', () => {
      expect(ratingValue('3', true)).toBe(3);
      expect(ratingValue('2.7', true)).toBe(3);
      expect(ratingValue('3.6', true)).toBe(4);
      expect(ratingValue('abc', true)).toBeNull();
      expect(ratingValue('', true)).toBeNull();
    });

    it('accepts null value', () => {
      expect(ratingValue(null, true)).toBeNull();
      expect(ratingValue(null, false)).toBeNull();
    });
  });

  describe('visitCheckboxField', () => {
    const field = CheckboxField.create({
      id: createFieldId('h'),
      name: createFieldName('Done'),
    })._unsafeUnwrap();

    it('accepts boolean value', () => {
      const visitor = FieldToSpecVisitor.create(true, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetCheckboxValueSpec);
    });

    it('accepts null value', () => {
      const visitor = FieldToSpecVisitor.create(null, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('rejects string in non-typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('true', false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('converts string "true" to boolean in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('true', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('converts string "false" to boolean in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('false', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('converts string "1" to true in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('1', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });
  });

  describe('visitDateField', () => {
    const field = DateField.create({
      id: createFieldId('i'),
      name: createFieldName('Due'),
    })._unsafeUnwrap();

    it('accepts null value', () => {
      const visitor = FieldToSpecVisitor.create(null, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetDateValueSpec);
    });

    it('accepts valid ISO date string', () => {
      const visitor = FieldToSpecVisitor.create('2024-01-15T10:30:00.000Z', false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
    });

    it('uses the first lookup array item in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create(['2024-01-15T10:30:00.000Z'], true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetDateValueSpec).value.toValue()).toBe(
        '2024-01-15T10:30:00.000Z'
      );
    });

    it('keeps the first valid lookup array item in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create(
        ['2024-01-15T10:30:00.000Z', '2024-01-20T10:30:00.000Z'],
        true
      );
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetDateValueSpec).value.toValue()).toBe(
        '2024-01-15T10:30:00.000Z'
      );
    });

    it('returns null for invalid date in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('not-a-date', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetDateValueSpec).value.toValue()).toBeNull();
    });

    it('returns null for calendar-invalid date in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('2026-02-30', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetDateValueSpec).value.toValue()).toBeNull();
    });

    it.each(['20026-04-20', '21020-11-11', '46332', '+020026-04-20T00:00:00.000Z'])(
      'clears unsupported date %s when typecasting and rejects it in strict mode',
      (value) => {
        const typecast = field.accept(FieldToSpecVisitor.create(value, true))._unsafeUnwrap();
        expect((typecast as SetDateValueSpec).value.toValue()).toBeNull();
        const strict = field.accept(FieldToSpecVisitor.create(value, false))._unsafeUnwrapErr();
        expect(strict.code).toBe('validation.field.invalid_date');
      }
    );

    it('rejects invalid date in non-typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('not-a-date', false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('rejects calendar-invalid date in non-typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('2026-02-30', false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('rejects lookup arrays in non-typecast mode', () => {
      const visitor = FieldToSpecVisitor.create(['2024-01-15T10:30:00.000Z'], false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });
  });

  describe('computed fields are readonly', () => {
    it('rejects formula field', () => {
      const expr = FormulaExpression.create('1 + 1')._unsafeUnwrap();
      const field = FormulaField.create({
        id: createFieldId('j'),
        name: createFieldName('Calc'),
        expression: expr,
      })._unsafeUnwrap();

      const visitor = FieldToSpecVisitor.create(42, false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('computed field');
    });
  });

  describe('visitLinkField', () => {
    it('accepts null value', () => {
      const configResult = LinkFieldConfig.create({
        relationship: 'manyOne',
        foreignTableId: 'tbl' + 'x'.repeat(16),
        lookupFieldId: 'fld' + 'y'.repeat(16),
        isOneWay: true,
      });
      const field = LinkField.create({
        id: createFieldId('k'),
        name: createFieldName('Related'),
        config: configResult._unsafeUnwrap(),
      })._unsafeUnwrap();

      const visitor = FieldToSpecVisitor.create(null, false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetLinkValueSpec);
    });

    it('accepts array of objects with id', () => {
      const configResult = LinkFieldConfig.create({
        relationship: 'manyOne',
        foreignTableId: 'tbl' + 'x'.repeat(16),
        lookupFieldId: 'fld' + 'y'.repeat(16),
        isOneWay: true,
      });
      const field = LinkField.create({
        id: createFieldId('l'),
        name: createFieldName('Related'),
        config: configResult._unsafeUnwrap(),
      })._unsafeUnwrap();

      const visitor = FieldToSpecVisitor.create([{ id: 'rec' + 'a'.repeat(16) }], false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      const spec = result._unsafeUnwrap();
      expect(spec).toBeInstanceOf(SetLinkValueSpec);
      expect((spec as SetLinkValueSpec).value.toValue()).toEqual({
        id: 'rec' + 'a'.repeat(16),
      });
    });

    it('validates every reference before creating a multi-link mutation', () => {
      const config = LinkFieldConfig.create({
        relationship: 'manyMany',
        foreignTableId: 'tbl' + 'x'.repeat(16),
        lookupFieldId: 'fld' + 'y'.repeat(16),
        isOneWay: true,
      })._unsafeUnwrap();
      const field = LinkField.create({
        id: createFieldId('l'),
        name: createFieldName('Related'),
        config,
      })._unsafeUnwrap();
      const first = { id: 'rec' + 'a'.repeat(16), title: 'First' };
      const second = { id: 'rec' + 'b'.repeat(16) };
      for (const typecast of [true, false]) {
        const valid = field.accept(FieldToSpecVisitor.create([second, first], typecast));
        expect((valid._unsafeUnwrap() as SetLinkValueSpec).value.toValue()).toEqual([
          second,
          first,
        ]);
        for (const values of [
          [first, 'Second'],
          ['First', second],
          [first, { id: '' }],
        ]) {
          const result = field.accept(FieldToSpecVisitor.create(values, typecast));
          expect(result._unsafeUnwrapErr().code).toBe('validation.field.invalid_link_format');
        }
      }
    });

    it('rejects non-object array in non-typecast mode', () => {
      const configResult = LinkFieldConfig.create({
        relationship: 'manyOne',
        foreignTableId: 'tbl' + 'x'.repeat(16),
        lookupFieldId: 'fld' + 'y'.repeat(16),
        isOneWay: true,
      });
      const field = LinkField.create({
        id: createFieldId('m'),
        name: createFieldName('Related'),
        config: configResult._unsafeUnwrap(),
      })._unsafeUnwrap();

      const visitor = FieldToSpecVisitor.create(['Title1', 'Title2'], false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });

    it('converts record id strings to link items', () => {
      const configResult = LinkFieldConfig.create({
        relationship: 'manyOne',
        foreignTableId: 'tbl' + 'x'.repeat(16),
        lookupFieldId: 'fld' + 'y'.repeat(16),
        isOneWay: true,
      });
      const field = LinkField.create({
        id: createFieldId('n'),
        name: createFieldName('Related'),
        config: configResult._unsafeUnwrap(),
      })._unsafeUnwrap();

      const visitor = FieldToSpecVisitor.create('rec' + 'b'.repeat(16), false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      const spec = result._unsafeUnwrap();
      expect(spec).toBeInstanceOf(SetLinkValueSpec);
      expect((spec as SetLinkValueSpec).value.toValue()).toEqual({
        id: 'rec' + 'b'.repeat(16),
      });
    });

    it('creates title-based link specs in typecast mode', () => {
      const configResult = LinkFieldConfig.create({
        relationship: 'manyOne',
        foreignTableId: 'tbl' + 'x'.repeat(16),
        lookupFieldId: 'fld' + 'y'.repeat(16),
        isOneWay: true,
      });
      const field = LinkField.create({
        id: createFieldId('o'),
        name: createFieldName('Related'),
        config: configResult._unsafeUnwrap(),
      })._unsafeUnwrap();

      const visitor = FieldToSpecVisitor.create(['Title1', 'Title2'], true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      const spec = result._unsafeUnwrap();
      expect(spec).toBeInstanceOf(SetLinkValueByTitleSpec);
      expect((spec as SetLinkValueByTitleSpec).isMultiple).toBe(false);
    });
  });

  describe('visitAttachmentField', () => {
    const field = AttachmentField.create({
      id: createFieldId('p'),
      name: createFieldName('Files'),
    })._unsafeUnwrap();

    it('accepts attachment objects with id and name', () => {
      const visitor = FieldToSpecVisitor.create([{ id: 'act123', name: 'demo.png' }], false);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeInstanceOf(SetAttachmentValueSpec);
    });

    it('parses attachment ids from comma-separated strings in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create('act1, act2, bad', true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetAttachmentValueSpec).value.toValue()).toEqual([
        { id: 'act1' },
        { id: 'act2' },
      ]);
    });

    it('accepts token-only attachment objects in typecast mode', () => {
      const visitor = FieldToSpecVisitor.create([{ token: 'tok-1' }], true);
      const result = field.accept(visitor);
      expect(result.isOk()).toBe(true);
      expect((result._unsafeUnwrap() as SetAttachmentValueSpec).value.toValue()).toEqual([
        { token: 'tok-1' },
      ]);
    });

    it('rejects invalid attachment objects in non-typecast mode', () => {
      const visitor = FieldToSpecVisitor.create([{ id: 'act123' }], false);
      const result = field.accept(visitor);
      expect(result.isErr()).toBe(true);
    });
  });

  describe('system fields are readonly', () => {
    it('rejects created time field', () => {
      const field = CreatedTimeField.create({
        id: createFieldId('q'),
        name: createFieldName('Created Time'),
      })._unsafeUnwrap();

      const result = field.accept(FieldToSpecVisitor.create('2024-01-01T00:00:00.000Z', false));
      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('system field');
    });

    it('rejects last modified time field', () => {
      const field = LastModifiedTimeField.create({
        id: createFieldId('r'),
        name: createFieldName('Updated Time'),
      })._unsafeUnwrap();

      const result = field.accept(FieldToSpecVisitor.create('2024-01-01T00:00:00.000Z', false));
      expect(result.isErr()).toBe(true);
    });

    it('rejects created by field and auto number field', () => {
      const createdByField = CreatedByField.create({
        id: createFieldId('s'),
        name: createFieldName('Created By'),
      })._unsafeUnwrap();
      const autoNumberField = AutoNumberField.create({
        id: createFieldId('t'),
        name: createFieldName('No.'),
      })._unsafeUnwrap();

      expect(createdByField.accept(FieldToSpecVisitor.create({ id: 'usr1' }, false)).isErr()).toBe(
        true
      );
      expect(autoNumberField.accept(FieldToSpecVisitor.create(1, false)).isErr()).toBe(true);
    });
  });

  // v1 stores "empty" inputs as null: "" (text), false (checkbox) and []
  // (multi-value fields). The typecast path must match too (T6520).
  describe('empty value normalization (v1 parity)', () => {
    it('normalizes boolean false to null for checkbox', () => {
      const field = CheckboxField.create({
        id: createFieldId('h'),
        name: createFieldName('Done'),
      })._unsafeUnwrap();
      const spec = field
        .accept(FieldToSpecVisitor.create(false, false))
        ._unsafeUnwrap() as SetCheckboxValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('normalizes string "false" to null for checkbox in typecast mode', () => {
      const field = CheckboxField.create({
        id: createFieldId('h'),
        name: createFieldName('Done'),
      })._unsafeUnwrap();
      const spec = field
        .accept(FieldToSpecVisitor.create('false', true))
        ._unsafeUnwrap() as SetCheckboxValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('checks string "0" and keeps numeric 0 and empty string empty (T7843)', () => {
      const field = CheckboxField.create({
        id: createFieldId('h'),
        name: createFieldName('Done'),
      })._unsafeUnwrap();
      const checked = (value: unknown) => {
        const spec = field
          .accept(FieldToSpecVisitor.create(value, true))
          ._unsafeUnwrap() as SetCheckboxValueSpec;
        expect(spec.value.isNull()).toBe(false);
        expect(spec.value.toValue()).toBe(true);
      };
      const empty = (value: unknown) => {
        const spec = field
          .accept(FieldToSpecVisitor.create(value, true))
          ._unsafeUnwrap() as SetCheckboxValueSpec;
        expect(spec.value.isNull()).toBe(true);
      };

      checked('true');
      checked('TRUE');
      empty('false');
      checked('0');
      checked('no');
      empty(0);
      empty('');
    });

    it('normalizes "" to null for singleLineText in typecast mode', () => {
      const field = SingleLineTextField.create({
        id: createFieldId('f'),
        name: createFieldName('Title'),
      })._unsafeUnwrap();
      const spec = field
        .accept(FieldToSpecVisitor.create('', true))
        ._unsafeUnwrap() as SetSingleLineTextValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('normalizes [] to null for link', () => {
      const config = LinkFieldConfig.create({
        relationship: 'manyMany',
        foreignTableId: 'tbl' + 'x'.repeat(16),
        lookupFieldId: 'fld' + 'y'.repeat(16),
        isOneWay: true,
      })._unsafeUnwrap();
      const field = LinkField.create({
        id: createFieldId('l'),
        name: createFieldName('Related'),
        config,
      })._unsafeUnwrap();
      const spec = field
        .accept(FieldToSpecVisitor.create([], false))
        ._unsafeUnwrap() as SetLinkValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('normalizes [] to null for multi-value user', () => {
      const field = UserField.create({
        id: createFieldId('u'),
        name: createFieldName('Team'),
        isMultiple: UserMultiplicity.multiple(),
      })._unsafeUnwrap();
      const spec = field
        .accept(FieldToSpecVisitor.create([], false))
        ._unsafeUnwrap() as SetUserValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('normalizes [] to null for attachment', () => {
      const field = AttachmentField.create({
        id: createFieldId('g'),
        name: createFieldName('Files'),
      })._unsafeUnwrap();
      const spec = field
        .accept(FieldToSpecVisitor.create([], false))
        ._unsafeUnwrap() as SetAttachmentValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });
  });
});
