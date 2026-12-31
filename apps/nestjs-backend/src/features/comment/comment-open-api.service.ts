import { Injectable, Logger } from '@nestjs/common';
import type { ILocalization } from '@teable/core';
import {
  CellFormat,
  FieldKeyType,
  generateCommentId,
  getCommentChannel,
  getTableCommentChannel,
  HttpErrorCode,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  ICreateCommentRo,
  ICommentVo,
  IUpdateCommentRo,
  IGetCommentListQueryRo,
  ICommentContent,
  IParagraphCommentContent,
  ICommentReaction,
} from '@teable/openapi';
import { CommentNodeType, CommentPatchType, UploadType } from '@teable/openapi';
import { uniq } from 'lodash';
import { ClsService } from 'nestjs-cls';
import { CacheService } from '../../cache/cache.service';
import { CustomHttpException } from '../../custom.exception';
import { ShareDbService } from '../../share-db/share-db.service';
import type { IClsStore } from '../../types/cls';
import type { I18nPath } from '../../types/i18n.generated';
import { baseDisplayName } from '../../utils/base-name';
import { AttachmentsStorageService } from '../attachments/attachments-storage.service';
import StorageAdapter from '../attachments/plugins/adapter';
import {
  getFreshPreviewCacheUrl,
  getPreviewCacheKey,
  getPublicFullStorageUrl,
} from '../attachments/plugins/utils';
import { AuditScope } from '../audit/audit-scope';
import { PermissionService } from '../auth/permission.service';
import { CollaboratorService } from '../collaborator/collaborator.service';
import { NotificationService } from '../notification/notification.service';
import { RecordOpenApiV2Service } from '../record/open-api/record-open-api-v2.service';
import { RecordStoragePresenceService } from '../record-storage/record-storage-presence.service';

// What the comment upload flow produces: the comment directory plus the upload token.
const COMMENT_IMAGE_PATH = /^comment\/[A-Za-z0-9]+$/;

const getCommentImageKey = (author: string, path: string) => `${author}:${path}`;

@Injectable()
export class CommentOpenApiService {
  private readonly logger = new Logger(CommentOpenApiService.name);
  constructor(
    private readonly notificationService: NotificationService,
    private readonly recordService: RecordOpenApiV2Service,
    private readonly commentRecordStorageService: RecordStoragePresenceService,
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly shareDbService: ShareDbService,
    private readonly cacheService: CacheService,
    private readonly attachmentsStorageService: AttachmentsStorageService,
    private readonly audit: AuditScope,
    private readonly collaboratorService: CollaboratorService,
    private readonly permissionService: PermissionService
  ) {}

  private async collectionsContext(comment: ICommentContent | null) {
    if (!comment) {
      return {
        imagePaths: [],
        mentionUserIds: [],
      };
    }
    const imagePaths: string[] = [];
    const mentionUserIds: string[] = [];
    comment.forEach((item) => {
      if (item.type === CommentNodeType.Img) {
        return imagePaths.push(item.path);
      }
      if (item.type === CommentNodeType.Paragraph) {
        return item.children.forEach((child) => {
          if (child.type === CommentNodeType.Mention) {
            return mentionUserIds.push(child.value);
          }
        });
      }
    });
    return {
      imagePaths,
      mentionUserIds,
    };
  }

  private async getUserInfoMap(userIds: string[]) {
    const res = await this.prismaService.user.findMany({
      where: {
        id: {
          in: userIds,
        },
      },
      select: {
        id: true,
        name: true,
        avatar: true,
      },
    });
    return res.reduce(
      (acc, user) => {
        acc[user.id] = {
          id: user.id,
          name: user.name,
          avatar: user.avatar ? getPublicFullStorageUrl(user.avatar) : undefined,
        };
        return acc;
      },
      {} as Record<string, { id: string; name: string; avatar: string | undefined }>
    );
  }

