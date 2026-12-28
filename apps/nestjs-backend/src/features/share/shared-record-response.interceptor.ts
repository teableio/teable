import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { FieldType } from '@teable/core';
import type { ICopyVo } from '@teable/openapi';
import { ClsService } from 'nestjs-cls';
import type { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import type { IClsStore } from '../../types/cls';
import { omitSharedUserEmails } from './omit-shared-user-emails';

const isRichCopy = (value: unknown): value is ICopyVo =>
  !!value &&
  typeof value === 'object' &&
  'rawContent' in value &&
  Array.isArray(value.rawContent) &&
  'header' in value &&
  Array.isArray(value.header);

// Apply after authorization and record hydration, including EE controller overrides.
@Injectable()
export class SharedRecordResponseInterceptor implements NestInterceptor {
  constructor(private readonly cls: ClsService<IClsStore>) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (
      context.getType() !== 'http' ||
      !(this.cls.get('shareViewId') || this.cls.get('baseShare'))
    ) {
      return next.handle();
    }
    return next.handle().pipe(
      map((response: unknown) => {
        const result = omitSharedUserEmails(response);
        if (!isRichCopy(result)) return result;
        // This hint selects partial paste. The destination still checks every ID.
        return {
          ...result,
          header: result.header.map((field) =>
            field.type === FieldType.User ? { ...field, sharedUser: true } : field
          ),
        };
      })
    );
  }
}
