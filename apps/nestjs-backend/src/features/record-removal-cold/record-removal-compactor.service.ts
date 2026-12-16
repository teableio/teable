import { Injectable, Logger } from '@nestjs/common';
import { DataDbClientManager } from '../../global/data-db-client-manager.service';
import {
  CompactionSkipReason,
  planMonthCompaction,
  supersededKeys,
  swapCompactedStatsEntries,
} from '../cold-archive/compaction';
import { expireColdMonths, readColdExpiryDryRun } from '../cold-archive/retention';
import type { ListedColdPart } from '../cold-archive/storage-ops';
import { ExternalRowSorter, SortMemoryBudget } from './external-sort';
import { truncateRemovalRow } from './part-codec';
import type {
  ColdRemovalReason,
  IColdRemovalRow,
  IParsedPartKey,
  ITableColdStats,
} from './part-codec';
import { PartWriter } from './part-writer';
import { RecordRemovalColdStorageService } from './record-removal-cold-storage.service';
import { recordRemovalColdConfig } from './record-removal-cold.config';
import type { IRemovalTombstoneMap } from './record-removal-tombstone.service';
import { isTombstonedAt, RecordRemovalTombstoneService } from './record-removal-tombstone.service';

export interface ICompactMonthOptions {
  force?: boolean;
  /** the month's parts when the caller already listed them (compactTable); listed here otherwise */
  parts?: IParsedPartKey[];
}

export interface ICompactMonthResult {
  tableId: string;
  reason: ColdRemovalReason;
  yyyymm: string;
  inputParts: number;
  outputParts: number;
  rows: number;
  // tombstoned rows physically dropped from the rewritten month parts
  tombstonedRows: number;
  skippedReason?: string;
  durationMs: number;
}

// Merges the day parts of one (table, reason, month) — plus any existing
// month parts, so late flushes after a previous compaction fold in — into
// fresh month parts, deduplicated by row id and canonically ordered via an
// external sort. Input parts are read sequentially to EOF and NO input
// ordering is assumed, which also makes compaction the repair tool for parts
// written under a mismatched order. Idempotent: healing removes every key of
// the month not written by the final run, and the read path dedups by id
// during any transition window.
//
// Tombstone filtering: the month rewrite is where restored/purged rows get
// physically dropped from the parts (readers already filter them; this
// reclaims the bytes and rebuilds stats/bloom without them). Tombstone rows
// are NOT deleted afterwards — day parts of the current month or other months
// may still hold copies of the same record, and only the tombstone keeps them
// invisible. GC needs an "every part of the table confirmed clean" check;
// deferred (the tombstone table stays tiny, see the tombstone service).
@Injectable()
export class RecordRemovalCompactorService {
  private readonly logger = new Logger(RecordRemovalCompactorService.name);

  constructor(
    private readonly coldStorage: RecordRemovalColdStorageService,
    private readonly dataDbClientManager: DataDbClientManager,
    private readonly tombstoneService: RecordRemovalTombstoneService
  ) {}

  // delete the deleted/ months past retention (archived/ never expires), then
  // compact every closed month of a table, both reason prefixes; the current
  // month is reported as open, not compacted
  async compactTable(tableId: string): Promise<ICompactMonthResult[]> {
    const now = new Date();
    const currentMonth = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const results: ICompactMonthResult[] = [];
    const partsByReason = await this.coldStorage.listTableParts(tableId);
    for (const [reason, partsByMonth] of partsByReason) {
      const expired =
        reason === 'deleted'
          ? await this.expireDeletedMonths(tableId, partsByMonth, now)
          : new Set<string>();
      for (const [yyyymm, parts] of partsByMonth) {
        if (expired.has(yyyymm)) continue;
        if (yyyymm >= currentMonth) {
          results.push({
            tableId,
            reason,
            yyyymm,
            inputParts: parts.length,
            outputParts: 0,
            rows: 0,
            tombstonedRows: 0,
            durationMs: 0,
            skippedReason: CompactionSkipReason.OpenMonth,
          });
          continue;
        }
        results.push(await this.compactMonth(tableId, reason, yyyymm, { parts }));
      }
    }
    return results;
  }

