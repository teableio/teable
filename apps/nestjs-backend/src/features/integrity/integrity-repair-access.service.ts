import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import type { Action } from '@teable/core';
import { HttpErrorCode } from '@teable/core';
import { ActorId, type DomainError, type Result } from '@teable/v2-core';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import { PermissionService } from '../auth/permission.service';
import { throwV2Error } from '../v2/v2-http-error';

export const INTEGRITY_REPAIR_RECORD_AUTHORITY = Symbol('INTEGRITY_REPAIR_RECORD_AUTHORITY');

export interface IIntegrityRepairRecordAuthority {
  canAccessAllRecordsForRepair(
    baseId: string,
    tableId: string,
    actorId: ActorId,
    action: 'record|read' | 'record|update',
    fieldIds: readonly string[]
  ): Promise<Result<boolean, DomainError>>;
}

@Injectable()
export class IntegrityRepairAccessService {
  constructor(
    private readonly permissions: PermissionService,
    private readonly cls: ClsService<IClsStore>,
    @Optional()
    @Inject(INTEGRITY_REPAIR_RECORD_AUTHORITY)
    private readonly recordAuthority?: IIntegrityRepairRecordAuthority
  ) {}

  async canUpdateInboundBase(baseId: string): Promise<boolean> {
    const boundBase = this.cls.get('tempAuthBaseId');
    if (boundBase && boundBase !== baseId) return false;
    // PermissionService sets spaceId on lookup. Keep the root request's audit attribution.
    return this.cls.runWith({ ...this.cls.get() }, () => this.hasPermission(baseId, 'base|update'));
  }

  assertRecordUpdate(tableId: string, fieldIds: readonly string[]): Promise<void> {
    return this.assertRecordAccess(tableId, 'record|update', fieldIds);
  }

  assertRecordRead(tableId: string, fieldIds: readonly string[]): Promise<void> {
    return this.assertRecordAccess(tableId, 'record|read', fieldIds);
  }

  async canReadAllRecords(tableId: string, fieldIds: readonly string[]): Promise<boolean> {
    try {
      await this.assertRecordRead(tableId, fieldIds);
      return true;
    } catch (error) {
      if (
        error instanceof CustomHttpException &&
        error.code === HttpErrorCode.RESTRICTED_RESOURCE
      ) {
        return false;
      }
      throw error;
    }
  }

  private async hasPermission(resourceId: string, action: Action): Promise<boolean> {
    try {
      await this.permissions.validPermissions(resourceId, [action], this.cls.get('accessTokenId'));
      return true;
    } catch (error) {
      if (
        error instanceof CustomHttpException &&
        error.code === HttpErrorCode.RESTRICTED_RESOURCE
      ) {
        return false;
      }
      throw error;
    }
  }

  private async assertRecordAccess(
    tableId: string,
    action: 'record|read' | 'record|update',
    fieldIds: readonly string[]
  ): Promise<void> {
    await this.cls.runWith({ ...this.cls.get() }, async () => {
      const { baseId } = await this.permissions.getUpperIdByTableId(tableId);
      const boundBase = this.cls.get('tempAuthBaseId');
      if ((boundBase && boundBase !== baseId) || !(await this.hasPermission(tableId, action))) {
        throw new CustomHttpException(
          'Insufficient record permissions for integrity repair',
          HttpErrorCode.RESTRICTED_RESOURCE,
          { localization: { i18nKey: 'httpErrors.permission.notAllowedOperation' } }
        );
      }
      if (!this.recordAuthority) return;
      const actorId = ActorId.create(this.cls.get('user.id'));
      if (actorId.isErr()) throwV2Error(actorId.error, HttpStatus.UNAUTHORIZED);
      const allowed = await this.recordAuthority.canAccessAllRecordsForRepair(
        baseId,
        tableId,
        actorId.value,
        action,
        fieldIds
      );
      if (allowed.isErr()) throwV2Error(allowed.error, HttpStatus.INTERNAL_SERVER_ERROR);
      if (!allowed.value) {
        throw new CustomHttpException(
          'Integrity repair requires unrestricted record access for the affected fields',
          HttpErrorCode.RESTRICTED_RESOURCE,
          { localization: { i18nKey: 'httpErrors.permission.deniedByEnabledAuthorityMatrix' } }
        );
      }
    });
  }
}
