import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { IRecord, IUserCellValue } from '@teable/core';
import { FieldType } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { Knex } from 'knex';
import { has, intersection, isEmpty, keyBy } from 'lodash';
import { InjectModel } from 'nest-knexjs';
import { CollaboratorService } from '../../features/collaborator/collaborator.service';
import {
  appendCollaboratorAssignment,
  type IAssignments,
} from '../../features/notification/collaborator-assignments';
import {
  maxCollaboratorNotifyRecordTitles,
  NotificationService,
} from '../../features/notification/notification.service';
import { RecordTitleReader } from '../../features/v2/record-title-reader';
import type { IChangeRecord, IChangeValue, RecordCreateEvent, RecordUpdateEvent } from '../events';
import { Events } from '../events';

type IListenerEvent = RecordCreateEvent | RecordUpdateEvent;

type IUserField = {
  baseId: string;
  tableName: string;
  fieldId: string;
  fieldName: string;
  fieldOptions: string;
};

@Injectable()
export class CollaboratorNotificationListener {
  private readonly logger = new Logger(CollaboratorNotificationListener.name);

  constructor(
    private readonly prismaService: PrismaService,
    private readonly notificationService: NotificationService,
    private readonly recordTitles: RecordTitleReader,
    @InjectModel('CUSTOM_KNEX') private readonly knex: Knex,
    private readonly collaboratorService: CollaboratorService
  ) {}

  @OnEvent(Events.TABLE_RECORD_CREATE, { async: true })
  @OnEvent(Events.TABLE_RECORD_UPDATE, { async: true })
  private async listener(listenerEvent: IListenerEvent): Promise<void> {
    const { tableId, record } = listenerEvent.payload;

    const userFieldData = await this.fetchUserFields(tableId);
    if (isEmpty(userFieldData)) {
      return;
    }

    const userFields = keyBy(userFieldData, 'fieldId');
    const userFieldIds = Object.keys(userFields);

    if (!this.hasRelevantFields(record, userFieldIds)) {
      return;
    }

    await this.updateTableRecord(listenerEvent, userFields);
  }

  private hasRelevantFields(
    record: IRecord | IChangeRecord | (IRecord | IChangeRecord)[],
    userFieldIds: string[]
  ): boolean {
    const fields = this.getRecordFields(record);
    return !isEmpty(intersection(userFieldIds, fields));
  }

  private getRecordFields(record: IRecord | IChangeRecord | (IRecord | IChangeRecord)[]): string[] {
    const records = Array.isArray(record) ? record : [record];
    return records.filter(Boolean).flatMap((r) => Object.keys(r.fields || {}));
  }

  private async updateTableRecord(
    event: RecordCreateEvent | RecordUpdateEvent,
    userFields: Record<string, IUserField>
  ): Promise<void> {
    const {
      payload: { tableId, record: eventRecords },
      context: { user },
    } = event;
    const recordSets = (Array.isArray(eventRecords) ? eventRecords : [eventRecords]).filter(
      Boolean
    ) as (IRecord | IChangeRecord)[];

    const notificationData = this.extractNotificationData(recordSets, userFields);
    const candidateUserIds = Object.keys(notificationData);
    if (!candidateUserIds.length) {
      return;
    }
    const collaborators = await this.collaboratorService.getUserCollaboratorsByTableId(tableId, {
      containsIn: { keys: ['id'], values: candidateUserIds },
    });
    const collaboratorIds = new Set(collaborators.map(({ id }) => id));
    const recipientIds = candidateUserIds.filter((userId) => collaboratorIds.has(userId));
    if (!recipientIds.length) {
      return;
    }

    // Collect record IDs that need titles (limited to maxCollaboratorNotifyRecordTitles per user)
    const recordIdsNeedingTitles = [
      ...new Set(
        recipientIds.flatMap((userId) =>
          notificationData[userId]!.recordIds.slice(0, maxCollaboratorNotifyRecordTitles)
        )
      ),
    ];
    const recordTitles =
      recordIdsNeedingTitles.length > 0
        ? await this.recordTitles.byIds(tableId, recordIdsNeedingTitles)
        : [];
    const recordTitlesMap = keyBy(recordTitles, 'id');

    for (const userId of recipientIds) {
      const { fieldId, recordIds, fieldNamesByRecord, fieldIdsByRecord } =
        notificationData[userId]!;
      const field = userFields[fieldId];
      const recordIdsForTitles = recordIds.slice(0, maxCollaboratorNotifyRecordTitles);

      await this.notificationService.sendCollaboratorNotify({
        fromUserId: user?.id || '',
        toUserId: userId,
        ...(fieldNamesByRecord && { fieldNamesByRecord }),
        ...(fieldIdsByRecord && { fieldIdsByRecord }),
        refRecord: {
          baseId: field.baseId,
          tableId: tableId,
          tableName: field.tableName,
          fieldName: field.fieldName,
          recordIds: recordIds,
          recordTitles: recordIdsForTitles.map((id) => recordTitlesMap[id]).filter(Boolean),
        },
      });
    }
  }

  private extractNotificationData(
    records: (IRecord | IChangeRecord)[],
    userFields: Record<string, IUserField>
  ): Record<string, IAssignments> {
    return records.reduce<Record<string, IAssignments>>((acc, record) => {
      const { id: recordId, fields: changeFields } = record;

      if (!recordId || !changeFields) {
        return acc;
      }

      Object.entries(changeFields).forEach(([fieldId, value]) => {
        const cellValue = has(value, 'newValue') ? (value as IChangeValue).newValue : value;

        if (userFields[fieldId] && cellValue) {
          const collaborators = Array.isArray(cellValue) ? cellValue : [cellValue];

          collaborators.forEach((collaborator: IUserCellValue) => {
            appendCollaboratorAssignment(
              acc,
              collaborator.id,
              fieldId,
              recordId,
              userFields[fieldId].fieldName
            );
          });
        }
      });
      return acc;
    }, {});
  }

  private async fetchUserFields(tableId: string) {
    const getTableAllUserFieldSql = this.knex
      .select({
        baseId: 'tm.base_id',
        tableName: 'tm.name',
        fieldId: 'f.id',
        fieldName: 'f.name',
        fieldOptions: 'f.options',
      })
      .from(this.knex.ref('table_meta').as('tm'))
      .join(this.knex.ref('field').as('f'), (clause) => {
        clause.on('tm.id', 'f.table_id').andOnNull('tm.deleted_time').andOnNull('f.deleted_time');
      })
      .where('f.table_id', tableId)
      .andWhere('f.type', FieldType.User);

    const userFieldRaws = await this.prismaService
      .txClient()
      .$queryRawUnsafe<IUserField[]>(getTableAllUserFieldSql.toQuery());

    // Filtering member fields that don't need to be notified based on `options.shouldNotify`
    return userFieldRaws.filter(({ fieldOptions }) => {
      const options = JSON.parse(fieldOptions);
      return options?.shouldNotify;
    });
  }
}