  async compactMonth(
    tableId: string,
    reason: ColdRemovalReason,
    yyyymm: string,
    options?: ICompactMonthOptions
  ): Promise<ICompactMonthResult> {
    const startedAt = Date.now();
    const config = recordRemovalColdConfig();
    const parts =
      options?.parts ?? (await this.coldStorage.listMonthParts(tableId, reason, yyyymm));
    const plan = planMonthCompaction(parts, { force: options?.force });

    const base: Omit<ICompactMonthResult, 'skippedReason'> = {
      tableId,
      reason,
      yyyymm,
      inputParts: plan.inputParts,
      outputParts: 0,
      rows: 0,
      tombstonedRows: 0,
      durationMs: 0,
    };
    if (plan.skippedReason) {
      return { ...base, durationMs: Date.now() - startedAt, skippedReason: plan.skippedReason };
    }

    const { inputs, startSeq } = plan;
    const writer = new PartWriter({
      store: this.coldStorage.partStore,
      rootDir: this.coldStorage.rootDir,
      tableId,
      reason,
      bucket: { yyyymm, kind: 'month' },
      partUncompressedBytes: config.partUncompressedBytes,
      startSeq,
    });

    const { rows, tombstonedRows } = await this.mergeInputs(
      inputs,
      writer,
      (ids) => this.loadTombstones(tableId, reason, ids),
      new SortMemoryBudget(config.sortMemoryBudgetBytes),
      config.sortMergeFanIn,
      config.truncateFieldUnits,
      config.truncateRowUnits
    );
    const entries = await writer.finish();

    const stats: ITableColdStats = (await this.coldStorage.readStats(tableId, reason)) ?? {
      version: 1,
      tableId,
      reason,
      parts: {},
    };
    swapCompactedStatsEntries(stats.parts, inputs, entries);
    await this.coldStorage.writeStats(tableId, reason, stats);

    const staleKeys = supersededKeys(inputs, entries);
    await this.coldStorage.deleteKeys(staleKeys);

    this.logger.log(
      `compacted ${tableId}/${reason}/${yyyymm}: ${inputs.length} part(s) -> ${entries.length}, rows=${rows}` +
        (tombstonedRows ? `, tombstoned=${tombstonedRows} dropped` : '')
    );
    return {
      ...base,
      outputParts: entries.length,
      rows,
      tombstonedRows,
      durationMs: Date.now() - startedAt,
    };
  }

  private async expireDeletedMonths(
    tableId: string,
    partsByMonth: Map<string, ListedColdPart<IParsedPartKey>[]>,
    now: Date
  ): Promise<Set<string>> {
    return expireColdMonths({
      category: 'record-removal-deleted',
      scope: tableId,
      partsByMonth,
      retentionDays: recordRemovalColdConfig().deletedColdRetentionDays,
      dryRun: readColdExpiryDryRun(),
      logger: this.logger,
      now,
      dropFromStats: async (keys) => {
        const stats = await this.coldStorage.readStats(tableId, 'deleted');
        if (!stats) return;
        for (const key of keys) delete stats.parts[key];
        await this.coldStorage.writeStats(tableId, 'deleted', stats);
      },
      deleteMonth: (_yyyymm, keys) => this.coldStorage.deleteKeys(keys),
    });
  }

  // Tombstones live in the table's data db (next to record_trash). Loading
  // fails open to an empty map: dropping tombstoned rows is a space
  // optimization — readers filter them regardless — so an unreachable tenant
  // db (or a table hard-deleted with cold data left behind) must not fail the
  // month merge; the next compaction retries the drop.
  private async loadTombstones(
    tableId: string,
    reason: ColdRemovalReason,
    ids: string[]
  ): Promise<IRemovalTombstoneMap> {
    try {
      const dataPrisma = await this.dataDbClientManager.dataPrismaForTable(tableId);
      return await this.tombstoneService.loadTombstonedRecordIds(
        dataPrisma,
        tableId,
        reason === 'deleted' ? dataPrisma : undefined,
        ids
      );
    } catch (error) {
      this.logger.warn(
        `tombstone load failed for ${tableId}; compacting without the drop: ${error instanceof Error ? error.message : error}`
      );
      return new Map();
    }
  }

  // external sort + id-dedup: inputs are read one at a time, order-agnostic
  private async mergeInputs(
    inputs: IParsedPartKey[],
    writer: PartWriter,
    loadTombstones: (ids: string[]) => Promise<IRemovalTombstoneMap>,
    sortBudget: SortMemoryBudget,
    mergeFanIn: number,
    truncateFieldUnits: number,
    truncateRowUnits: number
  ): Promise<{ rows: number; tombstonedRows: number }> {
    // one sorter per month here (months compact serially), but a fat-row
    // month can still out-weigh the 50k row cap — the byte budget bounds it
    const sorter = new ExternalRowSorter(undefined, sortBudget, mergeFanIn);
    let tombstonedRows = 0;
    const batch: IColdRemovalRow[] = [];
    const flush = async () => {
      const tombstones = await loadTombstones(batch.map((row) => row.recordId));
      for (const row of batch) {
        if (isTombstonedAt(tombstones, row.recordId, row.removedTime, row.operationId)) {
          tombstonedRows++;
        } else {
          await sorter.add(
            truncateFieldUnits || truncateRowUnits
              ? truncateRemovalRow(row, truncateFieldUnits, truncateRowUnits)
              : row
          );
        }
      }
      batch.length = 0;
    };
    try {
      for (const input of inputs) {
        for await (const item of this.coldStorage.iterateRows(input.key)) {
          if (!item.row) continue;
          batch.push(item.row);
          if (batch.length >= 128) await flush();
        }
      }
      if (batch.length) await flush();
      let rows = 0;
      await sorter.drainTo(async (row) => {
        await writer.add(row);
        rows += 1;
      });
      return { rows, tombstonedRows };
    } finally {
      await sorter.cleanup();
    }
  }
}
