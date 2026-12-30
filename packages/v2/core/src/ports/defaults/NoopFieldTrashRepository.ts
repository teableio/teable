import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import { domainError, type DomainError } from '../../domain/shared/DomainError';
import type { IExecutionContext } from '../ExecutionContext';
import type {
  FieldTrashIdentity,
  FieldTrashLaterDelete,
  FieldTrashRecordValues,
  FieldTrashRestored,
  FieldTrashRestoreStep,
  FieldTrashSnapshot,
  IFieldTrashRepository,
} from '../FieldTrashRepository';

export class NoopFieldTrashRepository implements IFieldTrashRepository {
  async getFieldTrash(
    _context: IExecutionContext,
    _tableId: string,
    _trashId: string
  ): Promise<Result<FieldTrashSnapshot, DomainError>> {
    return err(
      domainError.unexpected({
        message: 'FieldTrashRepository is not configured',
        code: 'restore_field_stream.repository_not_configured',
      })
    );
  }

  async getFieldTrashSnapshotText(
    _context: IExecutionContext,
    _tableId: string,
    _trashId: string
  ): Promise<Result<string, DomainError>> {
    return err(
      domainError.unexpected({
        message: 'FieldTrashRepository is not configured',
        code: 'restore_field_stream.repository_not_configured',
      })
    );
  }

  async getFieldTrashRecordValues(
    _context: IExecutionContext,
    _tableId: string,
    _trashId: string,
    _fieldId: string
  ): Promise<Result<FieldTrashRecordValues, DomainError>> {
    return err(
      domainError.unexpected({
        message: 'FieldTrashRepository is not configured',
        code: 'restore_field_stream.repository_not_configured',
      })
    );
  }

  async getFieldTrashLaterDeletes(
    _context: IExecutionContext,
    _tableId: string,
    _trashId: string
  ): Promise<Result<ReadonlyMap<string, FieldTrashLaterDelete>, DomainError>> {
    return err(
      domainError.unexpected({
        message: 'FieldTrashRepository is not configured',
        code: 'restore_field_stream.repository_not_configured',
      })
    );
  }

  async getFieldTrashRestoredFields(
    _context: IExecutionContext,
    _tableId: string,
    _trashId: string
  ): Promise<Result<ReadonlyMap<string, FieldTrashRestored>, DomainError>> {
    return err(
      domainError.unexpected({
        message: 'FieldTrashRepository is not configured',
        code: 'restore_field_stream.repository_not_configured',
      })
    );
  }

  async markFieldTrashFieldRestored(
    _context: IExecutionContext,
    _tableId: string,
    _trashId: string,
    _fieldId: string,
    _step: FieldTrashRestoreStep,
    _laterTrashIds: ReadonlyArray<string>
  ): Promise<Result<void, DomainError>> {
    return err(
      domainError.unexpected({
        message: 'FieldTrashRepository is not configured',
        code: 'restore_field_stream.repository_not_configured',
      })
    );
  }

  async checkFieldTrashRecordValues(
    _context: IExecutionContext,
    _tableId: string,
    _trashId: string
  ): Promise<Result<void, DomainError>> {
    return err(
      domainError.unexpected({
        message: 'FieldTrashRepository is not configured',
        code: 'restore_field_stream.repository_not_configured',
      })
    );
  }

  async deleteFieldTrashIfCurrent(
    _context: IExecutionContext,
    _identity: FieldTrashIdentity,
    _restoredFieldIds: ReadonlyArray<string>
  ): Promise<Result<void, DomainError>> {
    return err(
      domainError.unexpected({
        message: 'FieldTrashRepository is not configured',
        code: 'restore_field_stream.repository_not_configured',
      })
    );
  }

  async noteDeletedFields(): Promise<Result<undefined, DomainError>> {
    // Without a trash nothing is restored from it.
    return ok(undefined);
  }

  async deleteFieldTrash(
    _context: IExecutionContext,
    _tableId: string,
    _trashId: string
  ): Promise<Result<void, DomainError>> {
    return err(
      domainError.unexpected({
        message: 'FieldTrashRepository is not configured',
        code: 'restore_field_stream.repository_not_configured',
      })
    );
  }
}
