import { randomUUID } from 'node:crypto';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import { APP_ROBOT_USER, AUTOMATION_ROBOT_USER, HttpErrorCode, isAnonymous } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { maxSyncRows, type ISyncRecordsRo } from '@teable/openapi';
import { ClsService } from 'nestjs-cls';
import { SECRET_SPECS } from '../../../configs/secrets/secret-specs';
import { CustomHttpException } from '../../../custom.exception';
import type { IClsStore } from '../../../types/cls';
import { isEncryptedSecretValue, SecretValueCodec } from '../../../utils/secret-value-codec';

type IStart = Extract<ISyncRecordsRo, { action: 'start' }>;
type IAppend = Extract<ISyncRecordsRo, { action: 'append' }>;
type IRecords = IStart['records'];

const SESSION_TTL_MS = 60 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 8;
const MAX_BYTES = 16 * 1024 * 1024;

const incomplete = () =>
  new CustomHttpException('Record sync session is incomplete', HttpErrorCode.CONFLICT);

@Injectable()
export class RecordSyncStore implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RecordSyncStore.name);
  private readonly codec = new SecretValueCodec({
    purpose: {
      spec: SECRET_SPECS.storedCredentialEncryptionSecret,
      oldEnvKey: 'BACKEND_STORED_CREDENTIAL_ENCRYPTION_SECRET_OLD',
    },
    hkdfInfo: 'teable:record-sync:part:v1',
    label: 'Record sync part',
  });
  private timer?: NodeJS.Timeout;
  private cleanup?: Promise<void>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cls: ClsService<IClsStore>
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      this.cleanup ??= this.deleteExpired().finally(() => {
        this.cleanup = undefined;
      });
    }, 60_000);
    this.timer.unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.cleanup;
  }

  private async deleteExpired() {
    try {
      await this.prisma.$executeRaw`
        DELETE FROM record_sync_session WHERE id IN (
          SELECT id FROM record_sync_session
          WHERE expires_at <= now() ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
        )
      `;
    } catch (error) {
      this.logger.error('Failed to clean up expired record sync sessions', error);
    }
  }

  private owner(tableId: string) {
    const userId = this.cls.get('user.id');
    if (!userId || isAnonymous(userId)) {
      throw new CustomHttpException(
        'Record sync requires authentication',
        HttpErrorCode.UNAUTHORIZED
      );
    }
    const token = this.cls.get('accessTokenId') ?? null;
    const share = this.cls.get('baseShareId');
    if (userId === AUTOMATION_ROBOT_USER.id || userId === APP_ROBOT_USER.id) {
      const base = this.cls.get('tempAuthBaseId');
      if (!base) {
        throw new CustomHttpException(
          'Missing robot base scope',
          HttpErrorCode.RESTRICTED_RESOURCE
        );
      }
      // Robot identities are shared globally. Keep their quota and credentials local to the base.
      return { tableId, userId: `${userId}:${base}`, accessTokenId: token };
    }
    return { tableId, userId, accessTokenId: share ? JSON.stringify([share, token]) : token };
  }

  private scope(tableId: string, id: string) {
    return { ...this.owner(tableId), id, expiresAt: { gt: new Date() } };
  }

  private encode(records: IRecords, previousBytes: number) {
    const json = JSON.stringify(records);
    const payloadBytes = previousBytes + Buffer.byteLength(json);
    if (payloadBytes > MAX_BYTES) {
      throw new CustomHttpException(
        'Record sync snapshot exceeds 16 MiB',
        HttpErrorCode.PAYLOAD_TOO_LARGE
      );
    }
    return { payload: this.codec.encryptValue(json), payloadBytes };
  }

  async start(tableId: string, input: IStart): Promise<string> {
    const owner = this.owner(tableId);
    const { expectedRows, records, matchFields = [] } = input;
    if (expectedRows > maxSyncRows || records.length > expectedRows) {
      throw new CustomHttpException(
        'Invalid record sync row count',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    const id = randomUUID();
    const { payload, payloadBytes } = this.encode(
      records,
      Buffer.byteLength(JSON.stringify(matchFields))
    );
    await this.prisma.$tx(async (tx) => {
      // Enforce the user-wide quota even when starts race across API replicas or tokens.
      const key = `record-sync:${owner.userId}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      const now = new Date();
      const active = await tx.recordSyncSession.count({
        where: { userId: owner.userId, expiresAt: { gt: now } },
      });
      if (active >= MAX_ACTIVE_SESSIONS) {
        throw new CustomHttpException(
          'Too many active record sync sessions',
          HttpErrorCode.TOO_MANY_REQUESTS
        );
      }
      await tx.recordSyncSession.create({
        data: {
          ...owner,
          id,
          expectedRows,
          matchFields,
          receivedRows: records.length,
          payloadBytes,
          nextPart: 1,
          expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
          parts: { create: { part: 0, payload } },
        },
        select: { id: true },
      });
    });
    return id;
  }

  async append(tableId: string, input: IAppend): Promise<void> {
    const { sessionId, part, records } = input;
    const session = await this.findSession(tableId, sessionId);
    const receivedRows = session.receivedRows + records.length;
    if (part !== session.nextPart || receivedRows > session.expectedRows) {
      throw new CustomHttpException(
        'Unexpected record sync part or row count',
        HttpErrorCode.CONFLICT
      );
    }
    const { payload, payloadBytes } = this.encode(records, session.payloadBytes);
    await this.prisma.$tx(async (tx) => {
      // Only the winner of the compare-and-swap may write this part. A failed insert
      // rolls back the counters, so a reader never observes a completed prefix alone.
      const { count } = await tx.recordSyncSession.updateMany({
        where: { ...this.scope(tableId, sessionId), nextPart: part },
        data: { receivedRows, payloadBytes, nextPart: part + 1 },
      });
      if (!count) {
        throw new CustomHttpException('Record sync session changed', HttpErrorCode.CONFLICT);
      }
      await tx.recordSyncPart.create({
        data: { sessionId, part, payload },
        select: { part: true },
      });
    });
  }

  private async findSession(tableId: string, sessionId: string) {
    const session = await this.prisma.txClient().recordSyncSession.findFirst({
      where: this.scope(tableId, sessionId),
      select: {
        expectedRows: true,
        receivedRows: true,
        nextPart: true,
        payloadBytes: true,
        matchFields: true,
      },
    });
    if (!session) {
      throw new CustomHttpException(
        'Record sync session not found or expired',
        HttpErrorCode.NOT_FOUND
      );
    }
    return session;
  }

  async load(
    tableId: string,
    sessionId: string
  ): Promise<{ records: IRecords; matchFields: string[] }> {
    const session = await this.findSession(tableId, sessionId);
    if (session.receivedRows !== session.expectedRows) throw incomplete();
    // Complete sessions are immutable. Concurrent removal or expiry must never turn
    // an empty result (including a missing part zero) into a valid empty snapshot.
    const parts = await this.prisma.txClient().recordSyncPart.findMany({
      where: { sessionId, session: this.scope(tableId, sessionId) },
      select: { part: true, payload: true },
      orderBy: { part: 'asc' },
    });
    if (parts.length !== session.nextPart) throw incomplete();
    const records: IRecords = [];
    for (const [index, { part, payload }] of parts.entries()) {
      if (part !== index || !isEncryptedSecretValue(payload)) throw incomplete();
      const rows = JSON.parse(this.codec.decryptValueStrict(payload)) as IRecords;
      records.push(...rows);
    }
    if (records.length !== session.expectedRows) throw incomplete();
    return { records, matchFields: session.matchFields };
  }

  // Staging and table data can be on separate databases. Claim the immutable
  // upload before writing and never turn failed cleanup into a retryable write.
  async commit<T>(tableId: string, id: string, apply: () => Promise<T>): Promise<T> {
    const sessions = this.prisma.txClient().recordSyncSession;
    const { count } = await sessions.updateMany({
      where: { ...this.scope(tableId, id), committing: false },
      data: { committing: true },
    });
    if (!count)
      throw new CustomHttpException('Sync session is unavailable', HttpErrorCode.CONFLICT);
    let result: T;
    try {
      result = await apply();
    } catch (error) {
      await sessions.updateMany({ where: { id }, data: { committing: false } });
      throw error;
    }
    try {
      await sessions.deleteMany({ where: { id } });
    } catch (error) {
      this.logger.error('Committed sync session will be removed at expiry', error);
    }
    return result;
  }

  async remove(tableId: string, sessionId: string): Promise<void> {
    const sessions = this.prisma.txClient().recordSyncSession;
    const where = { ...this.owner(tableId), id: sessionId };
    const { count } = await sessions.deleteMany({ where: { ...where, committing: false } });
    if (!count && (await sessions.count({ where }))) {
      throw new CustomHttpException('Sync commit already in progress', HttpErrorCode.CONFLICT);
    }
  }
}
