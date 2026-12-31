import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';

/** Complete import-event snapshots, retained outside the JavaScript heap until commit. */
export interface IImportEventSpool {
  /** What it takes up by now. */
  readonly byteLength: number;
  append(events: ReadonlyArray<IDomainEvent>): Promise<Result<void, DomainError>>;
  read(): AsyncIterable<Result<ReadonlyArray<IDomainEvent>, DomainError>>;
  dispose(): Promise<void>;
}

export interface IImportEventSpoolFactory {
  /**
   * How much one operation may leave in spools for its background handlers while it goes on. When
   * it is more, they hear of the oldest changes before the operation writes its next ones.
   */
  readonly waitingByteLimit: number;
  create(): Promise<Result<IImportEventSpool, DomainError>>;
}
