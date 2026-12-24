/* eslint-disable sonarjs/no-duplicate-string */
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpException,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { IBaseRole } from '@teable/core';
import {
  createBaseRoSchema,
  duplicateBaseRoSchema,
  ICreateBaseRo,
  IUpdateBaseRo,
  updateBaseRoSchema,
  IDuplicateBaseRo,
  createBaseFromTemplateRoSchema,
  ICreateBaseFromTemplateRo,
  updateOrderRoSchema,
  IUpdateOrderRo,
  getBaseAllRoSchema,
  IGetBaseAllRo,
  createBaseInvitationLinkRoSchema,
  CreateBaseInvitationLinkRo,
  updateBaseInvitationLinkRoSchema,
  emailBaseInvitationRoSchema,
  updateBaseCollaborateRoSchema,
  EmailBaseInvitationRo,
  UpdateBaseCollaborateRo,
  UpdateBaseInvitationLinkRo,
  CollaboratorType,
  listBaseCollaboratorRoSchema,
  ListBaseCollaboratorRo,
  deleteBaseCollaboratorRoSchema,
  DeleteBaseCollaboratorRo,
  addBaseCollaboratorRoSchema,
  AddBaseCollaboratorRo,
  listBaseCollaboratorUserRoSchema,
  IListBaseCollaboratorUserRo,
  ImportBaseRo,
  importBaseRoSchema,
  moveBaseRoSchema,
  IMoveBaseRo,
  publishBaseRoSchema,
  IPublishBaseRo,
} from '@teable/openapi';
import type {
  CreateBaseInvitationLinkVo,
  EmailInvitationVo,
  ExportBaseProgressCallback,
  IBaseDataDbMoveJobStatusVo,
  IBaseErdVo,
  ICreateBaseVo,
  IGetBaseAllVo,
  IGetBasePermissionVo,
  IDuplicateBaseCheckVo,
  IGetBaseVo,
  IMoveBaseCheckVo,
  IMoveBaseVo,
  IGetSharedBaseVo,
  IImportBasePreviewVo,
  IImportBaseVo,
  IListBaseCollaboratorUserVo,
  IUpdateBaseVo,
  ListBaseCollaboratorVo,
  ListBaseInvitationLinkVo,
  UpdateBaseInvitationLinkVo,
  ICreateBaseFromTemplateVo,
} from '@teable/openapi';
import { Response as ExpressResponse } from 'express';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import { EmitControllerEvent } from '../../event-emitter/decorators/emit-controller-event.decorator';
import { EventEmitterService } from '../../event-emitter/event-emitter.service';
import { BaseEventFactory, Events } from '../../event-emitter/events';
import type { IClsStore } from '../../types/cls';
import { ZodValidationPipe } from '../../zod.validation.pipe';
import { AllowAnonymous, AllowAnonymousType } from '../auth/decorators/allow-anonymous.decorator';
import { AllowBaseShare } from '../auth/decorators/allow-base-share.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { ResourceMeta } from '../auth/decorators/resource_meta.decorator';
import { UseV2Feature } from '../canary/decorators/use-v2-feature.decorator';
import { V2FeatureGuard } from '../canary/guards/v2-feature.guard';
import { V2IndicatorInterceptor } from '../canary/interceptors/v2-indicator.interceptor';
import { CollaboratorService } from '../collaborator/collaborator.service';
import { InvitationService } from '../invitation/invitation.service';
import { trashThenPurge } from '../trash/trash-then-purge';
import { getErrorLocalization } from '../v2/v2-http-error';
import { BaseDuplicateV2Service } from './base-duplicate-v2.service';
import { observeBaseExportDisconnect } from './base-export-stream';
import { BaseExportV2Service } from './base-export-v2.service';
import { formatBaseImportError } from './base-import-contract';
import { BaseImportV2Service } from './base-import-v2.service';
import { BasePersonalOrderService } from './base-personal-order.service';
import { BaseService } from './base.service';

// The largest page a share page asks for (the user filter of record history).
const SHARE_USER_MAX_TAKE = 100;

@Controller('api/base/')
export class BaseController {
  @Inject(EventEmitterService)
  private readonly eventEmitterService!: EventEmitterService;

