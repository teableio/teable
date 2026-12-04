import * as Schema from 'effect/Schema';
import { showAs } from './annotations';
import {
  AttachmentIdSchema,
  BaseIdSchema,
  CommandIdSchema,
  CoreDomainAttachmentInputSchema,
  CoreDomainAttachmentItemSchema,
  CoreDomainSessionSchema,
  DomainCommandReceiptSchema,
  DomainErrorCategorySchema,
  DomainErrorTagSchema,
  DomainTraceEventSchema,
  DomainTraceKindSchema,
  EmailSchema,
  EntityNameSchema,
  FieldIdSchema,
  IdentityIdSchema,
  IsoDateTimeSchema,
  NonNegativeAmountSchema,
  NonNegativeIntSchema,
  NormalizedDomainErrorSchema,
  PositiveIntSchema,
  PrincipalIdSchema,
  RecordIdSchema,
  RoleNameSchema,
  SessionIdSchema,
  SpaceIdSchema,
  TableIdSchema,
  UserIdSchema,
  decodeAttachmentId,
  decodeBaseId,
  decodeCommandId,
  decodeEmail,
  decodeEntityName,
  decodeFieldId,
  decodeIdentityId,
  decodeIsoDateTime,
  decodePrincipalId,
  decodeRecordId,
  decodeRoleName,
  decodeSessionId,
  decodeSpaceId,
  decodeTableId,
  decodeUserId,
  hasActorRole,
  withActorHelpers,
  type ActorRoleCheckInput,
  type AttachmentId as AttachmentIdType,
  type BaseId as BaseIdType,
  type CommandId as CommandIdType,
  type CoreDomainActor,
  type CoreDomainAttachmentInput,
  type CoreDomainAttachmentItem,
  type CoreDomainSession,
  type DomainCommandReceiptBase,
  type DomainErrorCategory,
  type DomainErrorTag,
  type DomainTraceEvent,
  type DomainTraceKind,
  type Email as EmailType,
  type EntityName as EntityNameType,
  type FieldId as FieldIdType,
  type IdentityId as IdentityIdType,
  type IsoDateTime as IsoDateTimeType,
  type NonNegativeAmount as NonNegativeAmountType,
  type NonNegativeInt as NonNegativeIntType,
  type NormalizedDomainError,
  type PositiveInt as PositiveIntType,
  type PrincipalId as PrincipalIdType,
  type RecordId as RecordIdType,
  type RoleName as RoleNameType,
  type SessionId as SessionIdType,
  type SpaceId as SpaceIdType,
  type TableId as TableIdType,
  type UserId as UserIdType,
  type WithActorHelpers,
} from '../shared/primitives';

export {
  AttachmentIdSchema,
  BaseIdSchema,
  CommandIdSchema,
  CoreDomainAttachmentInputSchema as DomainAttachmentInputSchema,
  CoreDomainAttachmentItemSchema as DomainAttachmentItemSchema,
  CoreDomainSessionSchema as DomainSessionSchema,
  DomainCommandReceiptSchema,
  DomainErrorCategorySchema,
  DomainErrorTagSchema,
  DomainTraceEventSchema,
  DomainTraceKindSchema,
  EmailSchema,
  EntityNameSchema,
  FieldIdSchema,
  IdentityIdSchema,
  IsoDateTimeSchema,
  NonNegativeAmountSchema,
  NonNegativeIntSchema,
  NormalizedDomainErrorSchema,
  PositiveIntSchema,
  PrincipalIdSchema,
  RecordIdSchema,
  RoleNameSchema,
  SessionIdSchema,
  SpaceIdSchema,
  TableIdSchema,
  UserIdSchema,
  decodeAttachmentId,
  decodeBaseId,
  decodeCommandId,
  decodeEmail,
  decodeEntityName,
  decodeFieldId,
  decodeIdentityId,
  decodeIsoDateTime,
  decodePrincipalId,
  decodeRecordId,
  decodeRoleName,
  decodeSessionId,
  decodeSpaceId,
  decodeTableId,
  decodeUserId,
  hasActorRole,
  withActorHelpers,
  type ActorRoleCheckInput,
  type CoreDomainActor as DomainActor,
  type CoreDomainAttachmentInput as DomainAttachmentInput,
  type CoreDomainAttachmentItem as DomainAttachmentItem,
  type CoreDomainSession as DomainSession,
  type DomainCommandReceiptBase,
  type DomainErrorCategory,
  type DomainErrorTag,
  type DomainTraceEvent,
  type DomainTraceKind,
  type NormalizedDomainError,
  type WithActorHelpers,
};

export type RecordId = RecordIdType;
export const RecordId = RecordIdSchema;
export type TableId = TableIdType;
export const TableId = TableIdSchema;
export type FieldId = FieldIdType;
export const FieldId = FieldIdSchema;
export type BaseId = BaseIdType;
export const BaseId = BaseIdSchema;
export type SpaceId = SpaceIdType;
export const SpaceId = SpaceIdSchema;
export type UserId = UserIdType;
export const UserId = UserIdSchema;
export type AttachmentId = AttachmentIdType;
export const AttachmentId = AttachmentIdSchema;
export type SessionId = SessionIdType;
export const SessionId = SessionIdSchema;
export type CommandId = CommandIdType;
export const CommandId = CommandIdSchema;
export type IdentityId = IdentityIdType;
export const IdentityId = IdentityIdSchema;
export type PrincipalId = PrincipalIdType;
export const PrincipalId = PrincipalIdSchema;
export type EntityName = EntityNameType;
export const EntityName = EntityNameSchema;
export type Email = EmailType;
export const Email = EmailSchema.pipe(showAs('email'));
export const Url = Schema.String.pipe(showAs('url'));
export const Phone = Schema.String.pipe(showAs('phone'));
export type RoleName = RoleNameType;
export const RoleName = RoleNameSchema;
export type NonNegativeAmount = NonNegativeAmountType;
export const NonNegativeAmount = NonNegativeAmountSchema;
export type PositiveInt = PositiveIntType;
export const PositiveInt = PositiveIntSchema;
export type NonNegativeInt = NonNegativeIntType;
export const NonNegativeInt = NonNegativeIntSchema;
export type IsoDateTime = IsoDateTimeType;
export const IsoDateTime = IsoDateTimeSchema;

export type DomainCommandReceipt<TData = unknown> = Omit<DomainCommandReceiptBase, 'data'> & {
  readonly data: TData;
};
