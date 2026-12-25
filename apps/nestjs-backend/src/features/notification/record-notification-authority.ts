export const RECORD_NOTIFICATION_AUTHORITY = Symbol('RECORD_NOTIFICATION_AUTHORITY');

export interface IRecordNotificationAuthority {
  /** Undefined keeps the original notification for unrestricted recipients. */
  scope(
    baseId: string,
    tableId: string,
    recipientId: string,
    recordIds: string[],
    titleLimit?: number,
    /** Candidate notifying User field ids per record; only field-readable pairs survive. */
    fieldIdsByRecord?: Readonly<Record<string, readonly string[]>>
  ): Promise<
    | {
        recordIds: string[];
        titleIds: ReadonlySet<string>;
        /** Chosen readable notifying field per kept record, when fieldIdsByRecord was given. */
        fieldNamesByRecord?: Record<string, string>;
        recordTitles?: { id: string; title: string }[];
      }
    | undefined
  >;
}
