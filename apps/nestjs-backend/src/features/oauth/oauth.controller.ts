import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { HttpErrorCode } from '@teable/core';
import {
  IUpdateAuthorizedNotificationsRo,
  OAuthCreateRo,
  OAuthUpdateRo,
  oauthCreateRoSchema,
  oauthUpdateRoSchema,
  updateAuthorizedNotificationsRoSchema,
} from '@teable/openapi';
import type {
  AuthorizedVo,
  GenerateOAuthSecretVo,
  OAuthCreateVo,
  OAuthGetListVo,
  OAuthGetVo,
} from '@teable/openapi';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import { ZodValidationPipe } from '../../zod.validation.pipe';
import { TokenAccess } from '../auth/decorators/token.decorator';
import { CookieSessionGuard } from '../auth/mobile-auth/cookie-session.guard';
import { OAuthService } from './oauth.service';

@Controller('/api/oauth/client')
export class OAuthController {
  constructor(
    private readonly oauthService: OAuthService,
    private readonly cls: ClsService<IClsStore>
  ) {}

  @Get(':clientId')
  async getOAuth(@Param('clientId') clientId: string): Promise<OAuthGetVo> {
    return this.oauthService.getOAuth(clientId);
  }

  @Get()
  async getOAuthList(): Promise<OAuthGetListVo> {
    return this.oauthService.getOAuthList();
  }

  @Post()
  @UseGuards(CookieSessionGuard)
  async createOAuth(
    @Body(new ZodValidationPipe(oauthCreateRoSchema)) oauthCreateRo: OAuthCreateRo
  ): Promise<OAuthCreateVo> {
    return this.oauthService.createOAuth(oauthCreateRo);
  }

  @Put(':clientId')
  @UseGuards(CookieSessionGuard)
  async updateOAuth(
    @Param('clientId') clientId: string,
    @Body(new ZodValidationPipe(oauthUpdateRoSchema)) oauthUpdateRo: OAuthUpdateRo
  ): Promise<OAuthCreateVo> {
    return this.oauthService.updateOAuth(clientId, oauthUpdateRo);
  }

  @Delete(':clientId')
  @UseGuards(CookieSessionGuard)
  async deleteOAuth(@Param('clientId') clientId: string): Promise<void> {
    return this.oauthService.deleteOAuth(clientId);
  }

  @Post(':clientId/secret')
  @UseGuards(CookieSessionGuard)
  async generateOAuthSecret(@Param('clientId') clientId: string): Promise<GenerateOAuthSecretVo> {
    return this.oauthService.generateSecret(clientId);
  }

  @Delete(':clientId/secret/:secretId')
  @UseGuards(CookieSessionGuard)
  async deleteOAuthSecret(
    @Param('clientId') clientId: string,
    @Param('secretId') secretId: string
  ): Promise<void> {
    return this.oauthService.deleteSecret(clientId, secretId);
  }

  @Post(':clientId/revoke-access')
  @HttpCode(200)
  @UseGuards(CookieSessionGuard)
  async revokeAccess(@Param('clientId') clientId: string) {
    return this.oauthService.revokeAccess(clientId);
  }

  @Post(':clientId/revoke-token')
  @HttpCode(200)
  @UseGuards(CookieSessionGuard)
  async revokeToken(@Param('clientId') clientId: string) {
    return this.oauthService.revokeToken(clientId);
  }

  @Get(':clientId/revoke-token')
  @TokenAccess()
  async revokeTokenGet(@Param('clientId') clientId: string) {
    const accessTokenId = this.cls.get('accessTokenId');
    if (!accessTokenId) {
      const message = 'only access token request can use this endpoint';
      throw new CustomHttpException(message, HttpErrorCode.VALIDATION_ERROR);
    }
    return this.oauthService.revokeOwnToken(clientId, accessTokenId);
  }

  @Get('authorized/list')
  async getAuthorizedList(): Promise<AuthorizedVo[]> {
    return this.oauthService.getAuthorizedList();
  }

  @Patch(':clientId/authorized/notifications')
  @UseGuards(CookieSessionGuard)
  async updateAuthorizedNotifications(
    @Param('clientId') clientId: string,
    @Body(new ZodValidationPipe(updateAuthorizedNotificationsRoSchema))
    ro: IUpdateAuthorizedNotificationsRo
  ): Promise<void> {
    return this.oauthService.updateAuthorizedNotifications(clientId, ro.muted);
  }
}
