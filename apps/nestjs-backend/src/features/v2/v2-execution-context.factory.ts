import { Injectable, HttpException, HttpStatus } from '@nestjs/common';
import {
  ActorId,
  startOperationAttribution,
  v2CoreTokens,
  type FormulaSourceBudget,
  type IExecutionContext,
  type ITracer,
  type TableDataSafetyLimitConfig,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { ClsService } from 'nestjs-cls';
import { I18nContext, I18nService } from 'nestjs-i18n';

import type { IClsStore } from '../../types/cls';
import type { I18nTranslations } from '../../types/i18n.generated';
import { V2ContainerService } from './v2-container.service';
import { getTableDeletePreviewAuthorization } from './v2-delete-preview-resource-authorization';

const appendWorkflowAttributes = (
  attributes: Record<string, string | boolean>,
  workflow: IClsStore['workflowContext']
): void => {
  if (!workflow?.workflowId) return;
  for (const key of ['workflowId', 'runId', 'actionId', 'workflowName', 'triggeredBy'] as const) {
    const value = workflow[key];
    if (typeof value === 'string') attributes[`automation.${key}`] = value;
  }
};

const AUDIT_ORIGIN_MAX_SHORT = 128;
const AUDIT_ORIGIN_MAX_USER_AGENT = 1024;
const AUDIT_ORIGIN_MAX_REFERER = 2048;

// JSONB rejects NUL and lone UTF-16 surrogates; drop C0 controls and DEL from
// header-derived values too.
const toWellFormedOriginString = (value: string): string => {
  const candidate = value as string & { toWellFormed?: () => string };
  return typeof candidate.toWellFormed === 'function' ? candidate.toWellFormed() : value;
};

const capOriginString = (value: string, max: number): string => {
  let result = '';
  for (const character of toWellFormedOriginString(value)) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) continue;
    if (result.length + character.length > max) break;
    result += character;
  }
  return result;
};

