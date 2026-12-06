import type { INestApplication } from '@nestjs/common';
import type { ICreateBaseVo, ICreateSpaceVo } from '@teable/openapi';
import {
  createBase,
  createSpace,
  createTable,
  deleteBase,
  deleteSpace,
  getBaseList,
  getTableList,
  updateBaseOrder,
  updateTableOrder,
} from '@teable/openapi';
import { initApp } from './utils/init-app';

describe('table and base order update (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('table', () => {
    const spaceId = globalThis.testConfig.spaceId;
    let base: ICreateBaseVo;

    beforeEach(async () => {
      base = (await createBase({ spaceId, name: 'base1' })).data;
    });

    afterEach(async () => {
      await deleteBase(base.id);
    });

    it('should update table order', async () => {
      const table1 = {
        id: (await createTable(base.id)).data.id,
      };
      const table2 = {
        id: (await createTable(base.id)).data.id,
      };
      const table3 = {
        id: (await createTable(base.id)).data.id,
      };

      await updateTableOrder(base.id, table3.id, { anchorId: table2.id, position: 'before' });
      const tables = (await getTableList(base.id)).data;
      expect(tables).toMatchObject([table1, table3, table2]);

      await updateTableOrder(base.id, table3.id, { anchorId: table1.id, position: 'before' });
      const tables2 = (await getTableList(base.id)).data;
      expect(tables2).toMatchObject([table3, table1, table2]);

      await updateTableOrder(base.id, table3.id, { anchorId: table1.id, position: 'after' });
      const tables3 = (await getTableList(base.id)).data;
      expect(tables3).toMatchObject([table1, table3, table2]);

      await updateTableOrder(base.id, table3.id, { anchorId: table2.id, position: 'after' });
      const tables4 = (await getTableList(base.id)).data;
      expect(tables4).toMatchObject([table1, table2, table3]);
    });
  });

  describe('base', () => {
    let space: ICreateSpaceVo;

    beforeEach(async () => {
      space = (await createSpace({})).data;
    });

    afterEach(async () => {
      await deleteSpace(space.id);
    });

    it('should update base order', async () => {
      const base1 = {
        id: (await createBase({ spaceId: space.id })).data.id,
      };
      const base2 = {
        id: (await createBase({ spaceId: space.id })).data.id,
      };
      const base3 = {
        id: (await createBase({ spaceId: space.id })).data.id,
      };

      await updateBaseOrder({ baseId: base3.id, anchorId: base2.id, position: 'before' });
      const bases = (await getBaseList({ spaceId: space.id })).data;
      expect(bases).toMatchObject([base1, base3, base2]);

      await updateBaseOrder({ baseId: base3.id, anchorId: base1.id, position: 'before' });
      const bases2 = (await getBaseList({ spaceId: space.id })).data;
      expect(bases2).toMatchObject([base3, base1, base2]);

      await updateBaseOrder({ baseId: base3.id, anchorId: base1.id, position: 'after' });
      const bases3 = (await getBaseList({ spaceId: space.id })).data;
      expect(bases3).toMatchObject([base1, base3, base2]);

      await updateBaseOrder({ baseId: base3.id, anchorId: base2.id, position: 'after' });
      const bases4 = (await getBaseList({ spaceId: space.id })).data;
      expect(bases4).toMatchObject([base1, base2, base3]);
    });
  });
});
