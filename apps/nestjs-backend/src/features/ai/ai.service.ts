/* eslint-disable sonarjs/no-duplicate-string */
import type { OpenAIProvider } from '@ai-sdk/openai';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { HttpErrorCode } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  IntegrationType,
  LLMProviderType,
  SettingKey,
  Task,
  MODEL_TIER_IDS,
  findDuplicateProviderModel,
  findProviderForModelKey,
  getChatModelTagsFromAbility,
  INSTANCE_PROVIDER_NAME,
  getDefaultModelTier,
  getOfferedTierModelKey,
  isModelTierId,
  normalizeGatewayPricing,
  supportsImageInputForImageGeneration,
} from '@teable/openapi';
import type {
  IAIConfig,
  IAIConfigVo,
  IAiGenerateRo,
  IGatewayApiModel,
  IGetAIConfig,
  IChatModelTierSlots,
  IModelPricing,
  IModelTierCreditRatio,
  IModelTierId,
  GatewayModelTag,
  LLMProvider,
} from '@teable/openapi';
import type { ImageModel, LanguageModel } from 'ai';
import { createGateway, generateText, streamText } from 'ai';
import type { Response } from 'express';
import { ClsService } from 'nestjs-cls';
import { BaseConfig, IBaseConfig } from '../../configs/base.config';
import { CustomHttpException } from '../../custom.exception';
import { PerformanceCacheService } from '../../performance-cache';
import type { IClsStore } from '../../types/cls';
import { getBaseCached } from '../../utils/meta-ancestry-cache';
import { SettingService } from '../setting/setting.service';
import { decryptAiIntegrationConfig } from '../space/ai-integration-secrets';
import { AiGatewayModelsService } from './ai-gateway-models.service';
import {
  aiProviderFetch,
  getAdaptedProviderOptions,
  getTaskModelKey,
  modelProviders,
  setInstanceAiProviderOriginsResolver,
} from './util';

/** Rejects a provider list where a model's `type@model@name` key could name two providers. */
export function assertUniqueProviderModels(llmProviders: LLMProvider[] | undefined): void {
  const duplicate = findDuplicateProviderModel(llmProviders);
  if (!duplicate) return;
  const [first, second] = duplicate.providers;
  throw new CustomHttpException(
    `Model "${duplicate.model}" is listed by both "${first}" and "${second}"; a model may appear in only one provider of a type`,
    HttpErrorCode.VALIDATION_ERROR,
    {
      localization: {
        i18nKey: 'httpErrors.ai.providerModelDuplicated',
        context: { model: duplicate.model, first, second },
      },
    }
  );
}

export type ILanguageModelV2 = Exclude<LanguageModel, string>;
export type IImageModelInstance = Exclude<ImageModel, string>;

export interface IResolvedModelMapping {
  requestedModelKey: string;
  effectiveModelKey: string;
  mapped: boolean;
}

// Gateway model ids match when they are equal after dropping the provider prefix, dots,
// dashes and case, or when they differ only by a trailing date (8+ digits). Equal ids are
// also equal once the date is stripped, so a single key covers both; the first model in
// list order wins, as Array.find did.
const gatewayModelMatchKey = (id: string) =>
  id
    .split('/')
    .pop()!
    .replaceAll('.', '')
    .replaceAll('-', '')
    .toLowerCase()
    .replace(/(?<!\d)\d{8,}$/, '');

const gatewayModelIndexes = new WeakMap<
  readonly IGatewayApiModel[],
  Map<string, IGatewayApiModel>
>();

@Injectable()
export class AiService implements OnModuleInit {
  private readonly logger = new Logger(AiService.name);

  constructor(
    private readonly settingService: SettingService,
    private readonly prismaService: PrismaService,
    @BaseConfig() private readonly baseConfig: IBaseConfig,
    private readonly performanceCacheService: PerformanceCacheService,
    private readonly aiGatewayModelsService: AiGatewayModelsService,
    private readonly cls: ClsService<IClsStore>
  ) {}

  /** The providers the instance admin configured are what `aiProviderFetch` trusts. */
  onModuleInit() {
    setInstanceAiProviderOriginsResolver(async () => {
      const { aiConfig } = await this.settingService.getSetting();
      return [
        ...(aiConfig?.llmProviders ?? []).map(({ baseUrl }) => baseUrl),
        aiConfig?.aiGatewayBaseUrl,
      ];
    });
  }

  public parseModelKey(modelKey: string) {
    const [type, model, name] = modelKey.split('@');
    return { type, model, name };
  }

  /**
   * Check if modelKey is an AI Gateway model
   * Format: aiGateway@<modelId>@teable
   */
  public isGatewayModel(modelKey: string): boolean {
    const { type } = this.parseModelKey(modelKey);
    return type?.toLowerCase() === LLMProviderType.AI_GATEWAY.toLowerCase();
  }

