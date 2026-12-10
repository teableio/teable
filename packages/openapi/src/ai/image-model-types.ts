import type { IImageResolution, ImageQuality } from '@teable/core';
import type {
  IAspectRatio,
  IImageAspectRatioRange,
  IImageSize,
  IImageSizeRange,
} from './image-model-dimensions';

/**
 * Image model configuration interface.
 */
export interface IImageModelConfig {
  /** Provider name */
  provider: string;
  /** Model ID */
  model: string;
  /** Display name */
  displayName?: string;
  /** Whether the model uses sizes or aspect ratios */
  sizeType: 'size' | 'aspectRatio' | 'both' | 'flexible';
  /** Supported sizes (if sizeType is 'size' or 'both') */
  supportedSizes?: IImageSize[];
  /** Supported aspect ratios (if sizeType is 'aspectRatio' or 'both') */
  supportedAspectRatios?: IAspectRatio[];
  /** Resolution tiers exposed by the product for this model */
  supportedResolutions?: IImageResolution[];
  /** Whether the provider supports automatic aspect ratio selection */
  supportsAutoAspectRatio?: boolean;
  /** Whether the provider supports automatic size selection by omitting size */
  supportsAutoSize?: boolean;
  /** Supported size range for models that accept arbitrary dimensions */
  sizeRange?: IImageSizeRange;
  /** Supported aspect ratio range for models that accept arbitrary ratios */
  aspectRatioRange?: IImageAspectRatioRange;
  /** Default size */
  defaultSize?: IImageSize;
  /** Default aspect ratio */
  defaultAspectRatio?: IAspectRatio;
  /** Maximum images per call */
  maxImagesPerCall?: number;
  /** Whether the model supports quality parameter */
  supportsQuality?: boolean;
  /** Subset of the product's quality levels supported by this model */
  supportedQualities?: ImageQuality[];
  /** Whether the model supports style parameter */
  supportsStyle?: boolean;
  /** Whether the model supports background parameter (transparent / opaque) */
  supportsBackground?: boolean;
  /** Whether the model supports seed parameter */
  supportsSeed?: boolean;
  /** Model type: 'image' for pure image models, 'language' for multimodal LLMs */
  modelType: 'image' | 'language';
  /** Known output MIME type when the SDK cannot identify the format */
  outputMediaType?: string;
  /** Tags for additional capabilities */
  tags?: string[];
  /** Additional notes */
  notes?: string;
}
