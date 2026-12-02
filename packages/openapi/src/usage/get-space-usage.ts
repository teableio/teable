import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { axios } from '../axios';
import {
  BillingProductLevel,
  addonCreditSchema,
  appSumoTierSchema,
  creditSummaryVoSchema,
  subscriptionSummaryVoSchema,
} from '../billing';
import { PublicFileAvailability } from '../public-file/get-status';
import { registerRoute, urlBuilder } from '../utils';

export enum UsageFeature {
  NumRows = 'numRows',
  AttachmentSize = 'attachmentSize',
  NumDatabaseConnections = 'numDatabaseConnections',
  NumCollaborators = 'numCollaborators',
  NumSystemSendEmail = 'numSystemSendEmail',
  NumAutomationRuns = 'numAutomationRuns',
}

export const usageFeatureSchema = z.object({
  [UsageFeature.NumRows]: z.number(),
  [UsageFeature.AttachmentSize]: z.number(),
  [UsageFeature.NumDatabaseConnections]: z.number(),
  [UsageFeature.NumCollaborators]: z.number(),
  [UsageFeature.NumSystemSendEmail]: z.number(),
  [UsageFeature.NumAutomationRuns]: z.number(),
});

export enum UsageFeatureLimit {
  MaxRows = 'maxRows',
  MaxSizeAttachments = 'maxSizeAttachments',
  MaxNumAutomationRuns = 'maxNumAutomationRuns',
  MaxRevisionHistoryDays = 'maxRevisionHistoryDays',
  MaxTrashReadDays = 'maxTrashReadDays',
  MaxAutomationHistoryDays = 'maxAutomationHistoryDays',
  AutomationEnable = 'automationEnable',
  AuditLogEnable = 'auditLogEnable',
  AdminPanelEnable = 'adminPanelEnable',
  RowColoringEnable = 'rowColoringEnable',
  ButtonFieldEnable = 'buttonFieldEnable',
  FieldAIEnable = 'fieldAIEnable',
  UserGroupEnable = 'userGroupEnable',
  AdvancedExtensionsEnable = 'advancedExtensionsEnable',
  AdvancedPermissionsEnable = 'advancedPermissionsEnable',
  PasswordRestrictedSharesEnable = 'passwordRestrictedSharesEnable',
  AuthenticationEnable = 'authenticationEnable',
  DomainVerificationEnable = 'domainVerificationEnable',
  OrganizationEnable = 'organizationEnable',
  APIRateLimit = 'apiRateLimit',
  ChatAIEnable = 'chatAIEnable',
  ArchiveEnable = 'archiveEnable',
  GithubSyncEnable = 'githubSyncEnable',
  AppEnable = 'appEnable',
  AppHideBadgeEnable = 'appHideBadgeEnable',
  CustomDomainEnable = 'customDomainEnable',
  MaxNumSystemSendEmail = 'maxNumSystemSendEmail',
  ConnectorEventEnable = 'connectorEventEnable',
  PeriodicFieldRefreshEnable = 'periodicFieldRefreshEnable',
  PublicFileEnable = 'publicFileEnable',
}

export const usageFeatureLimitSchema = z.object({
  [UsageFeatureLimit.MaxRows]: z.number(),
  [UsageFeatureLimit.MaxSizeAttachments]: z.number(),
  [UsageFeatureLimit.MaxNumAutomationRuns]: z.number(),
  [UsageFeatureLimit.MaxRevisionHistoryDays]: z.number(),
  [UsageFeatureLimit.MaxTrashReadDays]: z.number(),
  [UsageFeatureLimit.MaxAutomationHistoryDays]: z.number(),
  [UsageFeatureLimit.AutomationEnable]: z.boolean(),
  [UsageFeatureLimit.AuditLogEnable]: z.boolean(),
  [UsageFeatureLimit.AdminPanelEnable]: z.boolean(),
  [UsageFeatureLimit.RowColoringEnable]: z.boolean(),
  [UsageFeatureLimit.ButtonFieldEnable]: z.boolean(),
  [UsageFeatureLimit.FieldAIEnable]: z.boolean(),
  [UsageFeatureLimit.UserGroupEnable]: z.boolean(),
  [UsageFeatureLimit.AdvancedExtensionsEnable]: z.boolean(),
  [UsageFeatureLimit.AdvancedPermissionsEnable]: z.boolean(),
  [UsageFeatureLimit.PasswordRestrictedSharesEnable]: z.boolean(),
  [UsageFeatureLimit.AuthenticationEnable]: z.boolean(),
  [UsageFeatureLimit.DomainVerificationEnable]: z.boolean(),
  [UsageFeatureLimit.OrganizationEnable]: z.boolean(),
  [UsageFeatureLimit.APIRateLimit]: z.number(),
  [UsageFeatureLimit.ChatAIEnable]: z.boolean(),
  [UsageFeatureLimit.ArchiveEnable]: z.boolean(),
  [UsageFeatureLimit.GithubSyncEnable]: z.boolean(),
  [UsageFeatureLimit.AppEnable]: z.boolean(),
  [UsageFeatureLimit.AppHideBadgeEnable]: z.boolean(),
  [UsageFeatureLimit.CustomDomainEnable]: z.boolean(),
  [UsageFeatureLimit.MaxNumSystemSendEmail]: z.number(),
  [UsageFeatureLimit.ConnectorEventEnable]: z.boolean(),
  [UsageFeatureLimit.PeriodicFieldRefreshEnable]: z.boolean(),
  [UsageFeatureLimit.PublicFileEnable]: z.boolean(),
});