  private modelConfigHasRates(provider: LLMProvider, model: string): boolean {
    const config = provider.modelConfigs?.[model];
    return Boolean(
      config?.pricing?.input ||
      config?.pricing?.output ||
      config?.pricing?.image ||
      config?.inputRate != null ||
      config?.outputRate != null ||
      config?.imageRate != null
    );
  }

  /**
   * Whether the API key behind this model belongs to the platform rather than
   * the customer: Cloud instance models. Self-hosted instance models run on
   * the admin's own keys.
   */
  public isPlatformManagedModel(modelKey: string, llmProviders: LLMProvider[] = []): boolean {
    return this.baseConfig.isCloud && this.isInstanceAIModelByConfig(modelKey, llmProviders);
  }

  public isInstanceAIModelByConfig(modelKey: string, llmProviders: LLMProvider[] = []): boolean {
    const { type, model, name } = this.parseModelKey(modelKey);
    if (!type || !model || !name) return false;
    if (this.isGatewayModel(modelKey)) return true;

    const provider = findProviderForModelKey(llmProviders, modelKey);
    if (provider) return Boolean(provider.isInstance);

    return this.checkInstanceAIModel(modelKey);
  }

  /**
   * Build a gateway modelKey from a gateway model ID
   * @param modelId Gateway model ID (e.g., "anthropic/claude-sonnet-4")
   */
  public buildGatewayModelKey(modelId: string): string {
    return `${LLMProviderType.AI_GATEWAY}@${modelId}@${INSTANCE_PROVIDER_NAME}`;
  }

