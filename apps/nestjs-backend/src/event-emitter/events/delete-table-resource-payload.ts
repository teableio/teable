import type { IColumnMeta, IFieldVo } from '@teable/core';

export interface ICreateFieldsPayload {
  windowId: string;
  tableId: string;
  userId: string;
  fields: (IFieldVo & { columnMeta?: IColumnMeta; references?: string[] })[];
  records?: {
    id: string;
    fields: Record<string, unknown>;
  }[];
}

export type IDeleteFieldsPayload = ICreateFieldsPayload & { operationId: string };

export interface IDeleteViewPayload {
  operationId: string;
  windowId: string;
  tableId: string;
  viewId: string;
  userId: string;
}
