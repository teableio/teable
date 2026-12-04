import type { IFieldVo } from '@teable/core';
import { createFieldInstanceByVo } from '../field/model/factory';

/**
 * Serializes one cell the way the legacy (v1) base exporter wrote a field that a
 * self-contained export rewrites to single line text: the source field's own display
 * conversion (link titles joined, lookup values unwrapped, formatting applied), with a
 * raw Date kept as ISO.
 */
export const createLegacyExportCellSerializer = (field: IFieldVo) => {
  const fieldInstance = createFieldInstanceByVo(field);
  return (value: unknown) =>
    value instanceof Date ? value.toISOString() : fieldInstance.cellValue2String(value);
};
