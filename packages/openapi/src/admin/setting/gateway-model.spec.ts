import { describe, expect, it } from 'vitest';
import {
  convertGatewayApiModel,
  gatewayApiModelSchema,
  gatewayModelSchema,
  GatewayModelProviderValues,
} from './gateway-model';
import { updateSettingRoSchema } from './update';

describe('gateway model schemas', () => {
  it.each([
    ['spacexai', 'grok-imagine-image'],
    ['spacexai', 'grok-imagine-image-2.0'],
    ['quiverai', 'arrow-1.1'],
  ])('accepts image model metadata from %s/%s', (ownedBy, model) => {
    expect(
      gatewayModelSchema.parse({
        id: `${ownedBy}/${model}`,
        label: model,
        ownedBy,
        modelType: 'image',
        tags: ['image-generation'],
      }).ownedBy
    ).toBe(ownedBy);
  });

  it('accepts providers recently added to the pi registry as ownedBy', () => {
    for (const ownedBy of ['interfaze', 'sakana', 'stepfun']) {
      const parsed = gatewayModelSchema.parse({
        id: `${ownedBy}/some-model`,
        label: 'Some Model',
        enabled: true,
        ownedBy,
      });
      expect(parsed.ownedBy).toBe(ownedBy);
    }
  });

  it('accepts a provider the gateway added after the known list was written', () => {
    const ownedBy = 'provider-added-later';
    expect(GatewayModelProviderValues).not.toContain(ownedBy);

    const fromGateway = convertGatewayApiModel({ id: `${ownedBy}/some-model`, owned_by: ownedBy });
    expect(gatewayApiModelSchema.parse(fromGateway).ownedBy).toBe(ownedBy);
    expect(
      gatewayModelSchema.parse({ id: fromGateway.id, label: 'Some Model', ownedBy }).ownedBy
    ).toBe(ownedBy);
  });

  it('saves a model list that holds a provider outside the known list', () => {
    const parsed = updateSettingRoSchema.safeParse({
      aiConfig: {
        gatewayModels: [
          { id: 'openai/gpt-4o', label: 'GPT-4o', ownedBy: 'openai' },
          {
            id: 'provider-added-later/some-model',
            label: 'Some Model',
            ownedBy: 'provider-added-later',
          },
        ],
      },
    });

    expect(parsed.success).toBe(true);
  });

  it('drops an empty provider from the gateway instead of keeping a value no schema accepts', () => {
    expect(convertGatewayApiModel({ id: 'x/some-model', owned_by: '' }).ownedBy).toBeUndefined();
    expect(
      gatewayModelSchema.safeParse({ id: 'x/some-model', label: 'X', ownedBy: '' }).success
    ).toBe(false);
  });

  it('accepts a normal gateway model id', () => {
    const result = gatewayModelSchema.safeParse({
      id: 'anthropic/claude-sonnet-4',
      label: 'Claude Sonnet 4',
    });
    expect(result.success).toBe(true);
  });

  it("rejects a gateway model id containing '@' (reserved model key delimiter)", () => {
    const result = gatewayModelSchema.safeParse({
      id: 'custom/image-model@beta',
      label: 'Image Model Beta',
    });
    expect(result.success).toBe(false);
  });
});
