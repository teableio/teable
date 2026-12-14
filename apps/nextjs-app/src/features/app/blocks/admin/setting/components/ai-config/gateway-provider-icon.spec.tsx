import type { IGatewayModel } from '@teable/openapi';
import { LLMProviderType } from '@teable/openapi';
import { Command, CommandList } from '@teable/ui-lib/shadcn';
import type { TFunction } from 'next-i18next';
import { render, screen } from '@/test-utils';
import { GatewayModelOption } from './ai-model-select/GatewayModelOption';
import { getModelIcon } from './ai-model-select/utils';
import { getGatewayModelIcon, getGatewayProviderIcon, LLM_PROVIDER_ICONS } from './constant';
import { ModelCard } from './gateway-models-step/ModelCard';
import { ModelSearchPopover } from './gateway-models-step/ModelSearchPopover';
import { QuickAddButtons } from './gateway-models-step/QuickAddButtons';
import { GatewayModelPickerDialog } from './GatewayModelPickerDialog';

const t = ((key: string) => key) as unknown as TFunction;
const noop = () => undefined;

// Names a plain object answers to without holding them, and one that is merely unknown.
const withoutIcon = ['constructor', 'toString', '__proto__', 'provider-added-later'];

describe('gateway provider icons', () => {
  it('finds the icon of a known provider, by its name or by the model id', () => {
    const openai = getGatewayProviderIcon('openai');
    expect(openai).toBeDefined();
    expect(getGatewayModelIcon('x/some-model', 'openai')).toBe(openai);
    expect(getGatewayModelIcon('openai/some-model')).toBe(openai);
    expect(getGatewayModelIcon('openai/some-model', 'constructor')).toBe(openai);
    expect(getModelIcon('aiGateway@openai/some-model@teable')).toBe(openai);
  });

  describe.each(withoutIcon)('a model of the provider %s', (provider) => {
    const id = `${provider}/model-x`;
    const label = 'Future Atlas';

    /** The name shows, with nothing an inherited property would have rendered next to it. */
    const expectPlainLabel = (text = label) => {
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(document.body.textContent).not.toContain('[object');
    };

    it('has no provider icon', () => {
      expect(getGatewayProviderIcon(provider)).toBeUndefined();
      expect(getGatewayModelIcon(id, provider)).toBeUndefined();
      expect(getGatewayModelIcon(id)).toBeUndefined();
      expect(getModelIcon(`aiGateway@${id}@teable`, provider)).toBe(
        LLM_PROVIDER_ICONS[LLMProviderType.AI_GATEWAY]
      );
    });

    it.each([
      ['its provider', provider],
      ['its id alone', undefined],
    ])('renders as a card from %s', (_label, ownedBy) => {
      const model: IGatewayModel = { id, label, enabled: true, ownedBy };
      render(
        <ModelCard
          model={model}
          onToggleEnabled={noop}
          onToggleRecommended={noop}
          onRemove={noop}
          onUpdateI18nDescription={noop}
          onUpdateRecommendedDescription={noop}
        />
      );
      expectPlainLabel();
    });

    it.each([
      ['its provider', provider],
      ['its id alone', undefined],
    ])('renders as a quick-add button from %s', (_label, ownedBy) => {
      render(
        <QuickAddButtons
          availableRecommendedIds={[id]}
          isLoadingModels={false}
          findApiModel={() => ({ id, name: label, ownedBy })}
          onQuickAdd={noop}
          onOpenDialog={noop}
          t={t}
        />
      );
      expectPlainLabel();
      expect(screen.getByRole('button', { name: label }).querySelector('svg')).not.toBeNull();
    });

    it('renders in the model search', () => {
      render(
        <ModelSearchPopover
          open
          onOpenChange={noop}
          selectedModelId=""
          isLoadingModels={false}
          modelsLoadError={null}
          filteredModels={[{ id, name: label, ownedBy: provider }]}
          searchQuery=""
          onSearchQueryChange={noop}
          onSelectModel={noop}
          onRetry={noop}
          t={t}
        />
      );
      expectPlainLabel();
    });

    it('renders in the model picker', () => {
      render(
        <GatewayModelPickerDialog
          open
          onOpenChange={noop}
          models={[{ id, name: label, ownedBy: provider }]}
          onSelectModel={noop}
        />
      );
      expectPlainLabel();
    });

    it('renders as an option of the model select', () => {
      render(
        <Command>
          <CommandList>
            <GatewayModelOption
              option={{ modelKey: `aiGateway@${id}@teable`, label, ownedBy: provider }}
              isSelected={false}
              showPrice={false}
              onSelect={noop}
            />
          </CommandList>
        </Command>
      );
      expectPlainLabel();
    });
  });
});
