/**
 * Runtime settings of conditional (filter) record updates and deletes, which
 * commit their matched rows in batches of separate transactions so each batch
 * holds its row locks only briefly.
 */
export interface IConditionalRecordWriteConfig {
  /**
   * Rows a filter update or delete writes per transaction. A filter delete that
   * matches no more rows than this deletes them in one transaction.
   */
  readonly batchSize: number;
}

export const DEFAULT_CONDITIONAL_RECORD_WRITE_BATCH_SIZE = 1_000;

export const defaultConditionalRecordWriteConfig: IConditionalRecordWriteConfig = {
  batchSize: DEFAULT_CONDITIONAL_RECORD_WRITE_BATCH_SIZE,
};
