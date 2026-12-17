import {
  Injectable,
  type NestInterceptor,
  type ExecutionContext,
  type CallHandler,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ClsService } from 'nestjs-cls';
import type { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import type { IClsStore } from '../../../types/cls';
import { emitV2Attribution, getV2Attribution, setV2AttributionHeaders } from '../v2-attribution';
export {
  TEABLE_REQUEST_ATTRIBUTION,
  X_TEABLE_V2_FEATURE_HEADER,
  X_TEABLE_V2_HEADER,
  X_TEABLE_V2_REASON_HEADER,
} from '../v2-attribution';

/** V2FeatureGuard initializes explicit routes with no execution. */
@Injectable()
export class V2IndicatorInterceptor implements NestInterceptor {
  private readonly logger = new Logger(V2IndicatorInterceptor.name);

  constructor(private readonly cls: ClsService<IClsStore>) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<Request>();
    const explicit = this.cls.get('v2ExecutionAttribution') !== undefined;
    if (!explicit) emitV2Attribution(response, getV2Attribution(this.cls));

    return next.handle().pipe(
      tap(() => {
        const attribution = getV2Attribution(this.cls);
        // Explicit routes already emitted telemetry at service entry. The exception
        // filter writes the same headers on errors. Legacy routes may fall back.
        if (explicit) setV2AttributionHeaders(response, attribution);
        else emitV2Attribution(response, attribution);

        if (!attribution.useV2) {
          return;
        }

        // Log V2 usage for tracing
        this.logger.debug({
          message: 'V2 implementation used',
          method: request.method,
          path: request.path,
          tableId: request.params?.tableId,
          useV2: true,
          v2Reason: attribution.v2Reason,
          v2Feature: attribution.v2Feature,
        });
      })
    );
  }
}
