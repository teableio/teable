import { Injectable } from '@nestjs/common';
import { PrismaService } from '@teable/db-main-prisma';
import { ClsService } from 'nestjs-cls';
import type { IPerformanceCacheStore } from '../../performance-cache';
import { PerformanceCache, PerformanceCacheService } from '../../performance-cache';
import { generateUserCacheKey } from '../../performance-cache/generate-keys';
import type { IClsStore } from '../../types/cls';
import { dateToIso } from '../../utils/date-to-iso';
import { clearCache } from './helper';

@Injectable()
export class UserModel {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly performanceCacheService: PerformanceCacheService,
    private readonly cls: ClsService<IClsStore>
  ) {
    // Read the keys before the write, clear them after it. Bulk writes name their users with
    // `id: { in: [...] }`; as for collaborators, `in: undefined` fails before anything is written.
    this.prismaService.onModelWrite('User', (event) => {
      const clearCacheKeys: (keyof IPerformanceCacheStore)[] = [];
      if (event.operation.includes('update') || event.operation.includes('delete')) {
        const whereId = event.args?.where?.id;
        if (typeof whereId === 'string') {
          clearCacheKeys.push(generateUserCacheKey(whereId));
        } else if (typeof whereId === 'object' && whereId !== null && 'in' in whereId) {
          const userIds = whereId.in as string[];
          clearCacheKeys.push(...userIds.map(generateUserCacheKey));
        }
      }
      return () => clearCache(event, clearCacheKeys, this.performanceCacheService, this.cls);
    });
  }

  @PerformanceCache({
    ttl: 30,
    keyGenerator: generateUserCacheKey,
    preventConcurrent: false,
    statsType: 'user',
  })
  async getUserRawById(id: string) {
    const res = await this.prismaService.txClient().user.findUnique({
      where: { id, deletedTime: null },
    });
    if (!res) {
      return null;
    }
    return dateToIso(res);
  }
}