  constructor(
    private readonly baseService: BaseService,
    private readonly baseExportV2Service: BaseExportV2Service,
    private readonly baseImportV2Service: BaseImportV2Service,
    private readonly collaboratorService: CollaboratorService,
    private readonly invitationService: InvitationService,
    private readonly baseDuplicateService: BaseDuplicateV2Service,
    private readonly cls: ClsService<IClsStore>,
    private readonly basePersonalOrderService: BasePersonalOrderService
  ) {}

  @Post()
  @Permissions('base|create')
  @ResourceMeta('spaceId', 'body')
  @EmitControllerEvent(Events.BASE_CREATE)
  async createBase(
    @Body(new ZodValidationPipe(createBaseRoSchema))
    createBaseRo: ICreateBaseRo
  ) {
    return await this.baseService.createBase(createBaseRo);
  }

  @Post('import')
  @UseV2Feature('importBase', { always: true })
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  @Permissions('base|create')
  @ResourceMeta('spaceId', 'body')
  @EmitControllerEvent(Events.BASE_CREATE)
  async importBase(
    @Body(new ZodValidationPipe(importBaseRoSchema))
    importBaseRo: ImportBaseRo
  ): Promise<IImportBaseVo> {
    return await this.baseImportV2Service.importBaseV2(importBaseRo);
  }

  @Post('import-preview')
  @Permissions('base|create')
  @ResourceMeta('spaceId', 'body')
  async previewImportBase(
    @Body(new ZodValidationPipe(importBaseRoSchema))
    importBaseRo: ImportBaseRo
  ): Promise<IImportBasePreviewVo> {
    return await this.baseImportV2Service.previewImportBase(importBaseRo);
  }