const sanitizeOriginReferer = (value: string): string | undefined => {
  const capped = capOriginString(value, AUDIT_ORIGIN_MAX_REFERER);
  let url: URL;
  try {
    url = new URL(capped);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  // Drop credentials, query and fragment; a share id in the path is the access
  // token for the share, so it is redacted rather than journaled.
  if (url.pathname.startsWith('/share/')) return `${url.origin}/share/[redacted]`;
  return `${url.origin}${url.pathname}`.slice(0, AUDIT_ORIGIN_MAX_REFERER);
};

/**
 * Bounded origin snapshot for the receipt-driven `table.create` audit. An import
 * publishes its table from a durable receipt after the request context is gone,
 * so the same audit origin the request would have stored is frozen into the
 * attribution. Keep this allowlist in sync with the `audit_log.origin` contract.
 */
const auditOriginSnapshot = (
  origin: IClsStore['origin'] | undefined
): Record<string, unknown> | undefined => {
  if (!origin) return undefined;
  const snapshot: Record<string, unknown> = {
    ip: capOriginString(origin.ip, AUDIT_ORIGIN_MAX_SHORT),
    byApi: origin.byApi,
  };
  if (origin.userAgent !== undefined) {
    snapshot.userAgent = capOriginString(origin.userAgent, AUDIT_ORIGIN_MAX_USER_AGENT);
  }
  if (origin.referer !== undefined) {
    const referer = sanitizeOriginReferer(origin.referer);
    if (referer !== undefined) snapshot.referer = referer;
  }
  if (origin.method !== undefined) {
    snapshot.method = capOriginString(origin.method, 16);
  }
  if (origin.path !== undefined) {
    snapshot.path = capOriginString(origin.path, AUDIT_ORIGIN_MAX_REFERER);
  }
  if (origin.via !== undefined) snapshot.via = origin.via;
  if (origin.client !== undefined) {
    snapshot.client = capOriginString(origin.client, AUDIT_ORIGIN_MAX_SHORT);
  }
  return snapshot;
};

/**
 * Factory for creating V2 execution contexts with proper tracer and requestId injection.
 * Centralizes the context creation logic to ensure consistent tracing across all V2 operations.
 */
@Injectable()
export class V2ExecutionContextFactory {
  constructor(
    private readonly v2ContainerService: V2ContainerService,
    private readonly cls: ClsService<IClsStore>,
    private readonly i18n: I18nService<I18nTranslations>
  ) {}

  requireActorId(): ActorId {
    const userId = this.cls.get('user.id');
    if (!userId) {
      throw new HttpException('User not authenticated', HttpStatus.UNAUTHORIZED);
    }

    const actorIdResult = ActorId.create(userId);
    if (actorIdResult.isErr()) {
      throw new HttpException(actorIdResult.error.message, HttpStatus.INTERNAL_SERVER_ERROR);
    }
    return actorIdResult.value;
  }

  /**
   * Creates a complete execution context with actorId, tracer, and requestId.
   * Request abort signals are opt-in for streaming endpoints so synchronous
   * REST mutations remain atomic even if the client disconnects mid-request.
   * @throws HttpException if user.id is not available or ActorId creation fails
   */
  async createContext(
    container?: DependencyContainer,
    options?: { useRequestAbortSignal?: boolean; captureAuditOrigin?: boolean }
  ): Promise<IExecutionContext> {
    container ??= await this.v2ContainerService.getContainer();
    const tracer = container.resolve<ITracer>(v2CoreTokens.tracer);
    const tableLimits = container.isRegistered(v2CoreTokens.tableDataSafetyLimits)
      ? container.resolve<TableDataSafetyLimitConfig>(v2CoreTokens.tableDataSafetyLimits)
      : undefined;
    const formulaSourceBudget = container.resolve<FormulaSourceBudget>(
      v2CoreTokens.formulaSourceBudget
    );

    const actorId = this.requireActorId();

    const userName = this.cls.get('user.name');
    const userEmail = this.cls.get('user.email');

    // Use CLS ID as requestId for ShareDB src matching (consistent with V1 batch.service)
    // This ensures the client that initiated the request can identify its own ops
    const requestId = this.cls.getId();

    // Get windowId from CLS for undo/redo tracking
    const windowId = this.cls.get('windowId');
    const scheduleBackgroundTask = this.cls.get('scheduleV2BackgroundTask');
    const requestAbortSignal = options?.useRequestAbortSignal
      ? this.cls.get('requestAbortSignal')
      : undefined;
    const permissions = this.cls.get('permissions');
    const allowSelectOptionAutoCreate = Array.isArray(permissions)
      ? permissions.includes('field|update')
      : undefined;
    const audit = this.cls.get('audit');
    const origin = this.cls.get('origin');
    const attributes: Record<string, string | boolean> = {};
    // Explicit public provenance allowlist; never copy CLS, headers or request data.
    if (origin?.via) attributes['origin.via'] = origin.via;
    if (typeof origin?.byApi === 'boolean') attributes['origin.byApi'] = origin.byApi;
    if (origin?.client) attributes['origin.client'] = origin.client;
    // The import's creation audit is written by the durable receipt consumer,
    // outside this request; freeze the bounded origin it must store. Callers
    // that can create a table from an import opt in explicitly.
    if (options?.captureAuditOrigin) {
      const snapshot = auditOriginSnapshot(origin);
      if (snapshot) attributes['audit.origin'] = JSON.stringify(snapshot);
    }
    const appId = this.cls.get('appId');
    if (appId) attributes.appId = appId;
    appendWorkflowAttributes(attributes, this.cls.get('workflowContext'));
    const t: NonNullable<IExecutionContext['$t']> = (key, options) =>
      this.i18n.t(`table.${key}` as never, {
        args: options,
        lang: I18nContext.current()?.lang ?? 'en',
      }) as string;

    const context: IExecutionContext = {
      actorId,
      initiator: this.cls.get('recordInitiator'),
      // A v2 command outside any audit operation is its own entry and starts one.
      operationAttribution: audit
        ? {
            operationId: audit.operationId,
            occurredAt: audit.occurredAt,
            ...(audit.rootAction ? { action: audit.rootAction } : {}),
            attributes: Object.freeze(attributes),
          }
        : startOperationAttribution({ attributes: Object.freeze(attributes) }),
      ...(requestAbortSignal ? { abortSignal: requestAbortSignal } : {}),
      tracer,
      requestId,
      windowId,
      scheduleBackgroundTask,
      config: {
        formulaSourceBudget,
        ...(tableLimits ? { tableLimits } : {}),
        ...(allowSelectOptionAutoCreate !== undefined ? { allowSelectOptionAutoCreate } : {}),
      },
      $t: t,
    };

    const deletionAuthorization = getTableDeletePreviewAuthorization(container);
    const readableIds =
      deletionAuthorization?.readableDeletionFieldIds?.bind(deletionAuthorization);
    if (readableIds) {
      context.visibleDeletionReferenceNames = async (fields) => {
        const owners = new Map<string, ReadonlySet<string>>();
        const names: string[] = [];
        for (const field of fields) {
          let visible = owners.get(field.tableId);
          if (!visible) {
            visible = await readableIds(context, field.tableId);
            owners.set(field.tableId, visible);
          }
          if (visible.has(field.id)) names.push(field.name);
        }
        return names;
      };
    }
    return {
      ...context,
      actorName: userName,
      actorEmail: userEmail,
    } as IExecutionContext;
  }
}
