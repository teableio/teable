import { z } from 'zod';

export enum NumberFormattingType {
  Decimal = 'decimal',
  Percent = 'percent',
  Currency = 'currency',
}

const baseFormatting = z.object({
  precision: z.number().max(5).min(0),
});

export const decimalFormattingSchema = baseFormatting
  .extend({
    type: z.literal(NumberFormattingType.Decimal),
  })
  .strict();

export const percentFormattingSchema = baseFormatting
  .extend({
    type: z.literal(NumberFormattingType.Percent),
  })
  .strict();

export const currencyFormattingSchema = baseFormatting
  .extend({
    type: z.literal(NumberFormattingType.Currency),
    // Bound the symbol length as defense-in-depth; real currency symbols are a
    // few characters at most. The SQL-side escaping is the primary protection.
    symbol: z.string().max(10),
  })
  .strict();

export const numberFormattingSchema = z
  .discriminatedUnion('type', [
    decimalFormattingSchema,
    percentFormattingSchema,
    currencyFormattingSchema,
  ])
  .describe(
    'Only be used in number field (number field or formula / rollup field with cellValueType equals Number'
  );

export type IDecimalFormatting = z.infer<typeof decimalFormattingSchema>;

export type IPercentFormatting = z.infer<typeof percentFormattingSchema>;

export type ICurrencyFormatting = z.infer<typeof currencyFormattingSchema>;

export type INumberFormatting = z.infer<typeof numberFormattingSchema>;

export const defaultNumberFormatting: INumberFormatting = {
  type: NumberFormattingType.Decimal,
  precision: 2,
};

// Past MAX_SAFE_INTEGER toFixed prints the double's full binary expansion, digits the API never returns.
const toFixedDigits = (value: number, precision: number): string => {
  if (!Number.isFinite(value) || Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
    return value.toFixed(precision);
  }
  const digits = String(value);
  const zeros = digits.includes('e') ? '' : '0'.repeat(precision);
  return zeros ? `${digits}.${zeros}` : digits;
};

export const formatNumberToString = (value: number | undefined, formatting?: INumberFormatting) => {
  if (value == null) {
    return '';
  }

  const cellValue = Number(value);
  const resolvedFormatting = formatting ?? defaultNumberFormatting;
  const { type, precision } = resolvedFormatting;

  if (type === NumberFormattingType.Currency) {
    const symbol = resolvedFormatting.symbol ?? '$';
    const sign = cellValue < 0 ? '-' : '';
    const options =
      precision != null
        ? {
            minimumFractionDigits: precision,
            maximumFractionDigits: precision,
          }
        : undefined;

    const formattedValue = Math.abs(cellValue).toLocaleString('en-US', options);
    return sign + symbol + formattedValue;
  }

  if (type === NumberFormattingType.Percent) {
    const formattedNumber = toFixedDigits(cellValue * 100, precision);
    return `${formattedNumber}%`;
  }

  if (precision != null) {
    return toFixedDigits(cellValue, precision);
  }

  return String(cellValue);
};

// Exclude currency labels before interpreting E as an exponent.
const numericToken = (raw: string, formatting?: INumberFormatting) => {
  if (!/e/i.test(raw)) return raw;
  let token = raw.trim();
  const symbol = formatting?.type === NumberFormattingType.Currency && formatting.symbol;
  if (symbol && token.startsWith(symbol, /^[+-]/.test(token) ? 1 : 0)) {
    token = token.replace(symbol, '');
  } else if (symbol && token.endsWith(' ' + symbol)) {
    token = token.slice(0, -symbol.length).trimEnd();
  }
  token = token
    .replace(/^([+-]?)(?:\p{Sc}|[a-z]{3})\s*/iu, '$1')
    .replace(/(?:%|\p{Sc}|(?<![a-z-])[a-z]{3})$/iu, '')
    .trim();
  if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d*)?e[+-]?\d+$/i.test(token)) {
    token = token.replaceAll(',', '');
  }
  return token;
};

export const parseStringToNumber = (value: string | null, formatting?: INumberFormatting) => {
  if (value == null || value === '') return null;

  const raw = String(value);
  const isPercent = formatting?.type === NumberFormattingType.Percent || raw.includes('%');
  const token = numericToken(raw, formatting);
  // A separated E starts an exponent candidate only when followed by a signed or unsigned digit.
  const num = /[\d.]e+(?![a-z]|-[a-z])|[\d.]\s+e+\s*[+-]?\d|^[+-]?e[+-]?\d/i.test(token)
    ? Number(token)
    : Number.parseFloat(raw.replace(/[^\d.+-]/g, '').replace(/([+\-.])+/g, '$1'));

  if (!Number.isFinite(num)) {
    return null;
  }
  return isPercent ? num / 100 : num;
};
