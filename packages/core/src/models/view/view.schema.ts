import { IdPrefix } from '../../utils';
import { z } from '../../zod';
import { columnMetaSchema } from './column-meta.schema';
import { ViewType } from './constant';
import { calendarViewOptionSchema } from './derivate/calendar-view-option.schema';
import { formViewOptionSchema } from './derivate/form-view-option.schema';
import { galleryViewOptionSchema } from './derivate/gallery-view-option.schema';
import { gridViewOptionSchema } from './derivate/grid-view-option.schema';
import { kanbanViewOptionSchema } from './derivate/kanban-view-option.schema';
import { pluginViewOptionSchema } from './derivate/plugin-view-option.schema';
import { filterSchema } from './filter';
import { groupSchema } from './group';
import { viewOptionsSchema } from './option.schema';
import { sortSchema } from './sort';

/** A share password in use. Those set before the minimum went up stay valid. */
export const sharePasswordSchema = z.string().min(3);

/**
 * Starts a share password stored as a hash rather than as the plain text. A new password may not
 * start with it, so that a stored one that does is not taken for the other form.
 */
export const SHARE_PASSWORD_RECORD_PREFIX = 'hashed-share-password:';

/** A share password being set. */
export const newSharePasswordSchema = z
  .string()
  .min(6)
  .regex(new RegExp(`^(?!${SHARE_PASSWORD_RECORD_PREFIX})`), {
    message: `A share password cannot start with "${SHARE_PASSWORD_RECORD_PREFIX}"`,
  });

export const shareViewMetaSubmitSchema = z.object({
  requireLogin: z.boolean().optional(),
});

export const shareViewMetaSchema = z.object({
  allowCopy: z.boolean().optional(),
  includeHiddenField: z.boolean().optional(),
  password: sharePasswordSchema.optional(),
  includeRecords: z.boolean().optional(),
  submit: shareViewMetaSubmitSchema.optional(),
  allowEdit: z.boolean().optional(),
});

export type IShareViewMeta = z.infer<typeof shareViewMetaSchema>;

export const viewVoSchema = z.object({
  id: z.string().startsWith(IdPrefix.View),
  name: z.string(),
  type: z.enum(ViewType),
  description: z.string().optional(),
  order: z.number().optional(),
  options: viewOptionsSchema.optional(),
  sort: sortSchema.optional(),
  filter: filterSchema.optional(),
  group: groupSchema.optional(),
  isLocked: z.boolean().optional(),
  shareId: z.string().optional(),
  enableShare: z.boolean().optional(),
  shareMeta: shareViewMetaSchema.optional(),
  createdBy: z.string(),
  lastModifiedBy: z.string().optional(),
  createdTime: z.string(),
  lastModifiedTime: z.string().optional(),
  columnMeta: columnMetaSchema.meta({
    description: 'A mapping of view IDs to their corresponding column metadata.',
  }),
  pluginId: z.string().optional(),
});

export type IViewVo = z.infer<typeof viewVoSchema>;

export const viewRoSchema = viewVoSchema
  .omit({
    id: true,
    pluginId: true,
    createdBy: true,
    lastModifiedBy: true,
    createdTime: true,
    lastModifiedTime: true,
  })
  .extend({
    shareMeta: shareViewMetaSchema
      .extend({ password: newSharePasswordSchema.optional() })
      .optional(),
  })
  .partial({
    name: true,
    order: true,
    columnMeta: true,
    isLocked: true,
  })
  .superRefine((data, ctx) => {
    const { type } = data;
    const optionsSchemaMap = {
      [ViewType.Form]: formViewOptionSchema,
      [ViewType.Kanban]: kanbanViewOptionSchema,
      [ViewType.Gallery]: galleryViewOptionSchema,
      [ViewType.Calendar]: calendarViewOptionSchema,
      [ViewType.Grid]: gridViewOptionSchema,
      [ViewType.Plugin]: pluginViewOptionSchema,
    } as const;
    if (!(type in optionsSchemaMap)) {
      return ctx.addIssue({
        path: ['options'],
        code: z.ZodIssueCode.custom,
        message: `Unknown view type: ${type}`,
      });
    }
    const optionsSchema = optionsSchemaMap[type as keyof typeof optionsSchemaMap];
    const result =
      type === ViewType.Plugin
        ? optionsSchema.safeParse(data.options)
        : optionsSchema.optional().safeParse(data.options);
    if (!result.success) {
      const issue = result.error.issues[0];
      ctx.addIssue(
        issue
          ? { ...issue, path: ['options'] }
          : {
              path: ['options'],
              code: z.ZodIssueCode.custom,
              message: `${result.error.message}`,
            }
      );
    }
  });

export type IViewRo = z.infer<typeof viewRoSchema>;
export type IViewPropertyKeys = keyof IViewVo;
export const VIEW_JSON_KEYS = ['options', 'sort', 'filter', 'group', 'shareMeta', 'columnMeta'];