  @Post('import-stream')
  @UseV2Feature('importBase', { always: true })
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  @Permissions('base|create')
  @ResourceMeta('spaceId', 'body')
  async importBaseStream(
    @Body(new ZodValidationPipe(importBaseRoSchema))
    importBaseRo: ImportBaseRo,
    @Res() res: ExpressResponse
  ) {
    const sseHeartbeatMs = 15_000;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const isStreamClosed = () => res.writableEnded || res.destroyed;
    const sendEvent = (data: unknown) => {
      if (isStreamClosed()) return;
      res.write(`data: ${JSON.stringify(data)}\n\n`);
      (res as ExpressResponse & { flush?: () => void }).flush?.();
    };
    const heartbeat = setInterval(() => {
      if (isStreamClosed()) return;
      res.write(': ping\n\n');
      (res as ExpressResponse & { flush?: () => void }).flush?.();
    }, sseHeartbeatMs);
    res.on('close', () => clearInterval(heartbeat));

    try {
      const result = await this.baseImportV2Service.importBaseV2(
        importBaseRo,
        (phase: string | { phase: string }, detail?: string) => {
          sendEvent(
            typeof phase === 'string'
              ? { type: 'progress', phase, detail }
              : { type: 'progress', ...phase }
          );
        }
      );

      sendEvent({ type: 'done', data: result });
    } catch (error) {
      const localization = getErrorLocalization(error);
      sendEvent({
        type: 'error',
        message: formatBaseImportError(error, 'Unknown import error'),
        ...(localization ? { localization } : {}),
      });
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  }

  @Post('duplicate')
  @UseV2Feature('duplicateBase', { always: true })
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  @Permissions('base|create')
  @ResourceMeta('spaceId', 'body')
  @EmitControllerEvent(Events.BASE_CREATE)
  async duplicateBase(
    @Body(new ZodValidationPipe(duplicateBaseRoSchema))
    duplicateBaseRo: IDuplicateBaseRo
  ): Promise<ICreateBaseVo> {
    return await this.baseService.duplicateBaseV2(duplicateBaseRo);
  }

  @Post('duplicate-stream')
  @UseV2Feature('duplicateBase', { always: true })
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  @Permissions('base|create')
  @ResourceMeta('spaceId', 'body')
  async duplicateBaseStream(
    @Body(new ZodValidationPipe(duplicateBaseRoSchema))
    duplicateBaseRo: IDuplicateBaseRo,
    @Res() res: ExpressResponse
  ) {
    const sseHeartbeatMs = 15_000;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const isStreamClosed = () => res.writableEnded || res.destroyed;
    // eslint-disable-next-line sonarjs/no-identical-functions
    const sendEvent = (data: unknown) => {
      if (isStreamClosed()) return;
      res.write(`data: ${JSON.stringify(data)}\n\n`);
      (res as ExpressResponse & { flush?: () => void }).flush?.();
    };
    const heartbeat = setInterval(() => {
      if (isStreamClosed()) return;
      res.write(': ping\n\n');
      (res as ExpressResponse & { flush?: () => void }).flush?.();
    }, sseHeartbeatMs);
    res.on('close', () => clearInterval(heartbeat));

    try {
      sendEvent({ type: 'progress', phase: 'duplicate_started' });
      const result = await this.baseService.duplicateBaseV2WithProgress(
        duplicateBaseRo,
        (phase: string | { phase: string }, detail?: string) => {
          sendEvent(
            typeof phase === 'string'
              ? { type: 'progress', phase, detail }
              : { type: 'progress', ...phase }
          );
        }
      );

      sendEvent({ type: 'done', data: result.base });
    } catch (error) {
      sendEvent({
        type: 'error',
        message: error instanceof Error ? error.message : 'Unknown duplicate project error',
      });
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  }

  @Get(':baseId/duplicate-check')
  @Permissions('base|read')
  async duplicateBaseCheck(
    @Param('baseId') baseId: string,
    @Query('destSpaceId') destSpaceId: string
  ): Promise<IDuplicateBaseCheckVo> {
    const affectedFields = await this.baseDuplicateService.previewCrossSpaceAffectedFields(
      baseId,
      destSpaceId
    );
    return { affectedFields };
  }

  @Post('create-from-template')
  @UseV2Feature('duplicateBase', { always: true })
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  @Permissions('base|create')
  @ResourceMeta('spaceId', 'body')
  @EmitControllerEvent(Events.BASE_CREATE)
  async createBaseFromTemplate(
    @Body(new ZodValidationPipe(createBaseFromTemplateRoSchema))
    createBaseFromTemplateRo: ICreateBaseFromTemplateRo
  ): Promise<ICreateBaseFromTemplateVo> {
    return await this.baseService.createBaseFromTemplate(createBaseFromTemplateRo);
  }

  @Patch(':baseId')
  @Permissions('base|update')
  @EmitControllerEvent(Events.BASE_UPDATE)
  async updateBase(
    @Param('baseId') baseId: string,
    @Body(new ZodValidationPipe(updateBaseRoSchema))
    updateBaseRo: IUpdateBaseRo
  ): Promise<IUpdateBaseVo> {
    return await this.baseService.updateBase(baseId, updateBaseRo);
  }

  @Put(':baseId/order')
  @Permissions('base|update')
  @EmitControllerEvent(Events.BASE_UPDATE)
  async updateOrder(
    @Param('baseId') baseId: string,
    @Body(new ZodValidationPipe(updateOrderRoSchema)) updateOrderRo: IUpdateOrderRo
  ) {
    return await this.baseService.updateOrder(baseId, updateOrderRo);
  }

  // The caller's own arrangement (T7235): reading the base is enough, nobody else is affected.
  @Put(':baseId/personal-order')
  @Permissions('base|read')
  async updatePersonalOrder(
    @Param('baseId') baseId: string,
    @Body(new ZodValidationPipe(updateOrderRoSchema)) updateOrderRo: IUpdateOrderRo
  ): Promise<void> {
    await this.basePersonalOrderService.move(baseId, updateOrderRo);
  }

  // Two segments on purpose: a subclass re-declaring `DELETE :baseId` registers its routes
  // first, so a single literal segment here would be read as a base id.
  @Delete('personal-order/:spaceId')
  @Permissions('base|read_all')
  async resetPersonalOrder(@Param('spaceId') spaceId: string): Promise<void> {
    await this.basePersonalOrderService.reset(spaceId);
  }

  @Get('shared-base')
  async getSharedBase(): Promise<IGetSharedBaseVo> {
    return this.collaboratorService.getSharedBase();
  }

  @Permissions('base|read')
  @Get(':baseId')
  @AllowAnonymous(AllowAnonymousType.PUBLIC)
  @AllowBaseShare()
  async getBaseById(@Param('baseId') baseId: string): Promise<IGetBaseVo> {
    return await this.baseService.getBaseById(baseId);
  }

  @Permissions('base|read_all')
  @Get('access/all')
  async getAllBase(
    @Query(new ZodValidationPipe(getBaseAllRoSchema)) query: IGetBaseAllRo
  ): Promise<IGetBaseAllVo> {
    const { orderBy, spaceId, search, skip, take } = query;
    if (orderBy !== 'personal') {
      return await this.baseService.getAllBaseList({ spaceId, search, skip, take });
    }
    // The personal order is computed per user over the whole list, so it pages after sorting.
    const sorted = await this.basePersonalOrderService.sortForUser(
      await this.baseService.getAllBaseList({ spaceId, search })
    );
    if (skip === undefined && take === undefined) {
      return sorted;
    }
    const start = skip ?? 0;
    return sorted.slice(start, take === undefined ? undefined : start + take);
  }

  @Delete(':baseId')
  @Permissions('base|delete')
  @EmitControllerEvent(Events.BASE_DELETE)
  async deleteBase(@Param('baseId') baseId: string) {
    return await this.baseService.deleteBase(baseId);
  }

  @Permissions('base|read')
  @Get(':baseId/collaborators')
  async listCollaborator(
    @Param('baseId') baseId: string,
    @Query(new ZodValidationPipe(listBaseCollaboratorRoSchema)) options: ListBaseCollaboratorRo
  ): Promise<ListBaseCollaboratorVo> {
    return {
      collaborators: await this.collaboratorService.getListByBase(baseId, options),
      total: await this.collaboratorService.getTotalBase(baseId, options),
    };
  }

  @Permissions('base|read')
  @Get(':baseId/permission')
  @AllowAnonymous(AllowAnonymousType.PUBLIC)
  @AllowBaseShare()
  async getPermission(): Promise<IGetBasePermissionVo> {
    return await this.baseService.getPermission();
  }

  @Permissions('base|invite_link')
  @Post(':baseId/invitation/link')
  async createInvitationLink(
    @Param('baseId') baseId: string,
    @Body(new ZodValidationPipe(createBaseInvitationLinkRoSchema))
    baseInvitationLinkRo: CreateBaseInvitationLinkRo
  ): Promise<CreateBaseInvitationLinkVo> {
    const res = await this.invitationService.generateInvitationLink({
      resourceId: baseId,
      resourceType: CollaboratorType.Base,
      role: baseInvitationLinkRo.role,
    });
    return {
      ...res,
      role: res.role as IBaseRole,
    };
  }

  @Permissions('base|invite_link')
  @Delete(':baseId/invitation/link/:invitationId')
  async deleteInvitationLink(
    @Param('baseId') baseId: string,
    @Param('invitationId') invitationId: string
  ): Promise<void> {
    return this.invitationService.deleteInvitationLink({
      resourceId: baseId,
      resourceType: CollaboratorType.Base,
      invitationId,
    });
  }

  @Permissions('base|invite_link')
  @Patch(':baseId/invitation/link/:invitationId')
  async updateInvitationLink(
    @Param('baseId') baseId: string,
    @Param('invitationId') invitationId: string,
    @Body(new ZodValidationPipe(updateBaseInvitationLinkRoSchema))
    updateSpaceInvitationLinkRo: UpdateBaseInvitationLinkRo
  ): Promise<UpdateBaseInvitationLinkVo> {
    const res = await this.invitationService.updateInvitationLink({
      resourceId: baseId,
      resourceType: CollaboratorType.Base,
      invitationId,
      role: updateSpaceInvitationLinkRo.role,
    });

    return {
      ...res,
      role: res.role as IBaseRole,
    };
  }

  @Permissions('base|invite_link')
  @Get(':baseId/invitation/link')
  async listInvitationLink(@Param('baseId') baseId: string): Promise<ListBaseInvitationLinkVo> {
    const res = this.invitationService.getInvitationLink(baseId, CollaboratorType.Base);
    return res as unknown as ListBaseInvitationLinkVo;
  }

  @Permissions('base|invite_email')
  @Post(':baseId/invitation/email')
  async emailInvitation(
    @Param('baseId') baseId: string,
    @Body(new ZodValidationPipe(emailBaseInvitationRoSchema))
    emailBaseInvitationRo: EmailBaseInvitationRo
  ): Promise<EmailInvitationVo> {
    return this.invitationService.emailInvitationByBase(baseId, emailBaseInvitationRo);
  }

  @Patch(':baseId/collaborators')
  async updateCollaborator(
    @Param('baseId') baseId: string,
    @Body(new ZodValidationPipe(updateBaseCollaborateRoSchema))
    updateBaseCollaborateRo: UpdateBaseCollaborateRo
  ): Promise<void> {
    await this.collaboratorService.updateCollaborator({
      resourceId: baseId,
      resourceType: CollaboratorType.Base,
      ...updateBaseCollaborateRo,
    });
  }

  @Delete(':baseId/collaborators')
  async deleteCollaborator(
    @Param('baseId') baseId: string,
    @Query(new ZodValidationPipe(deleteBaseCollaboratorRoSchema))
    deleteBaseCollaboratorRo: DeleteBaseCollaboratorRo
  ): Promise<void> {
    await this.collaboratorService.deleteCollaborator({
      resourceId: baseId,
      resourceType: CollaboratorType.Base,
      ...deleteBaseCollaboratorRo,
    });
  }

  @Delete(':baseId/permanent')
  @EmitControllerEvent(Events.BASE_DELETE)
  async permanentDeleteBase(@Param('baseId') baseId: string) {
    await trashThenPurge({
      inUse: () => this.baseService.mustTrashBeforePermanentDelete(baseId),
      // This route's own delete, so an edition's additions to a delete happen too.
      trash: () => this.deleteBase(baseId),
      purge: () => this.baseService.permanentDeleteBase(baseId, false, { requireTrashed: true }),
      onLeftInTrash: () => {
        const user = this.cls.get('user');
        const event = BaseEventFactory.create(Events.BASE_DELETE, { baseId }, { user });
        if (event) void this.eventEmitterService.emitAsync(event.name, event);
      },
    });
    return { baseId, permanent: true };
  }

  @Post(':baseId/collaborator')
  async addCollaborators(
    @Param('baseId') baseId: string,
    @Body(new ZodValidationPipe(addBaseCollaboratorRoSchema))
    addBaseCollaboratorRo: AddBaseCollaboratorRo
  ) {
    return await this.collaboratorService.addBaseCollaborators(baseId, addBaseCollaboratorRo);
  }

  @Permissions('base|read')
  @AllowBaseShare()
  @Get(':baseId/collaborators/users')
  async getUserCollaborators(
    @Param('baseId') baseId: string,
    @Query(new ZodValidationPipe(listBaseCollaboratorUserRoSchema))
    listBaseCollaboratorUserRo: IListBaseCollaboratorUserRo
  ): Promise<IListBaseCollaboratorUserVo> {
    // A share visitor picks people for user cells, record history and mentions, but must not
    // learn members' emails: none in the reply, no search by email, a bounded page at a time.
    const inShare = Boolean(this.cls.get('baseShareId'));
    const { take } = listBaseCollaboratorUserRo;
    const options = inShare
      ? {
          ...listBaseCollaboratorUserRo,
          take: take && Math.min(take, SHARE_USER_MAX_TAKE),
          searchByEmail: false,
        }
      : listBaseCollaboratorUserRo;
    const pickerOptions = {
      ...options,
      includeSpaceProjects:
        options.scope === 'userField' && (await this.baseService.canPickSpaceUsers(baseId)),
    };
    const users = await this.collaboratorService.getUserCollaborators(baseId, pickerOptions);
    return {
      users: inShare ? users.map((user) => ({ ...user, email: '' })) : users,
      total: await this.collaboratorService.getUserCollaboratorsTotal(baseId, pickerOptions),
    };
  }

  private assertWholeBaseExportScope() {
    if (this.cls.get('baseShare')?.nodeId) {
      throw new ForbiddenException('Project export requires access to the entire project');
    }
  }

  @Permissions('base|update')
  @Get(':baseId/export')
  async exportBase(
    @Param('baseId') baseId: string,
    @Query('includeData') includeData: string | undefined,
    @Res({ passthrough: true }) res: ExpressResponse
  ) {
    this.assertWholeBaseExportScope();
    const includeDataValue =
      includeData === undefined ? true : !['false', '0'].includes(includeData.toLowerCase());
    if (includeDataValue) await this.baseService.assertCanExportRecords(baseId);
    const { signal, dispose } = observeBaseExportDisconnect(res);

    try {
      await this.baseService.getBaseById(baseId);
      return await this.baseExportV2Service.exportBaseZip(
        baseId,
        includeDataValue,
        undefined,
        signal
      );
    } finally {
      dispose();
    }
  }

  @Permissions('base|update')
  @Get(':baseId/export-stream')
  async exportBaseStream(
    @Param('baseId') baseId: string,
    @Query('includeData') includeData: string | undefined,
    @Res() res: ExpressResponse
  ) {
    this.assertWholeBaseExportScope();
    const includeDataValue =
      includeData === undefined ? true : !['false', '0'].includes(includeData.toLowerCase());
    if (includeDataValue) await this.baseService.assertCanExportRecords(baseId);
    const sseHeartbeatMs = 15_000;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const isStreamClosed = () => res.writableEnded || res.destroyed;
    // eslint-disable-next-line sonarjs/no-identical-functions
    const sendEvent = (data: unknown) => {
      if (isStreamClosed()) return;
      res.write(`data: ${JSON.stringify(data)}\n\n`);
      (res as ExpressResponse & { flush?: () => void }).flush?.();
    };
    const heartbeat = setInterval(() => {
      if (isStreamClosed()) return;
      res.write(': ping\n\n');
      (res as ExpressResponse & { flush?: () => void }).flush?.();
    }, sseHeartbeatMs);
    const stopHeartbeat = () => clearInterval(heartbeat);
    res.once('close', stopHeartbeat);
    const { signal, dispose } = observeBaseExportDisconnect(res);

    try {
      await this.baseService.getBaseById(baseId);
      const onProgress: ExportBaseProgressCallback = (phase, detail, event) => {
        sendEvent({
          type: 'progress',
          ...event,
          phase,
          detail: event?.detail ?? detail,
        });
      };
      const result = await this.baseExportV2Service.exportBaseZip(
        baseId,
        includeDataValue,
        onProgress,
        signal
      );
      if (!result) {
        throw new Error('Export project stream ended without result');
      }
      sendEvent({ type: 'done', data: result });
    } catch (error) {
      sendEvent({
        type: 'error',
        message: error instanceof Error ? error.message : 'Unknown export error',
        status: error instanceof HttpException ? error.getStatus() : 500,
        code: error instanceof CustomHttpException ? error.code : undefined,
        data: error instanceof CustomHttpException ? error.data : undefined,
      });
    } finally {
      dispose();
      res.removeListener('close', stopHeartbeat);
      clearInterval(heartbeat);
      res.end();
    }
  }

  @Put(':baseId/move')
  @Permissions('space|update')
  async moveBase(
    @Param('baseId') baseId: string,
    @Body(new ZodValidationPipe(moveBaseRoSchema)) moveBaseRo: IMoveBaseRo
  ): Promise<IMoveBaseVo> {
    return await this.baseService.moveBase(baseId, moveBaseRo);
  }

  @Get(':baseId/move-check')
  @Permissions('space|update')
  async moveBaseCheck(
    @Param('baseId') baseId: string,
    @Query('spaceId') spaceId: string
  ): Promise<IMoveBaseCheckVo> {
    return await this.baseService.checkMoveBase(baseId, spaceId);
  }

  @Get(':baseId/move-job/:jobId')
  @Permissions('space|update')
  async getBaseDataDbMoveJob(
    @Param('baseId') baseId: string,
    @Param('jobId') jobId: string
  ): Promise<IBaseDataDbMoveJobStatusVo> {
    return await this.baseService.getBaseDataDbMoveJob(baseId, jobId);
  }

  @Post(':baseId/move-job/:jobId/cancel')
  @Permissions('space|update')
  async cancelBaseDataDbMoveJob(
    @Param('baseId') baseId: string,
    @Param('jobId') jobId: string
  ): Promise<IBaseDataDbMoveJobStatusVo> {
    return await this.baseService.cancelBaseDataDbMoveJob(baseId, jobId);
  }

  @Post(':baseId/move-job/:jobId/retry')
  @Permissions('space|update')
  async retryBaseDataDbMoveJob(
    @Param('baseId') baseId: string,
    @Param('jobId') jobId: string
  ): Promise<IBaseDataDbMoveJobStatusVo> {
    return await this.baseService.retryBaseDataDbMoveJob(baseId, jobId);
  }

  @Permissions('base|update')
  @Get(':baseId/erd')
  async generateBaseErd(@Param('baseId') baseId: string): Promise<IBaseErdVo> {
    return await this.baseService.generateBaseErd(baseId);
  }

  @Permissions('base|update')
  @Post(':baseId/publish')
  @UseV2Feature('duplicateBase', { always: true })
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async publishBase(
    @Param('baseId') baseId: string,
    @Body(new ZodValidationPipe(publishBaseRoSchema)) publishBaseRo: IPublishBaseRo
  ) {
    return await this.baseService.publishBase(baseId, publishBaseRo);
  }
}
