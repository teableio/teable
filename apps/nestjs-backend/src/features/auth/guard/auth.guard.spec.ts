/* eslint-disable @typescript-eslint/naming-convention -- span attribute keys and HTTP header names. */
import type { AddressInfo } from 'node:net';
import type { CanActivate, INestApplication } from '@nestjs/common';
import { Controller, ForbiddenException, Get, Injectable, Logger } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { ANONYMOUS_USER_ID } from '@teable/core';
import type { NextFunction, Request, Response } from 'express';
import { ClsModule, ClsService } from 'nestjs-cls';
import passport, { Strategy } from 'passport';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RouteTracingInterceptor } from '../../../tracing/route-tracing.interceptor';
import type { IClsStore } from '../../../types/cls';
import { AllowAnonymous } from '../decorators/allow-anonymous.decorator';
import { Public } from '../decorators/public.decorator';
import {
  ACCESS_TOKEN_STRATEGY_NAME,
  ANONYMOUS_STRATEGY_NAME,
  JWT_TOKEN_STRATEGY_NAME,
} from '../strategies/constant';
import { AuthGuard } from './auth.guard';

const callerId = 'usrTraceCaller';
const userAttribute = 'teable.user.id';

/** Stands in for PermissionGuard: registered after AuthGuard, it refuses `/denied` routes. */
@Injectable()
class DenyGuard implements CanActivate {
  canActivate(ctx: Parameters<CanActivate['canActivate']>[0]) {
    if (ctx.switchToHttp().getRequest<Request>().path.endsWith('/denied')) {
      throw new ForbiddenException();
    }
    return true;
  }
}

@Controller()
class ProbeController {
  @Get('member/denied')
  memberDenied() {
    return 'unreachable';
  }

  @Get('member/allowed')
  memberAllowed() {
    return 'ok';
  }

  @AllowAnonymous()
  @Get('open/denied')
  openDenied() {
    return 'unreachable';
  }

  @Public()
  @Get('public/denied')
  publicDenied() {
    return 'unreachable';
  }
}

/** Signs in as the user named in `x-user`; without the header the strategy does not apply. */
class HeaderStrategy extends Strategy {
  constructor(private readonly cls: ClsService<IClsStore>) {
    super();
  }

  authenticate(req: Request) {
    const id = req.headers['x-user'];
    if (typeof id !== 'string') return this.fail(401);
    this.cls.set('user.id', id);
    this.success({ id });
  }
}

class AnonymousStrategy extends Strategy {
  constructor(private readonly cls: ClsService<IClsStore>) {
    super();
  }

  authenticate() {
    this.cls.set('user.id', ANONYMOUS_USER_ID);
    this.success({ id: ANONYMOUS_USER_ID });
  }
}

class RejectingStrategy extends Strategy {
  authenticate() {
    this.fail(401);
  }
}

describe('AuthGuard caller attribution', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const strategyNames = [
    'session',
    ACCESS_TOKEN_STRATEGY_NAME,
    JWT_TOKEN_STRATEGY_NAME,
    ANONYMOUS_STRATEGY_NAME,
  ];
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const moduleRef = await Test.createTestingModule({
      imports: [ClsModule.forRoot({ global: true, middleware: { mount: true } })],
      controllers: [ProbeController],
      providers: [
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: DenyGuard },
        { provide: APP_INTERCEPTOR, useClass: RouteTracingInterceptor },
      ],
    }).compile();

    const cls = moduleRef.get<ClsService<IClsStore>>(ClsService);
    passport.use('session', new HeaderStrategy(cls));
    passport.use(ACCESS_TOKEN_STRATEGY_NAME, new RejectingStrategy());
    passport.use(JWT_TOKEN_STRATEGY_NAME, new RejectingStrategy());
    passport.use(ANONYMOUS_STRATEGY_NAME, new AnonymousStrategy(cls));

    app = moduleRef.createNestApplication();
    // The request's SERVER span, which HttpInstrumentation opens in production.
    app.use((_req: Request, res: Response, next: NextFunction) => {
      provider.getTracer('auth-guard-spec').startActiveSpan('request', (span) => {
        res.on('finish', () => span.end());
        next();
      });
    });
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await app?.close();
    strategyNames.forEach((name) => passport.unuse(name));
    await provider.shutdown();
    context.disable();
    vi.restoreAllMocks();
  });

  beforeEach(() => exporter.reset());

  const request = async (path: string, user?: string) => {
    const response = await fetch(`${baseUrl}/${path}`, { headers: user ? { 'x-user': user } : {} });
    await response.text();
    await vi.waitFor(() => expect(exporter.getFinishedSpans()).toHaveLength(1));
    return { status: response.status, attributes: exporter.getFinishedSpans()[0].attributes };
  };

  it('names the signed-in caller on a request a later guard refuses', async () => {
    const { status, attributes } = await request('member/denied', callerId);

    expect(status).toBe(403);
    expect(attributes[userAttribute]).toBe(callerId);
    // The interceptor never ran, so the guard is what named the caller.
    expect(attributes).not.toHaveProperty('teable.route.full');
  });

  it('names an anonymous caller the way the interceptor does', async () => {
    const { status, attributes } = await request('open/denied');

    expect(status).toBe(403);
    expect(attributes[userAttribute]).toBe(ANONYMOUS_USER_ID);
  });

  it('leaves the span of an unauthenticated request without a caller', async () => {
    const { status, attributes } = await request('member/allowed');

    expect(status).toBe(401);
    expect(attributes).not.toHaveProperty(userAttribute);
  });

  it('does not name a caller on a public route, which authenticates nobody', async () => {
    const { status, attributes } = await request('public/denied', callerId);

    expect(status).toBe(403);
    expect(attributes).not.toHaveProperty(userAttribute);
  });

  it('keeps the attributes of an allowed request', async () => {
    const { status, attributes } = await request('member/allowed', callerId);

    expect(status).toBe(200);
    expect(attributes).toMatchObject({
      [userAttribute]: callerId,
      'teable.route.full': 'GET /member/allowed',
    });
  });
});
