/* eslint-disable sonarjs/no-duplicate-string */
import { getImageModelConfigByGatewayId } from '@teable/openapi';
import { sanitizeAttachmentAiConfigForModel } from './AttachmentFieldAiConfig';

describe('sanitizeAttachmentAiConfigForModel', () => {
  it('removes an unsupported resolution when switching to Gemini Lite', () => {
    const next = sanitizeAttachmentAiConfigForModel(
      { type: 'imageCustomization', prompt: 'Generate image', resolution: '4K' },
      { modelKey: 'aiGateway@google/gemini-3.1-flash-lite-image@teable' },
      getImageModelConfigByGatewayId('google/gemini-3.1-flash-lite-image')
    );
    expect(next).not.toHaveProperty('resolution');
  });

  it('preserves Grok resolution and removes unsupported quality', () => {
    const next = sanitizeAttachmentAiConfigForModel(
      { type: 'imageCustomization', prompt: 'Generate image', resolution: '2K', quality: 'high' },
      { modelKey: 'aiGateway@spacexai/grok-imagine-image-2.0@teable' },
      getImageModelConfigByGatewayId('spacexai/grok-imagine-image-2.0')
    );
    expect(next.resolution).toBe('2K');
    expect(next).not.toHaveProperty('quality');
  });

  it('removes prompt-controlled leftovers when switching to GPT Image 2', () => {
    const next = sanitizeAttachmentAiConfigForModel(
      {
        type: 'imageCustomization',
        modelKey: 'aiGateway@google/gemini-3-pro-image@teable',
        prompt: 'Generate image',
        aspectRatio: '3:2',
        resolution: '1K',
      },
      {
        modelKey: 'aiGateway@openai/gpt-image-2@teable',
        size: '1536x1024',
      },
      getImageModelConfigByGatewayId('openai/gpt-image-2')
    );

    expect(next).toEqual({
      type: 'imageCustomization',
      modelKey: 'aiGateway@openai/gpt-image-2@teable',
      prompt: 'Generate image',
      size: '1536x1024',
    });
  });

  it('removes size when switching to a prompt-controlled model', () => {
    const next = sanitizeAttachmentAiConfigForModel(
      {
        type: 'imageCustomization',
        modelKey: 'aiGateway@openai/gpt-image-2@teable',
        prompt: 'Generate image',
        size: '1536x1024',
      },
      {
        modelKey: 'aiGateway@google/gemini-3-pro-image@teable',
        aspectRatio: '16:9',
        resolution: '2K',
      },
      getImageModelConfigByGatewayId('google/gemini-3-pro-image')
    );

    expect(next).toEqual({
      type: 'imageCustomization',
      modelKey: 'aiGateway@google/gemini-3-pro-image@teable',
      prompt: 'Generate image',
      aspectRatio: '16:9',
      resolution: '2K',
    });
  });

  it('preserves 4K and background for Nano Banana 3 and strips unsupported values on model switch', () => {
    const nanoBanana3 = sanitizeAttachmentAiConfigForModel(
      {
        type: 'imageCustomization',
        prompt: 'Generate icon',
        resolution: '4K',
        background: 'transparent',
      },
      { modelKey: 'aiGateway@google/gemini-nano-banana-3@teable' },
      getImageModelConfigByGatewayId('google/gemini-nano-banana-3')
    );
    expect(nanoBanana3.resolution).toBe('4K');
    expect(nanoBanana3.background).toBe('transparent');

    const switchedToGpt = sanitizeAttachmentAiConfigForModel(
      nanoBanana3 as unknown as Record<string, unknown>,
      { modelKey: 'aiGateway@openai/gpt-image-2.6-flare@teable' },
      getImageModelConfigByGatewayId('openai/gpt-image-2.6-flare')
    );
    expect(switchedToGpt).not.toHaveProperty('resolution');
    expect(switchedToGpt.background).toBe('transparent');

    const switchedToNanoBanana21 = sanitizeAttachmentAiConfigForModel(
      nanoBanana3 as unknown as Record<string, unknown>,
      { modelKey: 'aiGateway@google/gemini-nano-banana-2.1@teable' },
      getImageModelConfigByGatewayId('google/gemini-nano-banana-2.1')
    );
    expect(switchedToNanoBanana21.resolution).toBe('4K');
    expect(switchedToNanoBanana21).not.toHaveProperty('background');

    const preservedAutoBackground = sanitizeAttachmentAiConfigForModel(
      {
        type: 'imageCustomization',
        prompt: 'Generate icon',
        background: 'auto',
      },
      { prompt: 'Updated prompt' },
      getImageModelConfigByGatewayId('google/gemini-nano-banana-3')
    );
    expect(preservedAutoBackground.background).toBe('auto');
  });
});
