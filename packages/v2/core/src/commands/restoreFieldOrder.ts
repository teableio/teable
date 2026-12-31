import { createUniqueNamer } from '../domain/shared/uniqueName';
import type { FieldId } from '../domain/table/fields/FieldId';
import { FieldCondition } from '../domain/table/fields/types/FieldCondition';
import { FormulaExpression } from '../domain/table/fields/types/FormulaExpression';
import type { Table } from '../domain/table/Table';
import type { ITableFieldInput } from '../schemas/field';
import { fieldSnapshotSchema } from './ApplyFieldSnapshotCommand';
import type { CreateFieldsCommand } from './CreateFieldsCommand';

type FieldDefinition = ITableFieldInput & { readonly id: string };

type FieldSources = {
  /** The field cannot be created without these. */
  readonly needed: ReadonlyArray<string>;
  /** It can be created before these, but then computes its first values without them. */
  readonly read: ReadonlyArray<string>;
};

/**
 * The fields a condition reads: those its filter tests or compares with, and the one it sorts by.
 * A text it compares with is a text, whatever it says. One that does not parse reads none: no
 * field can be created with it, in any order.
 */
const conditionSources = ({
  filter,
  sort,
}: {
  readonly filter?: unknown;
  readonly sort?: unknown;
}): ReadonlyArray<string> =>
  FieldCondition.create({ filter, sort })
    .map((condition): FieldId[] => {
      const sortedBy = condition.sort()?.fieldId();
      return [...condition.referencedFieldIds(), ...(sortedBy ? [sortedBy] : [])];
    })
    .unwrapOr([])
    .map(String);

/** What a definition only mentions, as a link does the fields it lists, is in neither. */
const sourcesOf = (field: ITableFieldInput): FieldSources => {
  switch (field.type) {
    case 'formula':
      return {
        needed: FormulaExpression.create(field.options.expression)
          .andThen((expression) => expression.getReferencedFieldIds())
          .unwrapOr([])
          .map(String),
        read: [],
      };
    case 'lookup':
    case 'rollup': {
      const source = field.type === 'lookup' ? field.options : field.config;
      return { needed: [source.linkFieldId, source.lookupFieldId], read: conditionSources(source) };
    }
    case 'conditionalLookup':
    case 'conditionalRollup': {
      const source = field.type === 'conditionalLookup' ? field.options : field.config;
      return { needed: [source.lookupFieldId], read: conditionSources(source.condition) };
    }
    case 'link':
      // The field it shows its records by.
      return { needed: field.options.lookupFieldId ? [field.options.lookupFieldId] : [], read: [] };
    default:
      return { needed: [], read: [] };
  }
};

/** A reader in the batch needs the implicit other end before creation side effects run. */
export const selfLinkRestores = (
  table: Table,
  fields: ReadonlyArray<ITableFieldInput>,
  rawFields: ReadonlyArray<unknown>
) => {
  if (fields.length < 2) return;
  const links = new Map<string, number>();
  for (const [index, field] of fields.entries()) {
    if (field.type !== 'link') continue;
    const { foreignTableId, isOneWay, symmetricFieldId } = field.options;
    if (foreignTableId === table.id().toString() && !isOneWay && symmetricFieldId) {
      links.set(symmetricFieldId, index);
    }
  }
  if (!links.size) return;
  const live = table.getFields();
  for (const field of live) links.delete(field.id().toString());
  for (const field of fields) if (field.id) links.delete(field.id);
  if (!links.size) return;

  const names = createUniqueNamer([
    ...live.map((field) => field.name().toString()),
    ...fields.flatMap((field) => field.name?.trim() || []),
  ]);
  const restores: NonNullable<CreateFieldsCommand['selfLinkRestores']> = {};
  for (const field of fields) {
    for (const id of sourcesOf(field).needed) {
      const index = links.get(id);
      if (index === undefined) continue;
      const raw = rawFields[index];
      const saved =
        raw && typeof raw === 'object' && 'symmetricField' in raw
          ? fieldSnapshotSchema.shape.symmetricField.safeParse(raw.symmetricField).data
          : undefined;
      restores[id] =
        saved?.id === id
          ? { ...saved, name: names(saved.name) }
          : { id, name: names(table.name().toString()), description: null, views: [] };
      links.delete(id);
    }
  }
  return Object.keys(restores).length ? restores : undefined;
};

/**
 * `items` in an order their fields can be created in one by one: each after the fields among
 * them it is computed from, otherwise as given. Where fields read each other, as a rollup sorted
 * by a formula over it does, each still comes after those it needs.
 */
export const sourcesFirst = <T>(
  items: ReadonlyArray<T>,
  definitionOf: (item: T) => FieldDefinition
): T[] => {
  const fields = items.map((item) => ({ item, definition: definitionOf(item) }));
  const given = new Set(fields.map(({ definition }) => definition.id));
  // The other half of a link comes back with it, unless it is among them itself.
  const comesWith = new Map<string, string>();
  for (const { definition } of fields) {
    const otherHalf = definition.type === 'link' ? definition.options.symmetricFieldId : undefined;
    if (otherHalf && !given.has(otherHalf)) comesWith.set(otherHalf, definition.id);
  }
  const broughtBy = (id: string) => comesWith.get(id) ?? id;
  const byId = new Map(
    fields.map(({ item, definition }) => {
      const { needed, read } = sourcesOf(definition);
      const sources = { needed: needed.map(broughtBy), read: read.map(broughtBy) };
      return [definition.id, { item, sources }] as const;
    })
  );
  const needsOneOf = (id: string, ids: ReadonlySet<string>, seen = new Set<string>()): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    return (byId.get(id)?.sources.needed ?? []).some(
      (source) => ids.has(source) || needsOneOf(source, ids, seen)
    );
  };

  const ordered: T[] = [];
  const placed = new Set<string>();
  const place = (id: string, readers: ReadonlySet<string>): void => {
    const field = byId.get(id);
    if (field === undefined || placed.has(id) || readers.has(id)) return;
    const waiting = new Set([...readers, id]);
    for (const source of field.sources.needed) place(source, waiting);
    for (const source of field.sources.read) {
      // One that needs a field still waiting comes after it.
      if (!needsOneOf(source, waiting)) place(source, waiting);
    }
    placed.add(id);
    ordered.push(field.item);
  };
  for (const id of byId.keys()) place(id, new Set());
  return ordered;
};
