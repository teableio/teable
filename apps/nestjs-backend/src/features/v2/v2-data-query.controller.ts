import { Body, Controller, ForbiddenException, Post, Req, Res, UseFilters } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type {
  ExecuteDataQueryResponseDto,
  ValidateDataQueryResponseDto,
} from '@teable/v2-contract-http';
import type { Request, Response } from 'express';
import { TokenAccess } from '../auth/decorators/token.decorator';
import { getBaseShareHeader, getShareViewHeader, getTemplateHeader } from '../auth/utils';
import { reportDataQueryServerError, V2DataQueryExceptionFilter } from './v2-data-query-http';
import { ObserveDataQuery } from './v2-data-query-observability.interceptor';
import { V2DataQueryService } from './v2-data-query.service';

@ApiExcludeController()
@Controller('api/v2/queries')
@UseFilters(V2DataQueryExceptionFilter)
export class V2DataQueryController {
  constructor(private readonly dataQueries: V2DataQueryService) {}

  @Post('validate')
  @TokenAccess()
  @ObserveDataQuery('validate')
  async validate(
    @Body() request: unknown,
    @Req() httpRequest: Request,
    @Res({ passthrough: true }) response: Response
  ): Promise<ValidateDataQueryResponseDto> {
    if (
      getBaseShareHeader(httpRequest) ||
      getShareViewHeader(httpRequest) ||
      getTemplateHeader(httpRequest)
    ) {
      throw new ForbiddenException();
    }
    const { response: result, failure } = await this.dataQueries.validateRun(
      request,
      httpRequest.headers.authorization
    );
    reportDataQueryServerError(result, failure);
    response.status(result.status);
    return result.body;
  }

  @Post('execute')
  @TokenAccess()
  @ObserveDataQuery('execute')
  async execute(
    @Body() request: unknown,
    @Req() httpRequest: Request,
    @Res({ passthrough: true }) response: Response
  ): Promise<ExecuteDataQueryResponseDto> {
    // This route has no anonymous/share-link mode. Do not turn a share ceiling into user authority.
    if (
      getBaseShareHeader(httpRequest) ||
      getShareViewHeader(httpRequest) ||
      getTemplateHeader(httpRequest)
    ) {
      throw new ForbiddenException();
    }
    const { response: result, failure } = await this.dataQueries.executeRun(request);
    reportDataQueryServerError(result, failure);
    response.status(result.status);
    return result.body;
  }
}
