/* eslint-disable @typescript-eslint/naming-convention */
import { createServer, type Server } from 'node:http';
import { LLMProviderType } from '@teable/openapi';
import type { LLMProvider } from '@teable/openapi';
import { generateImage } from 'ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiService } from './ai.service';

const openAIProviderName = 'custom-openai';
const openRouterProviderName = 'custom-openrouter';
const gptImage2Model = 'gpt-image-2';
const openRouterModel = `openai/${gptImage2Model}`;
const imageGenerationTag = 'image-generation';

describe('AiService.getModelTags', () => {
  const service = Object.create(AiService.prototype) as AiService;

  it('reads tags from the provider that lists the model when several share the name', async () => {
    const tags = await service.getModelTags(`${LLMProviderType.OPENAI}@deepseek-flash@teable`, [
      { type: LLMProviderType.OPENAI, name: 'teable', models: 'gpt-5.5' },
      {
        type: LLMProviderType.OPENAI,
        name: 'teable',
        models: 'deepseek-flash',
        modelConfigs: { 'deepseek-flash': { tags: ['vision'] } },
      },
    ]);

    expect(tags).toEqual(['vision']);
  });

  it('does not infer tags for direct OpenAI GPT image models without explicit config', async () => {
    const tags = await service.getModelTags(
      `${LLMProviderType.OPENAI}@${gptImage2Model}@${openAIProviderName}`,
      [
        {
          type: LLMProviderType.OPENAI,
          name: openAIProviderName,
          models: gptImage2Model,
        },
      ]
    );

    expect(tags).toEqual([]);
  });

  it('returns explicit direct OpenAI GPT image tags without inference', async () => {
    const tags = await service.getModelTags(
      `${LLMProviderType.OPENAI}@${gptImage2Model}@${openAIProviderName}`,
      [
        {
          type: LLMProviderType.OPENAI,
          name: openAIProviderName,
          models: gptImage2Model,
          modelConfigs: {
            [gptImage2Model]: {
              tags: [imageGenerationTag],
            },
          },
        },
      ]
    );

    expect(tags).toEqual([imageGenerationTag]);
  });

  it('does not infer tags for OpenRouter models without explicit config', async () => {
    const tags = await service.getModelTags(
      `${LLMProviderType.OPENROUTER}@${openRouterModel}@${openRouterProviderName}`,
      [
        {
          type: LLMProviderType.OPENROUTER,
          name: openRouterProviderName,
          models: openRouterModel,
        },
      ]
    );

    expect(tags).toEqual([]);
  });
});

describe('AiService.simplifyAIConfig', () => {
  it('keeps the configured providers in the edition-neutral service', () => {
    const service = Object.create(AiService.prototype) as AiService;
    const providers = [
      { type: LLMProviderType.OPENAI, name: 'space', models: 'gpt-5' },
      { type: LLMProviderType.ANTHROPIC, name: 'instance', models: 'claude', isInstance: true },
    ];

    expect(
      service.simplifyAIConfig({
        enable: true,
        llmProviders: providers,
        chatModel: { lg: 'openai@gpt-5@space' },
      } as never).llmProviders
    ).toEqual(providers);
  });
});

describe('AiService.getModelInstance for image generation', () => {
  const service = Object.create(AiService.prototype) as AiService;
  let server: Server;
  let baseUrl: string;
  const requests: string[] = [];

  beforeAll(
    () =>
      new Promise<void>((resolve) => {
        server = createServer((req, res) => {
          requests.push(`${req.method} ${req.url}`);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ created: 1, data: [{ b64_json: 'aW1hZ2U=' }] }));
        });
        server.listen(0, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
          resolve();
        });
      })
  );

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it.each([
    [LLMProviderType.OPENAI_COMPATIBLE, 'POST /v1/images/generations'],
    [LLMProviderType.OPENROUTER, 'POST /v1/images'],
    [LLMProviderType.OPENAI, 'POST /v1/images/generations'],
  ])('generates images with a %s provider at its images endpoint', async (type, request) => {
    requests.length = 0;
    const provider: LLMProvider = {
      type,
      name: 'custom',
      apiKey: 'sk-test',
      baseUrl,
      models: gptImage2Model,
    };
    const model = await service.getModelInstance(
      `${type}@${gptImage2Model}@custom`,
      [provider],
      true
    );

    const { images } = await generateImage({ model, prompt: 'a red circle', n: 1 });

    expect(images).toHaveLength(1);
    expect(requests).toEqual([request]);
  });
});
