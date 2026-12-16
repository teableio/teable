import { Injectable } from '@nestjs/common';
import { PrismaService } from '@teable/db-main-prisma';
import { ClsService } from 'nestjs-cls';
import type { IPerformanceCacheStore } from '../../performance-cache';
import { PerformanceCache, PerformanceCacheService } from '../../performance-cache';
import { generateCollaboratorCacheKey } from '../../performance-cache/generate-keys';
import type { IClsStore } from '../../types/cls';
import { dateToIso } from '../../utils/date-to-iso';
import { clearCache } from './helper';

@Injectable()
export class CollaboratorModel {
  constructor(
    private readonly prismaService: PrismaService,
    protected readonly performanceCacheService: PerformanceCacheService,
    private readonly cls: ClsService<IClsStore>
  ) {
    // Read the keys before the write, so that args the cache keys cannot be read from (such as
    // `resourceId: { in: undefined }`, which Prisma ignores) fail before anything is written.
    this.prismaService.onModelWrite('Collaborator', (event) => {
      const clearCacheKeys: (keyof IPerformanceCacheStore)[] = [];
      const { operation, args } = event;
      if (operation.includes('update') || operation.includes('delete') || operation === 'upsert') {
        const resourceId = args?.where?.resourceId;
        if (typeof resourceId === 'string') {
          clearCacheKeys.push(generateCollaboratorCacheKey(resourceId));
        } else if (typeof resourceId === 'object' && 'in' in resourceId) {
          const resourceIds = resourceId.in as string[];
          clearCacheKeys.push(...resourceIds.map(generateCollaboratorCacheKey));
        }
        const compositeResourceId =
          args?.where?.resourceType_resourceId_principalId_principalType?.resourceId;
        if (compositeResourceId) {
          clearCacheKeys.push(generateCollaboratorCacheKey(compositeResourceId));
        }
      }

      if (operation.includes('create')) {
        const createData = args?.data;
        if (Array.isArray(createData)) {
          clearCacheKeys.push(
            ...createData.map(({ resourceId }) => generateCollaboratorCacheKey(resourceId))
          );
        } else {
          clearCacheKeys.push(generateCollaboratorCacheKey(createData.resourceId));
        }
      }
      return () => clearCache(event, clearCacheKeys, this.performanceCacheService, this.cls);
    });
  }

  @PerformanceCache({
    ttl: 60 * 5,
    statsType: 'collaborator',
    keyGenerator: generateCollaboratorCacheKey,
  })
  async getCollaboratorRawByResourceId(resourceId: string) {
    const res = await this.prismaService.collaborator.findMany({
      where: {
        resourceId: resourceId,
      },
    });
    return res.map((item) => dateToIso(item));
  }
}
