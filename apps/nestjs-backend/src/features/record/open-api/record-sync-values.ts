import { BadRequestException } from '@nestjs/common';
import {
  CellValue,
  FieldCellValueSchemaVisitor,
  SetUserValueSpec,
  type Field,
  type UserItem,
  type TableRecordReadModel,
} from '@teable/v2-core';
import type { IRecordSyncPlan } from './record-sync-plan';

type IRow = { fields: Record<string, unknown> };
type IReference = { id: string };
type IAttachment = { token: string; name: string };

// Display metadata (link titles, user avatars, signed URLs, etc.) is not identity.
// Keep order and multiplicity, and include the editable filename for attachments.
const referenceKey = (type: string, value: unknown): object => {
  if (type === 'attachment') {
    return (value as IAttachment[]).map(({ token, name }) => ({ token, name }));
  }
  const byId = ({ id }: IReference) => ({ id });
  return Array.isArray(value) ? value.map(byId) : byId(value as IReference);
};

// Compare the values strict v2 writes would persist, not their request spelling.
// Both row sets are request-local. Never fill omitted fields or apply create defaults.
export function normalizeSyncValues(
  projection: readonly Field[],
  existing: readonly TableRecordReadModel[],
  incoming: IRow[],
  actorId: string
) {
  const visitor = FieldCellValueSchemaVisitor.create();
  const originals = new WeakMap<object, unknown>();
  const users: SetUserValueSpec[] = [];
  const columns = new Map(
    projection.map((field) => {
      const schema = field.accept(visitor);
      if (schema.isErr()) throw new BadRequestException(schema.error.message);
      return [
        field.id().toString(),
        { field, type: field.type().toString(), schema: schema.value },
      ] as const;
    })
  );
  // Legacy conversions can leave noncanonical text in storage. Normalize it
  // for key lookup only. A patch still compares against the persisted value.
  const storedKey = (id: string, value: unknown) => {
    const column = columns.get(id);
    if (column?.type !== 'singleLineText' || value == null) return value;
    const parsed = column.schema.safeParse(value);
    if (!parsed.success) throw new BadRequestException(`Invalid sync key: ${id}`);
    return parsed.data;
  };

  const normalizeValue = (id: string, raw: unknown, submitted: boolean) => {
    const column = columns.get(id);
    if (!column) throw new BadRequestException(`Invalid sync field: ${id}`);
    const { type, schema, field } = column;
    // Relative timestamps would resolve to different keys on preview and commit.
    if (type === 'date' && typeof raw === 'string' && raw.trim() === 'now') {
      throw new BadRequestException(`Sync requires an absolute date for field: ${id}`);
    }
    let value = raw;
    if (value != null && (submitted || type === 'date')) {
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new BadRequestException(`Invalid sync value for field: ${id}`);
      value = parsed.data;
    }
    if (Array.isArray(value) && !value.length) value = null;
    if (submitted && value == null && field.notNull().toBoolean()) {
      throw new BadRequestException(`Required sync field cannot be null: ${id}`);
    }
    return { value, type, field };
  };

  const normalize = ({ fields }: IRow, submitted: boolean) => {
    for (const id of Object.keys(fields)) {
      const { value, type, field } = normalizeValue(id, fields[id], submitted);
      if (value == null || !['link', 'user', 'attachment'].includes(type)) {
        fields[id] = value;
        continue;
      }
      const key = submitted && type === 'user' ? userKey(field, value) : referenceKey(type, value);
      if (submitted) originals.set(key, fields[id]);
      fields[id] = key;
    }
  };
  const userKey = (field: Field, value: unknown) => {
    const items = (Array.isArray(value) ? value : [value]) as UserItem[];
    users.push(new SetUserValueSpec(field.id(), CellValue.fromValidated(items), true));
    const resolveId = (item: UserItem) => ({ id: item.id === 'me' ? actorId : item.id });
    return Array.isArray(value) ? items.map(resolveId) : resolveId(items[0]);
  };
  for (const row of existing) normalize(row, false);
  for (const row of incoming) normalize(row, true);

  // The plan keeps cell references, including in sparse patches. Restore full
  // write inputs so the command still validates user identity and attachment IDs.
  const restore = ({ fields }: IRow) => {
    for (const id of Object.keys(fields)) {
      const value = fields[id];
      if (typeof value === 'object' && value !== null && originals.has(value)) {
        fields[id] = originals.get(value);
      }
    }
  };
  return {
    users,
    storedKey,
    restore({ creates, updates }: IRecordSyncPlan) {
      creates.forEach(restore);
      updates.forEach(restore);
    },
  };
}
