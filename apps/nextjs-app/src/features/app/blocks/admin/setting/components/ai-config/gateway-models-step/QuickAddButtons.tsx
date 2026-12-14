'use client';

import { Plus } from '@teable/icons';
import {
  Button,
  Label,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@teable/ui-lib/shadcn';
import type { TFunction } from 'next-i18next';
import {
  calculateMultiplier,
  formatMultiplier,
  formatPriceToCredits,
} from '../ai-model-select/utils';
import { getGatewayModelIcon } from '../constant';
import type { IGatewayModelAPI } from './types';
import { detectIsImageModel, generateLabelFromId, getPricingFromApiModel } from './utils';

interface IQuickAddButtonsProps {
  availableRecommendedIds: string[];
  isLoadingModels: boolean;
  findApiModel: (modelId: string) => IGatewayModelAPI | undefined;
  onQuickAdd: (modelId: string) => void;
  onOpenDialog: () => void;
  t: TFunction;
}

export function QuickAddButtons({
  availableRecommendedIds,
  isLoadingModels,
  findApiModel,
  onQuickAdd,
  onOpenDialog,
  t,
}: Readonly<IQuickAddButtonsProps>) {
  return (
    <div>
      <Label className="text-xs text-muted-foreground">{t('admin.setting.ai.quickAdd')}</Label>
      <div className="mt-2 flex flex-wrap gap-2">
        {isLoadingModels ? (
          // Show skeleton buttons while loading
          <>
            {[1, 2, 3, 4, 5, 6].map((i) => (
              <div key={i} className="h-8 w-32 animate-pulse rounded-md bg-muted" />
            ))}
          </>
        ) : (
          availableRecommendedIds.slice(0, 6).map((modelId) => {
            const apiModel = findApiModel(modelId);
            const pricing = getPricingFromApiModel(apiModel);
            const ProviderIcon = getGatewayModelIcon(modelId, apiModel?.ownedBy) ?? Plus;
            return (
              <TooltipProvider key={modelId}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button size="sm" variant="outline" onClick={() => onQuickAdd(modelId)}>
                      <ProviderIcon className="size-4" />
                      {apiModel?.name || generateLabelFromId(modelId)}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <div className="text-xs">
                      <div>{modelId}</div>
                      {pricing && (
                        <div className="text-muted-foreground">
                          {detectIsImageModel(modelId, apiModel)
                            ? formatPriceToCredits(pricing)
                            : formatMultiplier(calculateMultiplier(pricing)) || ''}
                        </div>
                      )}
                    </div>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            );
          })
        )}
        <Button
          size="sm"
          variant="outline"
          onClick={(e) => {
            e.preventDefault();
            onOpenDialog();
          }}
        >
          {t('admin.setting.ai.wizard.addCustom')}
        </Button>
      </div>
    </div>
  );
}