export enum UsageInclude {
  Billing = 'billing',
}

export const usageQuerySchema = z.object({
  include: z.enum(UsageInclude).optional().meta({
    description:
      'billing: also return the subscription and credit summaries, plus current usage and add-ons for space owners. The caller must be a collaborator of the space (or, on the base route, of the base); others get 403',
  }),
});

export type IUsageQuery = z.infer<typeof usageQuerySchema>;

/** Plans configure apiRateLimit and maxAutomationHistoryDays, but nothing enforces them. */
export const usageVoLimitSchema = usageFeatureLimitSchema.omit({
  [UsageFeatureLimit.APIRateLimit]: true,
  [UsageFeatureLimit.MaxAutomationHistoryDays]: true,
});

/** What every usage route returns: the plan and its limits. */
export const planUsageVoSchema = z.object({
  level: z.enum(BillingProductLevel),
  limit: usageVoLimitSchema,
  appSumoTier: appSumoTierSchema.optional(),
  publicFileAvailability: z.enum(PublicFileAvailability).optional().meta({
    description:
      "Base usage only: whether the space's public file links open their files right now, as the public file status reports it",
  }),
});

export const usageVoSchema = planUsageVoSchema.extend({
  subscription: subscriptionSummaryVoSchema.pick({ spaceId: true, status: true }).optional().meta({
    description:
      'Only with include=billing, on Teable Cloud. The plan level is the top-level level, which limit follows',
  }),
  credit: creditSummaryVoSchema
    .extend({
      addOns: z.array(addonCreditSchema).optional().meta({
        description:
          "Space owners only: this window's credit add-ons, as the billing page lists them. amount and leftAmount already count them",
      }),
    })
    .optional()
    .meta({ description: "Only with include=billing, on Teable Cloud: this window's credits" }),
  usage: usageFeatureSchema
    .pick({
      [UsageFeature.NumRows]: true,
      [UsageFeature.AttachmentSize]: true,
      [UsageFeature.NumAutomationRuns]: true,
      [UsageFeature.NumSystemSendEmail]: true,
    })
    .optional()
    .meta({
      description:
        'Only with include=billing, on Teable Cloud, for space owners: what the space uses now. numRows and attachmentSize are cached and can lag; numAutomationRuns and numSystemSendEmail count the credit window',
    }),
  addOn: usageFeatureLimitSchema
    .pick({
      [UsageFeatureLimit.MaxRows]: true,
      [UsageFeatureLimit.MaxSizeAttachments]: true,
      [UsageFeatureLimit.MaxNumAutomationRuns]: true,
    })
    .optional()
    .meta({
      description:
        'Only with include=billing, on Teable Cloud, for space owners: what bought add-ons add to these limits. The space can use limit plus addOn, except where limit is -1 (unlimited)',
    }),
});

export type IUsageVo = z.infer<typeof usageVoSchema>;

export const GET_SPACE_USAGE = '/space/{spaceId}/usage';

export const GetSpaceUsageRoute: RouteConfig = registerRoute({
  method: 'get',
  path: GET_SPACE_USAGE,
  description: 'Get usage information for the space',
  request: {
    params: z.object({
      spaceId: z.string(),
    }),
    query: usageQuerySchema,
  },
  responses: {
    200: {
      description: 'Returns usage information for the space.',
      content: {
        'application/json': {
          schema: usageVoSchema,
        },
      },
    },
  },
  tags: ['usage'],
});

export const getSpaceUsage = async (spaceId: string, query?: IUsageQuery) => {
  return axios.get<IUsageVo>(urlBuilder(GET_SPACE_USAGE, { spaceId }), { params: query });
};
