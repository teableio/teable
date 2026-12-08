import { FieldType } from '@teable/core';
import type { IBaseErdEdge, IBaseErdTableNode } from '@teable/openapi';

/** Each side of a two-way link reads the other. */
const isTwoWayLink = (edge: IBaseErdEdge) =>
  edge.type === FieldType.Link && edge.isOneWay === false;

/**
 * What a base's diagram shows of the tables of other bases the caller may not read: the
 * fields that a table they can see reads, without those fields' own lookup settings.
 *
 * An edge runs from the field read to the field reading it, so it stays when its target is
 * visible; a two-way link stays when either end is. A link or lookup the other base set up to
 * read this one is that base's own schema and is left out, as is an edge between two
 * unreadable tables and an unreadable table nothing visible reads.
 */
export const limitUnreadableTables = (
  tableNodes: IBaseErdTableNode[],
  crossTableNodes: IBaseErdTableNode[],
  edges: IBaseErdEdge[],
  unreadable: ReadonlySet<string>
): { nodes: IBaseErdTableNode[]; edges: IBaseErdEdge[] } => {
  if (!unreadable.size) {
    return { nodes: [...tableNodes, ...crossTableNodes], edges };
  }
  const isVisible = (tableId: string) => !unreadable.has(tableId);
  const visibleEdges = edges.filter((edge) =>
    isTwoWayLink(edge)
      ? isVisible(edge.source.tableId) || isVisible(edge.target.tableId)
      : isVisible(edge.target.tableId)
  );
  const named = new Set(visibleEdges.flatMap((edge) => [edge.source.fieldId, edge.target.fieldId]));
  const crossNodes = crossTableNodes.flatMap((node) => {
    if (isVisible(node.id)) {
      return [node];
    }
    const fields = node.fields
      .filter((field) => named.has(field.id))
      .map(({ lookupFieldId: _read, lookupLinkedFieldId: _through, ...field }) => field);
    return fields.length ? [{ ...node, fields }] : [];
  });
  return { nodes: [...tableNodes, ...crossNodes], edges: visibleEdges };
};
