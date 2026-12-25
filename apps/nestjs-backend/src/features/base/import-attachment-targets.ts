import { UploadType } from '@teable/openapi';
import StorageAdapter from '../attachments/plugins/adapter';
import { parseImportAttachmentEntryName } from './utils';

export interface IImportAttachmentStore {
  hasToken(token: string): Promise<boolean>;
  hasObject(path: string): Promise<boolean>;
}

export type IImportAttachmentTarget =
  | { path: string; extension: string }
  | { skipped: 'invalid name' | 'already exists' };

/**
 * Where the files of one archive are stored; keep one instance per archive. An archive names its
 * own files, so an import only adds objects and never replaces one: a name that is taken is
 * skipped, and a thumbnail is stored only for a file of this archive or for a key nothing uses.
 * A new file does not vouch for its thumbnails: old ones can be stored where no file is.
 *
 * The attachments table alone does not tell what is taken: files uploaded by older versions may be
 * stored under their hash instead of their token. So the storage is asked too.
 */
export class ImportAttachmentTargets {
  /** Paths given to entries of this archive. */
  private readonly added = new Set<string>();

  constructor(private readonly store: IImportAttachmentStore) {}

  async resolve(entryName: string): Promise<IImportAttachmentTarget> {
    const parsed = parseImportAttachmentEntryName(entryName);
    if (!parsed) {
      return { skipped: 'invalid name' };
    }
    const { key, sourceKey, extension } = parsed;
    const path = this.toPath(key);
    if (this.added.has(path) || (await this.isTaken(sourceKey, path))) {
      return { skipped: 'already exists' };
    }
    this.added.add(path);
    return { path, extension };
  }

  private async isTaken(sourceKey: string, path: string) {
    const sourcePath = this.toPath(sourceKey);
    const isSourceTaken =
      !this.added.has(sourcePath) &&
      ((await this.store.hasToken(sourceKey)) || (await this.store.hasObject(sourcePath)));
    return isSourceTaken || (path !== sourcePath && (await this.store.hasObject(path)));
  }

  private toPath(key: string) {
    return `${StorageAdapter.getDir(UploadType.Table)}/${key}`;
  }
}