  /**
   * Image paths in comment content come from the client. Only a comment upload made by
   * the comment's author may be signed: anything else in the private bucket (table
   * attachments, exports, another user's comment images) must not get a URL through a
   * comment. Returns the signable images keyed by `getCommentImageKey`.
   */
  private async resolveSignableImages(images: { path: string; author: string }[]) {
    const candidates = images.filter(({ path }) => COMMENT_IMAGE_PATH.test(path));
    const signable = new Map<string, { path: string; token: string }>();
    if (!candidates.length) {
      return signable;
    }
    const rows = await this.prismaService.attachments.findMany({
      where: { token: { in: uniq(candidates.map(({ path }) => path.split('/')[1])) } },
      select: { token: true, path: true, createdBy: true },
    });
    const rowByToken = new Map(rows.map((row) => [row.token, row]));
    for (const { path, author } of candidates) {
      const row = rowByToken.get(path.split('/')[1]);
      if (row && row.path === path && row.createdBy === author) {
        signable.set(getCommentImageKey(author, path), { path, token: row.token });
      }
    }
    return signable;
  }

  private async getPresignedUrlMap(images: { path: string; author: string }[]) {
    const bucket = StorageAdapter.getBucket(UploadType.Comment);
    const signable = await this.resolveSignableImages(images);
    const entries = Array.from(signable.entries());
    let urls: (string | undefined)[] = [];
    if (entries.length) {
      const cacheUrls = await this.cacheService.getMany(
        entries.map(([, { token }]) => getPreviewCacheKey(token))
      );
      urls = cacheUrls.map((cacheValue) => getFreshPreviewCacheUrl(cacheValue));
    }
    const presignedUrls = await Promise.all(
      entries.map(async ([, { path, token }], index) => {
        if (!urls[index]) {
          return this.attachmentsStorageService.getPreviewUrlByPath(bucket, path, token);
        }
        return urls[index] as string;
      })
    );
    return presignedUrls.reduce(
      (acc, url, index) => {
        acc[entries[index][0]] = url;
        return acc;
      },
      {} as Record<string, string>
    );
  }

