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
  findDuplicateProviderModel,
  findProviderForModelKey,
  getChatModelTagsFromAbility,
  INSTANCE_PROVIDER_NAME,
  supportsImageInputForImageGeneration,
} from '@teable/openapi';
import type {
  IAIConfig,
  IAIConfigVo,
  IAiGenerateRo,
  IGatewayApiModel,
  IGetAIConfig,
  IModelTierCreditRatio,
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

export interface IInstanceAiConfigOption {
  instanceAiConfig?: IAIConfig | null;
  spaceId?: string;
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
  protected readonly logger = new Logger(AiService.name);

  constructor(
    protected readonly settingService: SettingService,
    protected readonly prismaService: PrismaService,
    @BaseConfig() protected readonly baseConfig: IBaseConfig,
    protected readonly performanceCacheService: PerformanceCacheService,
    protected readonly aiGatewayModelsService: AiGatewayModelsService,
    protected readonly cls: ClsService<IClsStore>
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

  public async resolveEffectiveModelKey(
    modelKey: string,
    _llmProviders: LLMProvider[] = [],
    _options?: IInstanceAiConfigOption
  ): Promise<IResolvedModelMapping> {
    return { requestedModelKey: modelKey, effectiveModelKey: modelKey, mapped: false };
  }

  public getAdminChatTierCreditRatio(
    _aiConfig: IAIConfig | null | undefined
  ): IModelTierCreditRatio | undefined {
    return undefined;
  }

  /**
   * Build a gateway modelKey from a gateway model ID
   * @param modelId Gateway model ID (e.g., "anthropic/claude-sonnet-4")
   */
  public buildGatewayModelKey(modelId: string): string {
    return `${LLMProviderType.AI_GATEWAY}@${modelId}@${INSTANCE_PROVIDER_NAME}`;
  }

  public async resolveInstanceAiConfig(
    options?: IInstanceAiConfigOption
  ): Promise<IAIConfig | null> {
    if (options?.instanceAiConfig !== undefined) {
      return options.instanceAiConfig;
    }
    const { aiConfig } = await this.settingService.getSetting([SettingKey.AI_CONFIG]);
    return aiConfig ?? null;
  }

  // modelKey-> type@model@name
  async getModelConfig(
    modelKey: string,
    llmProviders: LLMProvider[] = [],
    options?: IInstanceAiConfigOption
  ) {
    let instanceAiConfig = options?.instanceAiConfig;
    if (instanceAiConfig === undefined && this.isGatewayModel(modelKey)) {
      instanceAiConfig = await this.resolveInstanceAiConfig();
    }
    const { effectiveModelKey } = await (instanceAiConfig !== undefined
      ? this.resolveEffectiveModelKey(modelKey, llmProviders, { instanceAiConfig })
      : this.resolveEffectiveModelKey(modelKey, llmProviders));
    const { type, model } = this.parseModelKey(effectiveModelKey);

    // Special handling for AI Gateway models
    if (this.isGatewayModel(effectiveModelKey)) {
      const aiConfig =
        instanceAiConfig !== undefined ? instanceAiConfig : await this.resolveInstanceAiConfig();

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
    isImageGeneration: true,
    options?: IInstanceAiConfigOption
  ): Promise<IImageModelInstance>;
  async getModelInstance(
    modelKey: string,
    llmProviders?: LLMProvider[],
    isImageGeneration?: false,
    options?: IInstanceAiConfigOption
  ): Promise<ILanguageModelV2>;
  async getModelInstance(
    modelKey: string,
    llmProviders: LLMProvider[] = [],
    isImageGeneration = false,
    options?: IInstanceAiConfigOption
  ): Promise<ILanguageModelV2 | ImageModel> {
    const { type, model, baseUrl, apiKey } = await this.getModelConfig(
      modelKey,
      llmProviders,
      options
    );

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

  async getAIConfigBySpaceId(
    spaceId: string,
    options?: IInstanceAiConfigOption
  ): Promise<IGetAIConfig> {
    const instanceAiConfig = await this.resolveInstanceAiConfig(options);
    const config = await this.getMergedAIConfig({ spaceId }, instanceAiConfig);
    // Fetch tags for the lg chat model and include in response
    const lgModelKey = config.chatModel?.lg;
    if (lgModelKey) {
      try {
        const tags = await this.getModelTags(lgModelKey, config.llmProviders, {
          instanceAiConfig,
        });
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

  async getAIDisableAIActions(baseId: string) {
    const spaceId = await this.getSpaceIdByBaseId(baseId);
    return { disableActions: await this.getDisableAIActionsBySpaceId(spaceId) };
  }

  /** The permission guard has already loaded this base for the request; reuse its row. */
  protected async getSpaceIdByBaseId(baseId: string) {
    const base = await getBaseCached(this.cls, this.prismaService, baseId);
    if (!base || base.deletedTime != null) {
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

  /** What a base's users see of its AI config: no credentials. */
  simplifyAIConfig(config: Awaited<ReturnType<AiService['getAIConfigBySpaceId']>>) {
    return {
      enable: config.enable,
      llmProviders: config.llmProviders.map(({ type, name, models, isInstance, modelConfigs }) => ({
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

  protected findFirstModelKey(llmProviders: LLMProvider[]): string | undefined {
    for (const provider of llmProviders) {
      const model = provider.models
        .split(',')
        .map((model) => model.trim())
        .find(Boolean);
      if (model) return `${provider.type}@${model}@${provider.name}`;
    }
  }

  /**
   * Get gateway model configuration by modelId
   * First checks local gatewayModels config, then falls back to API
   */
  async getGatewayModelConfig(modelId: string, options?: IInstanceAiConfigOption) {
    // First check local config (admin-configured models)
    const aiConfig = await this.resolveInstanceAiConfig(options);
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
  async getModelTags(
    modelKey: string,
    llmProviders: LLMProvider[],
    options?: IInstanceAiConfigOption
  ): Promise<GatewayModelTag[]> {
    const { type, model } = this.parseModelKey(modelKey);

    // AI Gateway models: get tags from gateway config
    if (type === LLMProviderType.AI_GATEWAY) {
      try {
        const gatewayModel = options
          ? await this.getGatewayModelConfig(model, options)
          : await this.getGatewayModelConfig(model);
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
   * Get a specific model from Gateway API
   */
  protected async getGatewayApiModel(modelId: string): Promise<IGatewayApiModel | undefined> {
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
}
