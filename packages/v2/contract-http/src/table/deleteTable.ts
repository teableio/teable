import type { DeleteTableResult, IDeleteTableCommandInput, DomainError } from '@teable/v2-core';
import { FieldlessTrashTarget } from '@teable/v2-core';
import { ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import type { IDomainEventDto } from '../shared/domainEvent';
import { domainEventDtoSchema, mapDomainEventToDto } from '../shared/domainEvent';
import {
  apiOkResponseDtoSchema,
  type IApiErrorResponseDto,
  type IApiOkResponseDto,
  type IApiResponseDto,
  type HttpErrorStatus,
} from '../shared/http';
import type { ITableDto } from './dto';
import { mapTableToDto, tableDtoSchema } from './dto';

export type IDeleteTableRequestDto = IDeleteTableCommandInput;

export interface IDeleteTableResponseDataDto {
  table: ITableDto;
  events: Array<IDomainEventDto>;
}

export type IDeleteTableResponseDto = IApiResponseDto<IDeleteTableResponseDataDto>;

export type IDeleteTableOkResponseDto = IApiOkResponseDto<IDeleteTableResponseDataDto>;
export type IDeleteTableErrorResponseDto = IApiErrorResponseDto;

export type IDeleteTableEndpointResult =
  | { status: 200; body: IDeleteTableOkResponseDto }
  | { status: HttpErrorStatus; body: IDeleteTableErrorResponseDto };

export const deleteTableResponseDataSchema = z.object({
  table: tableDtoSchema,
  events: z.array(domainEventDtoSchema),
});

export const deleteTableOkResponseSchema = apiOkResponseDtoSchema(deleteTableResponseDataSchema);

export { apiErrorResponseDtoSchema as deleteTableErrorResponseSchema } from '../shared/http';

export const mapDeleteTableResultToDto = (
  result: DeleteTableResult
): Result<IDeleteTableResponseDataDto, DomainError> => {
  if (result.table instanceof FieldlessTrashTarget) {
    const target = result.table;
    return ok({
      table: {
        id: target.id().toString(),
        baseId: target.baseId().toString(),
        name: target.name().toString(),
        description: target.description,
        icon: target.icon,
        dbTableName: target.dbTableName,
        actorStorageVersion: target.actorStorageVersion,
        fields: [],
        views: target.viewSnapshots.map(({ id, name, type, columnMeta }) => ({
          id,
          name,
          type,
          columnMeta,
        })),
      },
      events: result.events.map(mapDomainEventToDto),
    });
  }
  return mapTableToDto(result.table).map((table) => ({
    table,
    events: result.events.map(mapDomainEventToDto),
  }));
};