  async getAttachmentPresignedUrl(tableId: string, recordId: string, path: string) {
    const throwNotFound = (): never => {
      throw new CustomHttpException('Attachment not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.attachment.notFound',
        },
      });
    };
    if (!COMMENT_IMAGE_PATH.test(path) || !(await this.isRecordAlive(tableId, recordId))) {
      return throwNotFound();
    }
    // Only an image that a comment on this record shows: the route's permission is
    // checked against this table, so the path must not reach beyond it.
    const rawComments = await this.prismaService.comment.findMany({
      where: { tableId, recordId, deletedTime: null, content: { contains: path } },
      select: { content: true, createdBy: true },
    });
    const author = rawComments.find(({ content }) => {
      const parsed = (content ? JSON.parse(content) : null) as ICommentContent | null;
      return parsed?.some((item) => item.type === CommentNodeType.Img && item.path === path);
    })?.createdBy;
    if (!author) {
      return throwNotFound();
    }
    const url = (await this.getPresignedUrlMap([{ path, author }]))[
      getCommentImageKey(author, path)
    ];
    return url ?? throwNotFound();
  }

  private async additionalContentContext(
    comment: ICommentContent | null,
    context: {
      author: string;
      imagePathMap: Record<string, string>;
      mentionUserMap: Record<string, { id: string; name: string; avatar: string | undefined }>;
    }
  ): Promise<ICommentContent | null> {
    if (!comment) {
      return null;
    }
    const { author, imagePathMap, mentionUserMap } = context;
    return comment.map((item) => {
      switch (item.type) {
        case CommentNodeType.Img:
          return {
            ...item,
            url: imagePathMap[getCommentImageKey(author, item.path)],
          };
        case CommentNodeType.Paragraph:
          return {
            ...item,
            children: item.children.map((child) => {
              if (child.type === CommentNodeType.Mention) {
                return {
                  ...child,
                  name: mentionUserMap[child.value].name,
                  avatar: mentionUserMap[child.value].avatar,
                };
              }
              return child;
            }),
          };
        default:
          throw new CustomHttpException(
            `Invalid comment content type: ${(item as IParagraphCommentContent)?.type}`,
            HttpErrorCode.VALIDATION_ERROR,
            {
              localization: {
                i18nKey: 'httpErrors.comment.invalidContentType',
              },
            }
          );
      }
    });
  }

  private getCommentScopeWhere(tableId: string, recordId: string, commentId: string) {
    return {
      id: commentId,
      tableId,
      recordId,
      deletedTime: null,
    };
  }

  private throwCommentNotFound(): never {
    throw new CustomHttpException('Comment not found', HttpErrorCode.NOT_FOUND);
  }

  // Comments outlive a deleted/archived record so a restore brings them back; until
  // then the thread is unreachable, like the record itself.
  private async isRecordAlive(tableId: string, recordId: string) {
    const existingIds = await this.commentRecordStorageService.getExistingRecordIds(tableId, [
      recordId,
    ]);
    return existingIds.has(recordId);
  }

  private async assertRecordAlive(tableId: string, recordId: string) {
    if (!(await this.isRecordAlive(tableId, recordId))) {
      throw new CustomHttpException('Record not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.record.notFound',
        },
      });
    }
  }

  private async validateQuoteId(tableId: string, recordId: string, quoteId?: string | null) {
    if (!quoteId) {
      return;
    }

    const quoteComment = await this.prismaService.comment.findFirst({
      where: this.getCommentScopeWhere(tableId, recordId, quoteId),
      select: {
        id: true,
      },
    });

    if (!quoteComment) {
      this.throwCommentNotFound();
    }
  }

  async getCommentDetail(
    tableId: string,
    recordId: string,
    commentId: string
  ): Promise<ICommentVo | null> {
    if (!(await this.isRecordAlive(tableId, recordId))) {
      return null;
    }

    const rawComment = await this.prismaService.comment.findFirst({
      where: this.getCommentScopeWhere(tableId, recordId, commentId),
      select: {
        id: true,
        content: true,
        createdBy: true,
        createdTime: true,
        lastModifiedTime: true,
        deletedTime: true,
        quoteId: true,
        reaction: true,
      },
    });

    if (!rawComment) {
      return null;
    }
    const { reaction: rawReaction, content: rawContent, quoteId, ...rest } = rawComment;
    const content = (rawContent ? JSON.parse(rawContent) : null) as ICommentContent;
    const reaction = rawReaction ? (JSON.parse(rawReaction) as ICommentReaction) : [];
    const { imagePaths, mentionUserIds } = await this.collectionsContext(content);
    const imagePathMap = await this.getPresignedUrlMap(
      imagePaths.map((path) => ({ path, author: rawComment.createdBy }))
    );
    const mentionUserMap = await this.getUserInfoMap(
      Array.from(
        new Set([...mentionUserIds, rawComment.createdBy, ...reaction.flatMap((item) => item.user)])
      )
    );
    const commentContent = await this.additionalContentContext(content, {
      author: rawComment.createdBy,
      imagePathMap,
      mentionUserMap,
    });

    const fullReaction = reaction.map((item) => ({
      reaction: item.reaction,
      user: item.user.map((id) => mentionUserMap[id]).filter(Boolean),
    }));

    return {
      ...rest,
      quoteId: quoteId || undefined,
      content: commentContent || [],
      createdBy: mentionUserMap[rawComment.createdBy],
      createdTime: rawComment.createdTime.toISOString(),
      lastModifiedTime: rawComment.lastModifiedTime?.toISOString(),
      deletedTime: rawComment.deletedTime?.toISOString(),
      reaction: fullReaction.length ? fullReaction : null,
    };
  }

  async getCommentList(
    tableId: string,
    recordId: string,
    getCommentListQuery: IGetCommentListQueryRo
  ) {
    const { cursor, take = 20, direction = 'forward', includeCursor = true } = getCommentListQuery;

    if (take > 1000) {
      throw new CustomHttpException(
        `take ${take} exceed the max count comment list count 1000`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.comment.listCountExceeded',
          },
        }
      );
    }

    if (!(await this.isRecordAlive(tableId, recordId))) {
      return { comments: [], nextCursor: null };
    }

    const takeWithDirection = direction === 'forward' ? -(take + 1) : take + 1;

    const rawComments = await this.prismaService.comment.findMany({
      where: {
        recordId,
        tableId,
        deletedTime: null,
      },
      orderBy: [{ createdTime: 'asc' }],
      take: takeWithDirection,
      skip: cursor ? (includeCursor ? 0 : 1) : 0,
      cursor: cursor ? { id: cursor } : undefined,
      select: {
        id: true,
        content: true,
        createdBy: true,
        createdTime: true,
        lastModifiedTime: true,
        quoteId: true,
        reaction: true,
      },
    });

    const hasNextPage = rawComments.length > take;

    const nextCursor = hasNextPage
      ? direction === 'forward'
        ? rawComments.shift()?.id
        : rawComments.pop()?.id
      : null;

    const parsedComments = rawComments.map((comment) => ({
      ...comment,
      content: comment.content ? (JSON.parse(comment.content) as ICommentContent) : null,
      reaction: comment.reaction ? (JSON.parse(comment.reaction) as ICommentReaction) : null,
    }));

    const images: { path: string; author: string }[] = [];
    const mentionUserIds: Set<string> = new Set();

    for (let i = 0; i < parsedComments.length; i++) {
      const { content, reaction, createdBy } = parsedComments[i];
      const context = await this.collectionsContext(content);
      mentionUserIds.add(createdBy);
      context.imagePaths.forEach((path) => images.push({ path, author: createdBy }));
      context.mentionUserIds.forEach((id) => mentionUserIds.add(id));
      reaction?.forEach((item) => {
        item.user.forEach((id) => mentionUserIds.add(id));
      });
    }
    const imagePathMap = await this.getPresignedUrlMap(images);
    const mentionUserMap = await this.getUserInfoMap(Array.from(mentionUserIds));
    const comments: ICommentVo[] = [];
    for (let i = 0; i < parsedComments.length; i++) {
      const { createdTime, lastModifiedTime, content, quoteId, reaction, ...rest } =
        parsedComments[i];
      const fullContent =
        (await this.additionalContentContext(content, {
          author: parsedComments[i].createdBy,
          imagePathMap,
          mentionUserMap,
        })) || [];
      const fullCreatedBy = mentionUserMap[parsedComments[i].createdBy];
      comments.push({
        ...rest,
        reaction: reaction?.map((item) => ({
          reaction: item.reaction,
          user: item.user.map((id) => mentionUserMap[id]).filter(Boolean),
        })),
        quoteId: quoteId || undefined,
        content: fullContent,
        createdBy: fullCreatedBy,
        lastModifiedTime: lastModifiedTime?.toISOString(),
        createdTime: createdTime.toISOString(),
      });
    }
    return {
      comments,
      nextCursor,
    };
  }

  async filterCommentContent(content: ICommentContent) {
    return content.map((item) => {
      if (item.type === CommentNodeType.Img) {
        const { url, ...rest } = item;
        return rest;
      }
      if (item.type === CommentNodeType.Paragraph) {
        const { children, ...rest } = item;
        return {
          ...rest,
          children: children.map((child) => {
            if (child.type === CommentNodeType.Mention) {
              const { name, avatar, ...rest } = child;
              return {
                ...rest,
              };
            }
            return child;
          }),
        };
      }
      return item;
    });
  }

  async createComment(tableId: string, recordId: string, createCommentRo: ICreateCommentRo) {
    await this.assertRecordAlive(tableId, recordId);
    await this.validateQuoteId(tableId, recordId, createCommentRo.quoteId);

    const id = generateCommentId();
    const content = await this.filterCommentContent(createCommentRo.content);
    const result = await this.prismaService.comment.create({
      data: {
        id,
        tableId,
        recordId,
        content: JSON.stringify(content),
        createdBy: this.cls.get('user.id'),
        quoteId: createCommentRo.quoteId,
        lastModifiedTime: null,
      },
    });

    await this.sendCommentNotify(tableId, recordId, id, {
      content: result.content,
      quoteId: result.quoteId,
    });

    this.sendCommentPatch(tableId, recordId, CommentPatchType.CreateComment, result);
    this.sendTableCommentPatch(tableId, recordId, CommentPatchType.CreateComment);
    // Comment rows name the comment, never its text.
    await this.audit.emitAtomic({
      action: 'table.record.comment.create',
      resourceId: id,
      params: {
        tableId,
        recordId,
        commentId: id,
        ...(createCommentRo.quoteId ? { quoteId: createCommentRo.quoteId } : {}),
      },
    });

    return {
      ...result,
      content: result.content ? JSON.parse(result.content) : null,
    };
  }

  async updateComment(
    tableId: string,
    recordId: string,
    commentId: string,
    updateCommentRo: IUpdateCommentRo
  ) {
    await this.assertRecordAlive(tableId, recordId);
    const updateResult = await this.prismaService.comment.updateMany({
      where: {
        ...this.getCommentScopeWhere(tableId, recordId, commentId),
        createdBy: this.cls.get('user.id'),
      },
      data: {
        content: JSON.stringify(updateCommentRo.content),
        lastModifiedTime: new Date().toISOString(),
      },
    });

    if (!updateResult.count) {
      this.throwCommentNotFound();
    }

    const result = await this.prismaService.comment.findFirst({
      where: this.getCommentScopeWhere(tableId, recordId, commentId),
      select: {
        id: true,
        quoteId: true,
        content: true,
      },
    });

    if (!result) {
      this.throwCommentNotFound();
    }

    this.sendCommentPatch(tableId, recordId, CommentPatchType.UpdateComment, result);
    await this.sendCommentNotify(tableId, recordId, commentId, {
      quoteId: result.quoteId,
      content: result.content,
    });
    await this.audit.emitAtomic({
      action: 'table.record.comment.update',
      resourceId: commentId,
      params: { tableId, recordId, commentId },
    });
  }

  // Base creators and owners moderate the thread: they may delete anyone's comment,
  // including ones written as App Robot. Checked against the base role rather than
  // cls.permissions, which AuthorityGuard widens to Creator for unrestricted users.
  private async canDeleteOthersComments(tableId: string) {
    const permissions = await this.permissionService.getPermissions(
      tableId,
      this.cls.get('accessTokenId')
    );
    return permissions.includes('table|update');
  }

  async deleteComment(tableId: string, recordId: string, commentId: string) {
    const scopeWhere = this.getCommentScopeWhere(tableId, recordId, commentId);
    const data = { deletedTime: new Date().toISOString() };
    let result = await this.prismaService.comment.updateMany({
      where: { ...scopeWhere, createdBy: this.cls.get('user.id') },
      data,
    });

    if (!result.count && (await this.canDeleteOthersComments(tableId))) {
      result = await this.prismaService.comment.updateMany({ where: scopeWhere, data });
    }

    if (!result.count) {
      this.throwCommentNotFound();
    }

    this.sendCommentPatch(tableId, recordId, CommentPatchType.DeleteComment, { id: commentId });
    this.sendTableCommentPatch(tableId, recordId, CommentPatchType.DeleteComment);
    await this.audit.emitAtomic({
      action: 'table.record.comment.delete',
      resourceId: commentId,
      params: { tableId, recordId, commentId },
    });
  }

  async deleteCommentReaction(
    tableId: string,
    recordId: string,
    commentId: string,
    reactionRo: { reaction: string }
  ) {
    const commentRaw = await this.getCommentReactionById(tableId, recordId, commentId);
    if (!commentRaw) {
      this.throwCommentNotFound();
    }

    const { reaction } = reactionRo;
    let data: ICommentReaction = [];

    if (commentRaw.reaction) {
      const emojis = JSON.parse(commentRaw.reaction) as NonNullable<ICommentReaction>;
      const index = emojis.findIndex((item) => item.reaction === reaction);
      if (index > -1) {
        const newUser = emojis[index].user.filter((item) => item !== this.cls.get('user.id'));
        if (newUser.length === 0) {
          emojis.splice(index, 1);
        } else {
          emojis.splice(index, 1, {
            reaction,
            user: newUser,
          });
        }
        data = [...emojis];
      }
    }

    const result = await this.prismaService.comment.updateMany({
      where: this.getCommentScopeWhere(tableId, recordId, commentId),
      data: {
        reaction: data.length ? JSON.stringify(data) : null,
        lastModifiedTime: commentRaw.lastModifiedTime,
      },
    });

    if (!result.count) {
      this.throwCommentNotFound();
    }

    this.sendCommentPatch(tableId, recordId, CommentPatchType.DeleteReaction, { id: commentId });
  }

  async createCommentReaction(
    tableId: string,
    recordId: string,
    commentId: string,
    reactionRo: { reaction: string }
  ) {
    await this.assertRecordAlive(tableId, recordId);
    const commentRaw = await this.getCommentReactionById(tableId, recordId, commentId);
    if (!commentRaw) {
      this.throwCommentNotFound();
    }

    const { reaction } = reactionRo;
    let data: ICommentVo['reaction'];

    if (commentRaw.reaction) {
      const emojis = JSON.parse(commentRaw.reaction) as NonNullable<ICommentVo['reaction']>;
      const index = emojis.findIndex((item) => item.reaction === reaction);
      if (index > -1) {
        emojis.splice(index, 1, {
          reaction,
          // Sonar S8907: lodash's uniq typing keeps this union assignable to the reaction user list
          user: uniq([...emojis[index].user, this.cls.get('user.id')]), // NOSONAR typescript:S8907
        });
      } else {
        emojis.push({
          reaction,
          user: [this.cls.get('user.id')],
        });
      }
      data = [...emojis];
    } else {
      data = [
        {
          reaction,
          user: [this.cls.get('user.id')],
        },
      ];
    }

    const result = await this.prismaService.comment.updateMany({
      where: this.getCommentScopeWhere(tableId, recordId, commentId),
      data: {
        reaction: JSON.stringify(data),
        lastModifiedTime: commentRaw.lastModifiedTime,
      },
    });

    if (!result.count) {
      this.throwCommentNotFound();
    }

    await this.sendCommentPatch(tableId, recordId, CommentPatchType.CreateReaction, {
      id: commentId,
    });
    await this.sendCommentNotify(tableId, recordId, commentId, {
      quoteId: commentRaw.quoteId,
      content: commentRaw.content,
    });
  }

  /** The caller's own subscription, never that of another member. */
  async getSubscribeDetail(tableId: string, recordId: string) {
    if (!(await this.isRecordAlive(tableId, recordId))) {
      return null;
    }

    return this.prismaService.commentSubscription.findFirst({
      where: { tableId, recordId, createdBy: this.cls.get('user.id') },
      select: {
        tableId: true,
        recordId: true,
        createdBy: true,
      },
    });
  }

  async subscribeComment(tableId: string, recordId: string) {
    await this.assertRecordAlive(tableId, recordId);
    const subscription = { tableId, recordId, createdBy: this.cls.get('user.id') };
    const { count: subscribed } = await this.prismaService.commentSubscription.createMany({
      data: [subscription],
      skipDuplicates: true,
    });
    if (subscribed) return;

    // Subscribing again, from another tab or by a double click, leaves the subscription as it is
    const wasSubscribed = await this.prismaService.commentSubscription.count({
      where: subscription,
    });
    // The unique index still allows a record one subscriber. It can take in the user once no
    // instance is left that unsubscribes by record alone, as that would remove everyone's.
    if (!wasSubscribed) {
      throw new CustomHttpException(
        'A record takes one subscriber for now, and the place was taken',
        HttpErrorCode.CONFLICT
      );
    }
  }

  async unsubscribeComment(tableId: string, recordId: string) {
    await this.prismaService.commentSubscription.deleteMany({
      where: { tableId, recordId, createdBy: this.cls.get('user.id') },
    });
  }

  async getTableCommentCount(tableId: string, recordIds: string[]) {
    if (!recordIds.length) {
      return [];
    }

    const result = await this.prismaService.comment.groupBy({
      by: ['recordId'],
      where: {
        recordId: {
          in: recordIds,
        },
        tableId,
        deletedTime: null,
      },
      _count: {
        ['recordId']: true,
      },
    });

    return result.map(({ _count: { recordId: count }, recordId }) => ({
      recordId,
      count,
    }));
  }

  async getRecordCommentCount(tableId: string, recordId: string) {
    if (!(await this.isRecordAlive(tableId, recordId))) {
      return { count: 0 };
    }

    const result = await this.prismaService.comment.count({
      where: {
        tableId,
        recordId,
        deletedTime: null,
      },
    });

    return {
      count: result,
    };
  }

  private async getCommentReactionById(tableId: string, recordId: string, commentId: string) {
    return await this.prismaService.comment.findFirst({
      where: this.getCommentScopeWhere(tableId, recordId, commentId),
      select: {
        reaction: true,
        lastModifiedTime: true,
        quoteId: true,
        content: true,
      },
    });
  }

  private async sendCommentNotify(
    tableId: string,
    recordId: string,
    commentId: string,
    notifyVo: { quoteId: string | null; content: string | null }
  ) {
    const { quoteId, content } = notifyVo;
    const { id: fromUserId, name: fromUserName } = this.cls.get('user');
    const relativeUsers: string[] = [];

    if (quoteId) {
      const { createdBy: quoteCommentCreator } =
        (await this.prismaService.comment.findFirst({
          where: this.getCommentScopeWhere(tableId, recordId, quoteId),
          select: {
            createdBy: true,
          },
        })) || {};
      quoteCommentCreator && relativeUsers.push(quoteCommentCreator);
    }

    const mentionUsers = this.getMentionUserByContent(content);

    if (mentionUsers.length) {
      relativeUsers.push(...mentionUsers);
    }

    const { baseId, name: tableName } =
      (await this.prismaService.tableMeta.findFirst({
        where: {
          id: tableId,
        },
        select: {
          baseId: true,
          name: true,
        },
      })) || {};

    const { id: fieldId } =
      (await this.prismaService.field.findFirst({
        where: {
          tableId,
          isPrimary: true,
        },
        select: {
          id: true,
        },
      })) || {};

    if (!baseId || !fieldId) {
      return;
    }

    const { name: baseName } = await this.prismaService.base.findUniqueOrThrow({
      where: {
        id: baseId,
      },
      select: {
        name: true,
      },
    });

    let recordName: unknown = '';
    try {
      const record = await this.recordService.getRecord(tableId, recordId, {
        projection: [fieldId],
        fieldKeyType: FieldKeyType.Id,
        cellFormat: CellFormat.Text,
      });
      recordName = record.fields[fieldId];
    } catch (error) {
      this.logger.warn(
        `Failed to read primary field ${fieldId} for comment notification on ${tableId}/${recordId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    const notifyUsers = await this.prismaService.commentSubscription.findMany({
      where: {
        tableId,
        recordId,
      },
      select: {
        createdBy: true,
      },
    });

    const candidateUserIds = Array.from(
      new Set([...notifyUsers.map(({ createdBy }) => createdBy), ...relativeUsers])
    ).filter((userId) => userId !== fromUserId);

    if (!candidateUserIds.length) {
      return;
    }

    // Mentions carry raw user ids. Check membership here and row access at delivery.
    const collaborators = await this.collaboratorService.getUserCollaboratorsByTableId(tableId, {
      containsIn: { keys: ['id'], values: candidateUserIds },
    });
    const collaboratorIds = new Set(collaborators.map(({ id }) => id));
    const subscribeUsersIds = candidateUserIds.filter((userId) => collaboratorIds.has(userId));

    const message: ILocalization<I18nPath> = {
      i18nKey: 'common.email.templates.notify.recordComment.message',
      context: {
        fromUserName,
        recordName: recordName ?? '',
        tableName,
        baseName: baseDisplayName(baseName),
      },
    };

    subscribeUsersIds.forEach((userId) => {
      void this.notificationService
        .sendCommentNotify({
          baseId,
          tableId,
          recordId,
          commentId,
          toUserId: userId,
          message,
          fromUserId,
        })
        .catch((error) => {
          this.logger.warn(`Comment notification failed for ${commentId}: ${String(error)}`);
        });
    });
  }

  private getMentionUserByContent(commentContentRaw: string | null) {
    if (!commentContentRaw) {
      return [];
    }

    const commentContent = JSON.parse(commentContentRaw) as ICommentContent;

    return commentContent
      .filter(
        // so strange that infer automatically error
        (comment): comment is IParagraphCommentContent => comment.type === CommentNodeType.Paragraph
      )
      .flatMap((paragraphNode) => paragraphNode.children)
      .filter((lineNode) => lineNode.type === CommentNodeType.Mention)
      .map((mentionNode) => mentionNode.value) as string[];
  }

  private createCommentPresence(tableId: string, recordId: string) {
    const channel = getCommentChannel(tableId, recordId);
    const presence = this.shareDbService.connect().getPresence(channel);
    return presence.create(channel);
  }

  private async sendCommentPatch(
    tableId: string,
    recordId: string,
    type: CommentPatchType,
    data: Record<string, unknown>
  ) {
    const localPresence = this.createCommentPresence(tableId, recordId);
    const commentId = data.id as string;
    let finalData: ICommentVo | null | { id: string } = null;

    if (
      [
        CommentPatchType.CreateComment,
        CommentPatchType.CreateReaction,
        CommentPatchType.UpdateComment,
        CommentPatchType.DeleteReaction,
      ].includes(type)
    ) {
      finalData = await this.getCommentDetail(tableId, recordId, commentId);
    }

    if (type === CommentPatchType.DeleteComment) {
      finalData = {
        ...finalData,
        id: commentId,
      };
    }

    localPresence.submit(
      {
        type: type,
        data: finalData,
      },
      (error) => {
        error && this.logger.error('Comment patch presence error: ', error);
      }
    );
  }

  private sendTableCommentPatch(tableId: string, recordId: string, type: CommentPatchType) {
    const channel = getTableCommentChannel(tableId);
    const presence = this.shareDbService.connect().getPresence(channel);
    const localPresence = presence.create(channel);

    localPresence.submit(
      {
        type,
        data: {
          recordId,
        },
      },
      (error) => {
        error && this.logger.error('Comment patch presence error: ', error);
      }
    );
  }
}