  private validateMappedTargetModel(modelKey: string, llmProviders: LLMProvider[]): void {
    const { type, model, name } = this.parseModelKey(modelKey);
    if (
      !type ||
      !model ||
      !name ||
      type.toLowerCase() === LLMProviderType.AI_GATEWAY.toLowerCase()
    ) {
      throw new CustomHttpException(
        'AI model mapping target must be an instance custom provider model',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.ai.providerConfigurationNotSet',
          },
        }
      );
    }

    const provider = findProviderForModelKey(llmProviders, modelKey);
    if (!provider?.isInstance) {
      throw new CustomHttpException(
        'AI model mapping target provider is not configured as an instance provider',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.ai.providerConfigurationNotSet',
          },
        }
      );
    }
    if (!this.modelConfigHasRates(provider, model)) {
      throw new CustomHttpException(
        'AI model mapping target pricing is not configured',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.ai.providerConfigurationNotSet',
          },
        }
      );
    }
  }

  /**
   * The enabled mapping that reroutes a gateway model to an admin custom model. Mappings are
   * routing config that never leaves the backend; clients only see their effect (the model
   * served, the price billed).
   */
  private findModelMapping(modelKey: string, aiConfig: IAIConfig | null | undefined) {
    return aiConfig?.modelMappings?.find(
      (item) => item.enabled !== false && item.sourceModelKey === modelKey
    );
  }

  public resolveModelMapping(
    modelKey: string,
    llmProviders: LLMProvider[] = [],
    aiConfig?: IAIConfig | null
  ): IResolvedModelMapping {
    if (!this.baseConfig.isCloud || !this.isGatewayModel(modelKey)) {
      return { requestedModelKey: modelKey, effectiveModelKey: modelKey, mapped: false };
    }

    const mapping = this.findModelMapping(modelKey, aiConfig);
    if (!mapping) {
      return { requestedModelKey: modelKey, effectiveModelKey: modelKey, mapped: false };
    }

    if (mapping.targetModelKey === modelKey) {
      throw new CustomHttpException(
        'AI model mapping target cannot be the same as source',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.ai.providerConfigurationNotSet',
          },
        }
      );
    }
    this.validateMappedTargetModel(mapping.targetModelKey, llmProviders);
    return { requestedModelKey: modelKey, effectiveModelKey: mapping.targetModelKey, mapped: true };
  }

  public async resolveEffectiveModelKey(
    modelKey: string,
    llmProviders: LLMProvider[] = []
  ): Promise<IResolvedModelMapping> {
    if (!this.baseConfig.isCloud || !this.isGatewayModel(modelKey)) {
      return { requestedModelKey: modelKey, effectiveModelKey: modelKey, mapped: false };
    }

    const { aiConfig } = await this.settingService.getSetting([SettingKey.AI_CONFIG]);
    return this.resolveModelMapping(modelKey, llmProviders, aiConfig);
  }

  /**
   * Chat clients send either a full model key or a user-facing tier id. A tier
   * resolves to the model the admin mapped it to at call time, so remapping a
   * tier takes effect on every chat that picked it. An unset or hidden tier
   * resolves to nothing and callers fall back to the default chat model.
   */
  resolveModelSelectionByConfig(
    selection: string | undefined,
    chatModel: IChatModelTierSlots | null | undefined
  ): { modelKey?: string; modelTier?: IModelTierId } {
    if (!selection) return {};
    if (!isModelTierId(selection)) return { modelKey: selection };
    const modelKey = getOfferedTierModelKey(chatModel, selection);
    if (!modelKey) {
      this.logger.warn(`[Model Tier] "${selection}" is not offered, using the default chat model`);
      return {};
    }
    return { modelKey, modelTier: selection };
  }

  /** Tiers are instance-level admin config, so only a tier id needs the setting read. */
  async resolveModelSelection(
    selection: string | undefined
  ): Promise<{ modelKey?: string; modelTier?: IModelTierId }> {
    if (!isModelTierId(selection)) return this.resolveModelSelectionByConfig(selection, undefined);
    const { aiConfig } = await this.settingService.getSetting([SettingKey.AI_CONFIG]);
    return this.resolveModelSelectionByConfig(selection, aiConfig?.chatModel);
  }

  /**
   * Parse owner/provider from gateway model ID
   * @param modelId Gateway model ID (e.g., "anthropic/claude-sonnet-4" -> "anthropic")
   */
  private parseOwnerFromModelId(modelId: string): string | undefined {
    const parts = modelId.split('/');
    return parts.length > 1 ? parts[0].toLowerCase() : undefined;
  }

  // modelKey-> type@model@name
  async getModelConfig(modelKey: string, llmProviders: LLMProvider[] = []) {
    const { effectiveModelKey } = await this.resolveEffectiveModelKey(modelKey, llmProviders);
    const { type, model } = this.parseModelKey(effectiveModelKey);

    // Special handling for AI Gateway models
    if (this.isGatewayModel(effectiveModelKey)) {
      const { aiConfig } = await this.settingService.getSetting([SettingKey.AI_CONFIG]);

      if (!aiConfig?.aiGatewayApiKey) {
        throw new CustomHttpException(
          'AI Gateway API key is not configured',
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.ai.gatewayApiKeyNotSet',
            },
          }
        );
      }

      return {
        type: LLMProviderType.AI_GATEWAY,
        model, // This is the gateway modelId (e.g., "anthropic/claude-sonnet-4")
        baseUrl: aiConfig.aiGatewayBaseUrl || undefined,
        apiKey: aiConfig.aiGatewayApiKey,
      };
    }

    // Standard provider lookup: the provider of that type and name that lists the model.
    const providerConfig = findProviderForModelKey(llmProviders, effectiveModelKey);

    if (!providerConfig) {
      throw new CustomHttpException(
        'AI provider configuration is not set',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.ai.providerConfigurationNotSet',
          },
        }
      );
    }

    const { baseUrl, apiKey } = providerConfig;

    return {
      type,
      model,
      baseUrl,
      apiKey,
    };
  }

  async getModelInstance(
    modelKey: string,
    llmProviders: LLMProvider[],
    isImageGeneration: true
  ): Promise<IImageModelInstance>;
  async getModelInstance(
    modelKey: string,
    llmProviders?: LLMProvider[],
    isImageGeneration?: false
  ): Promise<ILanguageModelV2>;
  async getModelInstance(
    modelKey: string,
    llmProviders: LLMProvider[] = [],
    isImageGeneration = false
  ): Promise<ILanguageModelV2 | ImageModel> {
    const { type, model, baseUrl, apiKey } = await this.getModelConfig(modelKey, llmProviders);

    // For AI Gateway models, use official gateway provider from AI SDK
    // See: https://ai-sdk.dev/providers/ai-sdk-providers/ai-gateway
    // baseUrl is optional - SDK uses its default if not provided
    if (type === LLMProviderType.AI_GATEWAY) {
      if (!apiKey) {
        throw new CustomHttpException(
          'AI configuration is not set',
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.ai.configurationNotSet',
            },
          }
        );
      }
      const gatewayProvider = createGateway({
        apiKey,
        ...(baseUrl && { baseURL: baseUrl }),
        fetch: aiProviderFetch,
      });
      // Return appropriate model type based on isImageGeneration flag
      // Image models (e.g., bfl/flux-pro) use gatewayProvider.imageModel()
      // Language models (including Gemini image via generateText) use gatewayProvider()
      return isImageGeneration ? gatewayProvider.imageModel(model) : gatewayProvider(model);
    }

    // For standard providers, both baseUrl and apiKey are required
    if (!baseUrl || !apiKey) {
      throw new CustomHttpException('AI configuration is not set', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.ai.configurationNotSet',
        },
      });
    }

    const effectiveType = type;
    const effectiveModel = model;

    const provider = Object.entries(modelProviders).find(
      ([key]) => effectiveType.toLowerCase() === key.toLowerCase()
    )?.[1];

    if (!provider) {
      throw new CustomHttpException(
        `Unsupported AI provider: ${effectiveType}`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.ai.unsupportedProvider',
            context: {
              type: effectiveType,
            },
          },
        }
      );
    }

    const providerOptions = getAdaptedProviderOptions(effectiveType as LLMProviderType, {
      name: effectiveModel,
      baseURL: baseUrl,
      apiKey,
    });
    const modelProvider = provider(providerOptions as never) as OpenAIProvider;

    // `imageModel` is the entry every provider has; `.image` is an alias only some SDKs add.
    return isImageGeneration
      ? modelProvider.imageModel(effectiveModel)
      : modelProvider(effectiveModel);
  }

  /** Callers already holding a spaceId should use getAIConfigBySpaceId and skip this lookup. */
  async getAIConfig(baseId: string) {
    return this.getAIConfigBySpaceId(await this.getSpaceIdByBaseId(baseId));
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  async getMergedAIConfig(
    scope: { baseId: string } | { spaceId: string },
    aiConfig: IAIConfigVo | null | undefined
  ): Promise<IAIConfig> {
    const spaceId =
      'spaceId' in scope ? scope.spaceId : await this.getSpaceIdByBaseId(scope.baseId);
    const aiIntegration = await this.prismaService.integration.findFirst({
      where: { resourceId: spaceId, type: IntegrationType.AI, enable: true },
    });

    const aiIntegrationConfig = aiIntegration?.config
      ? decryptAiIntegrationConfig(
          JSON.parse(aiIntegration.config),
          `integration:${aiIntegration.id}`
        )
      : null;
    const hasInstanceAIConfig =
      aiConfig &&
      (aiConfig.enable ||
        aiConfig.chatModel?.lg ||
        aiConfig.llmProviders?.length > 0 ||
        aiConfig.aiGatewayApiKey);
    if (!aiIntegrationConfig && !hasInstanceAIConfig) {
      throw new CustomHttpException('AI configuration is not set', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.ai.configurationNotSet',
        },
      });
    }

    let config: IAIConfig;

    if (!aiIntegrationConfig) {
      const lg = aiConfig?.chatModel?.lg;
      const sm = aiConfig?.chatModel?.sm;
      const md = aiConfig?.chatModel?.md;
      const ability = aiConfig?.chatModel?.ability;
      const { xl, hiddenTiers, defaultTier } = aiConfig?.chatModel ?? {};

      config = {
        ...aiConfig,
        llmProviders: (aiConfig?.llmProviders ?? []).map((provider) => ({
          ...provider,
          isInstance: true,
        })),
        chatModel: {
          xl,
          sm: sm || lg,
          md: md || lg,
          lg: lg,
          ability,
          hiddenTiers,
          defaultTier,
        },
      } as IAIConfig;
    } else if (
      !aiConfig?.chatModel?.lg ||
      (!this.isGatewayModel(aiConfig.chatModel.lg) &&
        !this.findModelInProviders(aiConfig.chatModel.lg, aiConfig.llmProviders ?? []))
    ) {
      const llmProviders = aiIntegrationConfig.llmProviders ?? [];
      const modelKey = this.findFirstModelKey(llmProviders);
      // Replace the whole default so deleted Admin tiers cannot block Space-only chat.
      config = {
        ...aiIntegrationConfig,
        llmProviders,
        chatModel: { lg: modelKey, md: modelKey, sm: modelKey, fromSpaceModels: true },
      };
    } else {
      const lg = aiConfig.chatModel.lg;
      const sm = aiConfig.chatModel.sm;
      const md = aiConfig.chatModel.md;
      const ability = aiConfig.chatModel.ability;
      const { xl, hiddenTiers, defaultTier } = aiConfig.chatModel;
      config = {
        ...aiIntegrationConfig,
        // Include gateway models from admin config (space config doesn't have gateway models)
        gatewayModels: aiConfig.gatewayModels,
        llmProviders: [
          ...(aiIntegrationConfig.llmProviders ?? []),
          ...(aiConfig.llmProviders ?? []).map((provider) => ({
            ...provider,
            isInstance: true,
          })),
        ],
        chatModel: {
          xl,
          sm: sm || lg,
          md: md || lg,
          lg: lg,
          ability,
          hiddenTiers,
          defaultTier,
        },
      } as IAIConfig;
    }

    return config;
  }

  async getAIConfigBySpaceId(spaceId: string) {
    const { aiConfig } = await this.settingService.getSetting();
    let config = await this.getMergedAIConfig({ spaceId }, aiConfig);
    const tierCreditRatio = this.getChatTierCreditRatio(
      config.chatModel,
      config.llmProviders,
      aiConfig
    );
    if (tierCreditRatio) {
      config = { ...config, chatModel: { ...config.chatModel, tierCreditRatio } } as IAIConfig;
    }

    // Fetch tags for the lg chat model and include in response
    const lgModelKey = config.chatModel?.lg;
    if (lgModelKey) {
      try {
        const tags = await this.getModelTags(lgModelKey, config.llmProviders);
        if (tags.length > 0) {
          // Add tags to chatModel response (IGetAIConfig extends IAIConfig with tags)
          return {
            ...config,
            chatModel: {
              ...config.chatModel,
              tags,
            },
          } as IGetAIConfig;
        }
      } catch (error) {
        this.logger.warn(`[getAIConfig] Failed to get tags for chat model ${lgModelKey}: ${error}`);
      }
    }

    return config as IGetAIConfig;
  }

  /**
   * What the platform bills a model key at: a mapped gateway model at its target's configured
   * price, a space BYOK model at nothing. Read from the admin config alone; a gateway model
   * without a saved price and a mapping target that fails validation are left unpriced
   * rather than resolved here.
   */
  private getBilledModelPricing(
    modelKey: string,
    llmProviders: LLMProvider[],
    aiConfig: IAIConfig | null | undefined
  ): IModelPricing | undefined {
    const mapping =
      this.baseConfig.isCloud && this.isGatewayModel(modelKey)
        ? this.findModelMapping(modelKey, aiConfig)
        : undefined;
    const effectiveModelKey = mapping?.targetModelKey ?? modelKey;
    if (!this.isInstanceAIModelByConfig(effectiveModelKey, llmProviders)) return undefined;
    const { model } = this.parseModelKey(effectiveModelKey);
    if (!model) return undefined;
    if (this.isGatewayModel(effectiveModelKey)) {
      return normalizeGatewayPricing(
        aiConfig?.gatewayModels?.find((gatewayModel) => gatewayModel.id === model)?.pricing
      );
    }
    return findProviderForModelKey(llmProviders, effectiveModelKey)?.modelConfigs?.[model]?.pricing;
  }

  /**
   * Credit ratio of each offered tier against the default tier, from what each tier bills,
   * weighted 75% input + 25% output (the token mix a chat turn has). Tiers without a billed
   * price are left out, and nothing is returned when the default tier has none or when
   * the deployment is self-hosted, which has no credit billing.
   */
  getChatTierCreditRatio(
    chatModel: IChatModelTierSlots | null | undefined,
    llmProviders: LLMProvider[],
    aiConfig: IAIConfig | null | undefined
  ): IModelTierCreditRatio | undefined {
    if (!this.baseConfig.isCloud) return undefined;
    const costOf = (tier: IModelTierId): number | undefined => {
      const modelKey = getOfferedTierModelKey(chatModel, tier);
      const pricing = modelKey
        ? this.getBilledModelPricing(modelKey, llmProviders, aiConfig)
        : undefined;
      if (!pricing?.input || !pricing?.output) return undefined;
      const cost =
        Number.parseFloat(pricing.input) * 0.75 + Number.parseFloat(pricing.output) * 0.25;
      return Number.isFinite(cost) ? cost : undefined;
    };
    const baseline = costOf(getDefaultModelTier(chatModel));
    if (!baseline) return undefined;
    const ratios = MODEL_TIER_IDS.flatMap((tier) => {
      const cost = costOf(tier);
      return cost === undefined ? [] : [[tier, cost / baseline] as const];
    });
    return ratios.length ? Object.fromEntries(ratios) : undefined;
  }

  /** The admin config's own tiers; every provider there is an instance provider. */
  getAdminChatTierCreditRatio(
    aiConfig: IAIConfig | null | undefined
  ): IModelTierCreditRatio | undefined {
    if (!aiConfig) return undefined;
    const llmProviders = (aiConfig.llmProviders ?? []).map((provider) => ({
      ...provider,
      isInstance: true,
    }));
    return this.getChatTierCreditRatio(aiConfig.chatModel, llmProviders, aiConfig);
  }

  async getAIDisableAIActions(baseId: string) {
    const spaceId = await this.getSpaceIdByBaseId(baseId);
    return { disableActions: await this.getDisableAIActionsBySpaceId(spaceId) };
  }

  /** The permission guard has already loaded this base for the request; reuse its row. */
  private async getSpaceIdByBaseId(baseId: string) {
    const base = await getBaseCached(this.cls, this.prismaService, baseId);
    if (!base) {
      throw new CustomHttpException('Project not found', HttpErrorCode.NOT_FOUND, {
        localization: { i18nKey: 'httpErrors.base.notFound' },
      });
    }
    return base.spaceId;
  }

  /** Instance-level disabled actions always apply; the space's own settings add to them. */
  private async getDisableAIActionsBySpaceId(spaceId: string) {
    // get space ai setting
    const aiIntegration = await this.prismaService.integration.findUnique({
      where: { resourceId: spaceId, type: IntegrationType.AI },
    });

    const aiIntegrationConfig = aiIntegration?.config ? JSON.parse(aiIntegration.config) : null;
    const disableAIActionsFromSpaceIntegration =
      aiIntegrationConfig?.capabilities?.disableActions ?? [];

    // get instance ai setting
    const { aiConfig } = await this.settingService.getSetting();
    const disableAIActionsFromInstanceAiSetting = aiConfig?.capabilities?.disableActions ?? [];

    // merge both: instance-level disableActions should always be respected
    const merged = [
      ...disableAIActionsFromInstanceAiSetting,
      ...disableAIActionsFromSpaceIntegration,
    ];
    return [...new Set(merged)];
  }

  /** `ai/config`: the simplified config plus the merged disabled actions; null while AI is unset. */
  async getBaseAIConfigVo(baseId: string) {
    const spaceId = await this.getSpaceIdByBaseId(baseId);
    const [config, disableActions] = await Promise.all([
      this.getAIConfigBySpaceId(spaceId)
        .then((aiConfig) => this.simplifyAIConfig(aiConfig))
        .catch(() => null),
      this.getDisableAIActionsBySpaceId(spaceId),
    ]);
    return config && { ...config, disableActions };
  }

  async getSimplifiedAIConfig(baseId: string) {
    try {
      return this.simplifyAIConfig(await this.getAIConfig(baseId));
    } catch {
      return null;
    }
  }

  /** What a base's users see of its AI config: no credentials, and on Cloud no system providers. */
  simplifyAIConfig(config: Awaited<ReturnType<AiService['getAIConfigBySpaceId']>>) {
    const llmProviders = this.baseConfig.isCloud
      ? config.llmProviders.filter(({ isInstance }) => !isInstance)
      : config.llmProviders;
    return {
      enable: config.enable,
      llmProviders: llmProviders.map(({ type, name, models, isInstance, modelConfigs }) => ({
        type,
        name,
        models,
        isInstance,
        modelConfigs,
      })),
      embeddingModel: config.embeddingModel,
      translationModel: config.translationModel,
      chatModel: config.chatModel,
      capabilities: config.capabilities,
      gatewayModels: config.gatewayModels,
      attachmentTransferMode: config.attachmentTransferMode,
    };
  }

  private async getGenerationModelInstance(baseId: string, aiGenerateRo: IAiGenerateRo) {
    const { modelKey: _modelKey, task = Task.Coding } = aiGenerateRo;
    const config = await this.getAIConfig(baseId);
    const modelKey = _modelKey ?? getTaskModelKey(config, task);
    if (!modelKey) {
      throw new Error('Model key is not set');
    }
    return await this.getModelInstance(modelKey, config.llmProviders);
  }

  async generateStream(
    baseId: string,
    aiGenerateRo: IAiGenerateRo,
    response: Response
  ): Promise<void> {
    const { prompt } = aiGenerateRo;
    const modelInstance = await this.getGenerationModelInstance(baseId, aiGenerateRo);

    const result = streamText({
      model: modelInstance,
      prompt: prompt,
    });

    result.pipeTextStreamToResponse(response);
  }

  async generateText(baseId: string, aiGenerateRo: IAiGenerateRo) {
    const { prompt } = aiGenerateRo;
    const modelInstance = await this.getGenerationModelInstance(baseId, aiGenerateRo);

    const { text } = await generateText({
      model: modelInstance,
      prompt: prompt,
    });
    return text;
  }

  async getInstanceAIConfig() {
    if (!this.baseConfig.isCloud) return null;

    const { aiConfig } = await this.settingService.getSetting();

    if (!aiConfig?.chatModel?.lg) return null;

    return aiConfig;
  }

  findModelInProviders(modelKey: string, llmProviders: LLMProvider[]): boolean {
    return findProviderForModelKey(llmProviders, modelKey) !== undefined;
  }

  /**
   * Check if a model is an instance (platform-provided) model.
   * Instance-level admin AI setting models use the "@teable" provider name suffix.
   * This includes both AI Gateway and admin custom providers; use provider type
   * when code needs to distinguish the two.
   */
  checkInstanceAIModel(modelKey: string): boolean {
    return modelKey.endsWith(`@${INSTANCE_PROVIDER_NAME}`);
  }

  private findFirstModelKey(llmProviders: LLMProvider[]): string | undefined {
    for (const provider of llmProviders) {
      const model = provider.models
        .split(',')
        .map((model) => model.trim())
        .find(Boolean);
      if (model) return `${provider.type}@${model}@${provider.name}`;
    }
  }

  async getChatModelInstance(baseId: string) {
    return this.chatModelInstanceOf(await this.getAIConfig(baseId));
  }

  async getChatModelInstanceBySpaceId(spaceId: string) {
    return this.chatModelInstanceOf(await this.getAIConfigBySpaceId(spaceId));
  }

  private async chatModelInstanceOf({
    chatModel,
    llmProviders,
  }: Awaited<ReturnType<AiService['getAIConfig']>>) {
    if (!chatModel?.lg) {
      throw new CustomHttpException('AI chat model lg is not set', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.ai.chatModelLgNotSet',
        },
      });
    }

    // Check if lg model is a gateway model
    const isGateway = this.isGatewayModel(chatModel.lg);
    let isInstance = false;

    if (isGateway) {
      // Gateway models are instance-level (from admin config)
      isInstance = true;
    } else {
      // Standard provider lookup
      const lgProvider = findProviderForModelKey(llmProviders, chatModel?.lg ?? '');
      if (!lgProvider) {
        throw new CustomHttpException(
          'AI chat model lg provider is not set',
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.ai.chatModelLgProviderNotSet',
            },
          }
        );
      }
      isInstance = !!lgProvider.isInstance;
    }

    if (!chatModel?.sm) {
      throw new CustomHttpException('AI chat model sm is not set', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.ai.chatModelSmNotSet',
        },
      });
    }
    if (!chatModel?.md) {
      throw new CustomHttpException('AI chat model md is not set', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.ai.chatModelMdNotSet',
        },
      });
    }

    return {
      sm: await this.getModelInstance(chatModel?.sm, llmProviders),
      md: await this.getModelInstance(chatModel?.md, llmProviders),
      lg: await this.getModelInstance(chatModel?.lg, llmProviders),
      ability: chatModel?.ability,
      isInstance,
      lgModelKey: chatModel.lg,
      mdModelKey: chatModel.md,
      smModelKey: chatModel.sm,
    };
  }

  /**
   * Get gateway model configuration by modelId
   * First checks local gatewayModels config, then falls back to API
   */
  async getGatewayModelConfig(modelId: string) {
    // First check local config (admin-configured models)
    const { aiConfig } = await this.settingService.getSetting([SettingKey.AI_CONFIG]);
    const gatewayModels = aiConfig?.gatewayModels ?? [];
    const localModel = gatewayModels.find((m) => m.id === modelId);
    if (localModel) {
      return localModel;
    }

    // If not found locally, fetch from API (for custom-selected models)
    const apiModel = await this.getGatewayApiModel(modelId);
    if (apiModel) {
      // Convert API model format to local model format
      return {
        ...apiModel,
        label: apiModel.name || apiModel.id,
        enabled: true,
      };
    }

    return undefined;
  }

  /**
   * Get model capability tags for any model (AI Gateway or custom provider)
   * This is the unified method to determine model capabilities like vision, file-input, etc.
   *
   * Priority:
   * 1. AI Gateway: from getGatewayModelConfig().tags
   * 2. Custom Provider: from modelConfigs[model].tags
   * 3. Fallback: convert deprecated ability field to tags (backward compatibility)
   *
   * @param modelKey - Model key in format: type@model@name
   * @param llmProviders - List of configured LLM providers (required for custom providers)
   */
  async getModelTags(modelKey: string, llmProviders: LLMProvider[]): Promise<GatewayModelTag[]> {
    const { type, model } = this.parseModelKey(modelKey);

    // AI Gateway models: get tags from gateway config
    if (type === LLMProviderType.AI_GATEWAY) {
      try {
        const gatewayModel = await this.getGatewayModelConfig(model);
        if (gatewayModel) {
          return this.addImageInputTagForImageGeneration(model, gatewayModel.tags ?? []);
        }
      } catch (error) {
        this.logger.warn(`[getModelTags] Failed to get gateway config for ${model}: ${error}`);
      }
      return [];
    }

    // Custom providers: get tags from modelConfigs
    const provider = findProviderForModelKey(llmProviders, modelKey);
    const modelConfig = provider?.modelConfigs?.[model];

    // Priority 1: Use tags if available
    if (modelConfig?.tags?.length) {
      return modelConfig.tags;
    }

    // Priority 2: Fallback to converting deprecated ability to tags
    if (modelConfig?.ability) {
      return getChatModelTagsFromAbility(modelConfig.ability) ?? [];
    }

    return [];
  }

  private addImageInputTagForImageGeneration(
    modelId: string,
    tags: readonly GatewayModelTag[]
  ): GatewayModelTag[] {
    const nextTags = [...tags];
    // Some image generation models accept image inputs but Gateway may only report
    // image-generation. Add vision so AI fields forward attachment source images.
    if (supportsImageInputForImageGeneration(modelId, nextTags) && !nextTags.includes('vision')) {
      nextTags.push('vision');
    }
    return nextTags;
  }

  /**
   * Get gateway model pricing for billing calculation
   * First checks local gatewayModels config, then falls back to API
   */
  async getGatewayModelPricing(modelId: string) {
    // First check local config (admin-configured models)
    const { aiConfig } = await this.settingService.getSetting([SettingKey.AI_CONFIG]);
    const gatewayModels = aiConfig?.gatewayModels ?? [];
    const localModel = gatewayModels.find((m) => m.id === modelId);
    if (localModel?.pricing) {
      // Normalize handles both camelCase (admin UI) and snake_case (legacy stored data)
      const pricing = normalizeGatewayPricing(localModel.pricing);
      this.logger.debug(
        `[getGatewayModelPricing] Found local pricing for ${modelId}: ${JSON.stringify(pricing)}`
      );
      return pricing;
    }

    // If not found locally, fetch from API (already normalized by convertGatewayApiModel)
    try {
      const apiModel = await this.getGatewayApiModel(modelId);
      if (apiModel?.pricing) {
        this.logger.debug(
          `[getGatewayModelPricing] Found API pricing for ${modelId}: ${JSON.stringify(apiModel.pricing)}`
        );
        return apiModel.pricing;
      }
    } catch {
      this.logger.warn(`[getGatewayModelPricing] Failed to fetch API pricing for ${modelId}`);
    }

    this.logger.debug(
      `[getGatewayModelPricing] No pricing found for ${modelId}, will use default rates`
    );
    return undefined;
  }

  /**
   * Gateway reference pricing straight from the Gateway API, bypassing any
   * admin-configured local override (which may carry a markup). Returns
   * undefined when the model has no gateway reference or the fetch fails,
   * so callers can fall back to getGatewayModelPricing.
   */
  async getGatewayReferencePricing(modelId: string) {
    try {
      const apiModel = await this.getGatewayApiModel(modelId);
      return apiModel?.pricing;
    } catch {
      this.logger.warn(`[getGatewayReferencePricing] Failed to fetch API pricing for ${modelId}`);
      return undefined;
    }
  }

  /**
   * Get a specific model from Gateway API
   */
  private async getGatewayApiModel(modelId: string): Promise<IGatewayApiModel | undefined> {
    const models = await this.aiGatewayModelsService.getGatewayModels();
    // The list object is shared until its next reload, so the index is built once per list.
    let index = gatewayModelIndexes.get(models);
    if (!index) {
      index = new Map();
      for (const model of models) {
        const key = gatewayModelMatchKey(model.id);
        if (!index.has(key)) index.set(key, model);
      }
      gatewayModelIndexes.set(models, index);
    }
    return index.get(gatewayModelMatchKey(modelId));
  }

  /**
   * Get attachment transfer mode from aiConfig
   * @returns 'url' (default) or 'base64'
   */
  async getAttachmentTransferMode(): Promise<'url' | 'base64'> {
    const { aiConfig } = await this.settingService.getSetting([SettingKey.AI_CONFIG]);
    return aiConfig?.attachmentTransferMode || 'url';
  }

  /**
   * Find the first model that supports vision capability from configured models.
   * Searches in order: gateway models (enabled), then custom llm providers.
   * Returns complete model info to avoid redundant lookups.
   *
   * @param llmProviders - List of configured LLM providers
   * @returns Complete vision model info, or undefined if none found
   */
  // eslint-disable-next-line sonarjs/cognitive-complexity
  async findFirstVisionModel(llmProviders: LLMProvider[]): Promise<
    | {
        modelKey: string;
        modelInstance: ILanguageModelV2;
        isInstance: boolean;
        tags: GatewayModelTag[];
      }
    | undefined
  > {
    const { aiConfig } = await this.settingService.getSetting([SettingKey.AI_CONFIG]);

    // 1. Check gateway models first (they are typically more capable)
    const gatewayModels = aiConfig?.gatewayModels ?? [];
    for (const model of gatewayModels) {
      if (!model.enabled) continue;

      if (model.tags?.includes('vision')) {
        const modelKey = this.buildGatewayModelKey(model.id);
        const modelInstance = await this.getModelInstance(modelKey, llmProviders);
        return {
          modelKey,
          modelInstance,
          isInstance: true, // Gateway models are always instance-level
          tags: model.tags,
        };
      }
    }

    // 2. Check custom LLM providers
    for (const provider of llmProviders) {
      const models = provider.models?.split(',').map((m) => m.trim()) ?? [];
      for (const model of models) {
        const modelConfig = provider.modelConfigs?.[model];
        if (!modelConfig) continue;

        // Check tags (new format) or ability (backward compatibility)
        const tags: GatewayModelTag[] =
          modelConfig.tags ?? getChatModelTagsFromAbility(modelConfig.ability) ?? [];
        if (tags.includes('vision')) {
          const modelKey = `${provider.type}@${model}@${provider.name}`;
          const modelInstance = await this.getModelInstance(modelKey, llmProviders);
          return {
            modelKey,
            modelInstance,
            isInstance: !!provider.isInstance,
            tags,
          };
        }
      }
    }

    return undefined;
  }
}
