/** The stored link filter keeps only live ids and titles. Save positions before filtering. */
export class FieldSnapshotLinkOrders {
  private readonly positions = new Map<string, number>();

  readonly get = (recordId: string, fieldId: string, targetId: string) =>
    this.positions.get(`${recordId}:${fieldId}:${targetId}`);

  capture(recordId: string, fieldId: string, value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) this.capture(recordId, fieldId, item);
      return;
    }
    if (!value || typeof value !== 'object' || !('__linkOrder' in value) || !('id' in value))
      return;
    const order = value.__linkOrder;
    if (typeof value.id === 'string' && typeof order === 'number' && Number.isFinite(order)) {
      this.positions.set(`${recordId}:${fieldId}:${value.id}`, order);
    }
  }
}

/** Compare a resumed snapshot with the live cell without its private edge metadata. */
export const snapshotLinkValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(snapshotLinkValue);
  if (!value || typeof value !== 'object' || !('__linkOrder' in value)) return value;
  const { __linkOrder: _order, ...link } = value;
  return link;
};
