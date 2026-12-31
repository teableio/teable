import { z } from '@teable/openapi';
import type { Request } from 'express';

export interface IPayloadUser {
  id: string;
}

export type IFromExtractor = (req: Request) => string | null;

/** The `purpose` claim of a token that signs its user in. */
export const USER_TOKEN_PURPOSE = 'user-token';

const jwtAuthInfoSchema = z.object({
  userId: z.string().min(1),
  allowSystemUser: z.boolean().optional(),
  /** Where the token is used from; `sandbox` = an AI agent acting on the user's behalf. */
  source: z.literal('sandbox').optional(),
  /** Whose chat minted the token; the user stays the actor but credentials resolve for this principal. */
  sandboxPrincipal: z.object({ principalType: z.string(), principalId: z.string() }).optional(),
  /** The agent turn the token was minted for: its project, chat and reply. Audit rows and charges name it. */
  chatTurn: z.object({ baseId: z.string(), chatId: z.string(), messageId: z.string() }).optional(),
});

export type IJwtAuthInfo = z.infer<typeof jwtAuthInfoSchema>;

/**
 * The instance secret signs tokens for many uses, and some of them name a user too. Only one issued
 * to sign that user in may do so, which its purpose says.
 */
export const jwtUserTokenSchema = z.union([
  jwtAuthInfoSchema.extend({ purpose: z.literal(USER_TOKEN_PURPOSE) }),
  // Tokens issued before they carried a purpose, up to 24 hours old: nothing but the claims they
  // had, so that a token for another use, which has claims of its own, is not taken for one.
  // Can be removed once every site has run a version that writes the purpose for 24 hours.
  jwtAuthInfoSchema.extend({ iat: z.number().optional(), exp: z.number().optional() }).strict(),
]);

export enum JwtAuthInternalType {
  Automation = 'automation',
  App = 'app',
  User = 'user',
}

const workflowContextSchema = z.object({
  actionId: z.string(),
  workflowId: z.string(),
  workflowName: z.string().optional(),
  // Set by the engine for a running workflow; audit rows written through the automation
  // token carry them as `payload.automation`.
  runId: z.string().optional(),
  // The user whose activation the run executes under.
  triggeredBy: z.string().optional(),
});

export type IWorkflowContext = z.infer<typeof workflowContextSchema>;

const jwtAuthInternalBaseInfoSchema = z.object({
  baseId: z.string(),
  userId: z.string().optional(),
  context: z.unknown().optional(),
});

export const jwtAuthInternalInfoSchema = jwtAuthInternalBaseInfoSchema.and(
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal(JwtAuthInternalType.Automation),
      context: workflowContextSchema.optional(),
    }),
    z.object({
      type: z.literal(JwtAuthInternalType.App),
    }),
    z.object({
      type: z.literal(JwtAuthInternalType.User),
    }),
  ])
);

export type IJwtAuthInternalInfo = z.infer<typeof jwtAuthInternalInfoSchema>;
