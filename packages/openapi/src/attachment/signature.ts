import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { axios } from '../axios';
import { registerRoute } from '../utils';
import { z } from '../zod';

export enum UploadType {
  Table = 1,
  Avatar = 2,
  Form = 3,
  OAuth = 4,
  Import = 5,
  Plugin = 6,
  Comment = 7,
  Logo = 8,
  ExportBase = 9,
  Template = 10,
  ChatDataVisualizationCode = 11,
  App = 12,
  ChatFile = 13,
  Automation = 14,
  RecordHistory = 15,
  SpaceAvatar = 16,
  RecordRemoval = 17,
  WorkflowRunCold = 18,
  AuditLogCold = 19,
  Artifact = 20,
  // One archive of everything a user owns, mailed to them before an account or space goes.
  UserDataExport = 21,
  // An artifact's cover, written by the backend and shown in galleries through read urls.
  ArtifactThumbnail = 22,
  // Public files of the MCP servers users add, by kind: `mcp/icon/<server id>`, …
  Mcp = 23,
  // Screenshots and files attached to feedback sent to the Teable team.
  Feedback = 24,
}

export const signatureRoSchema = z.object({
  contentType: z.string().meta({ example: 'image/png', description: 'Mime type' }),
  contentLength: z.number().meta({ example: 123, description: 'File size' }),
  expiresIn: z
    .number()
    .optional()
    .meta({ example: 60 * 60 * 1, description: 'Token expire time, seconds' }),
  type: z.enum(UploadType).meta({ example: UploadType.Table, description: 'Type' }),
  baseId: z.string().optional(),
});

export type SignatureRo = z.infer<typeof signatureRoSchema>;

export const signatureVoSchema = z.object({
  url: z.string().meta({
    example: 'https://example.com/attachment/upload',
    description: 'Upload url',
  }),
  uploadMethod: z.string().meta({ example: 'POST', description: 'Upload method' }),
  token: z.string().meta({ example: 'xxxxxxxx', description: 'Secret key' }),
  requestHeaders: z
    .record(z.string(), z.unknown())
    .meta({ example: { 'Content-Type': 'image/png' } }),
});

export type SignatureVo = z.infer<typeof signatureVoSchema>;

export const SIGNATURE_URL = '/attachments/signature';

export const SignatureRoute: RouteConfig = registerRoute({
  method: 'post',
  path: SIGNATURE_URL,
  description: 'Retrieve upload signature.',
  request: {
    body: {
      content: {
        'application/json': {
          schema: signatureRoSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: 'return the upload URL and the key.',
      content: {
        'application/json': {
          schema: signatureVoSchema,
        },
      },
    },
  },
  tags: ['attachments'],
});

export const getSignature = async (params: SignatureRo, shareId?: string) => {
  return axios.post<SignatureVo>(SIGNATURE_URL, params, {
    headers: {
      'Tea-Share-Id': shareId,
    },
  });
};
