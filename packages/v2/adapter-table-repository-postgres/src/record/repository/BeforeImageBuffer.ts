import type { ComputedBeforeImageRecord } from '../computed/ComputedUpdatePlanner';

/** In characters of JSON, which is what the task of the computed fields stores them as. */
export const UNBOUNDED_STREAM_BEFORE_IMAGE_LIMIT = 16 * 1024 * 1024;

/**
 * What the records of a stream were before it, for the conditional fields that matched them then.
 * Past its limit it lets go of all of them. Without them the planner computes such a field for all
 * of its records, so that those of the others would only be read and stored for nothing.
 */
export class BeforeImageBuffer {
  private readonly byRecordId = new Map<string, ComputedBeforeImageRecord>();
  private length = 0;

  constructor(private readonly limit = Number.POSITIVE_INFINITY) {}

  get isOverLimit(): boolean {
    return this.length > this.limit;
  }

  /** The first one of a record counts. */
  add(image: ComputedBeforeImageRecord): void {
    const recordId = image.recordId.toString();
    if (this.isOverLimit || this.byRecordId.has(recordId)) return;
    if (this.limit !== Number.POSITIVE_INFINITY) {
      this.length += JSON.stringify(image.fieldValuesByDbName).length;
    }
    if (this.isOverLimit) this.byRecordId.clear();
    else this.byRecordId.set(recordId, image);
  }

  images(): ComputedBeforeImageRecord[] {
    return [...this.byRecordId.values()];
  }
}
