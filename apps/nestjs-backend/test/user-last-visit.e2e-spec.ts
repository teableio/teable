import type { INestApplication } from '@nestjs/common';
import type { IViewVo } from '@teable/core';
import { Role, ViewType } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ICreateBaseVo, ITableFullVo } from '@teable/openapi';
import {
  axios,
  BaseNodeResourceType,
  createBase,
  createBaseNode,
  createDashboard,
  createSpace,
  createTable,
  createView,
  CREATE_SPACE,
  deleteBase,
  deleteDashboard,
  deleteView,
  emailBaseInvitation,
  GET_USER_LAST_VISIT,
  GET_USER_LAST_VISIT_LIST_BASE,
  GET_USER_LAST_VISIT_LIST_BASE_NODE,
  GET_USER_LAST_VISIT_MAP,
  getUserLastVisit,
  getUserLastVisitBaseNode,
  getUserLastVisitListBase,
  getUserLastVisitListBaseNode,
  getUserLastVisitMap,
  LastVisitResourceType,
  moveBaseNode,
  PERMANENT_DELETE_SPACE,
  permanentDeleteSpace,
  UPDATE_USER_LAST_VISIT,
  updateUserLastVisit,
  urlBuilder,
  USER_ME,
  userLastVisitListBaseVoSchema,
} from '@teable/openapi';
import { isEmpty } from 'lodash';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { getViews, initApp, permanentDeleteBase, permanentDeleteTable } from './utils/init-app';

describe('OpenAPI OAuthController (e2e)', () => {
  let app: INestApplication;
  let table1: ITableFullVo;
  let table2: ITableFullVo;
  let view1: IViewVo;
  let base: ICreateBaseVo;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    base = await createBase({ spaceId: globalThis.testConfig.spaceId, name: 'base' }).then(
      (res) => res.data
    );
    table1 = await createTable(base.id, { name: 'table1' }).then((res) => res.data);
    table2 = await createTable(base.id, { name: 'table2' }).then((res) => res.data);
    view1 = await createView(table1.id, { type: ViewType.Grid, name: 'view2', order: 1 }).then(
      (res) => res.data
    );
  });

  afterAll(async () => {
    await permanentDeleteTable(base.id, table1.id);
    await permanentDeleteTable(base.id, table2.id);
    await deleteBase(base.id);
    await app.close();
  });

  it('should get default last visit', async () => {
    const res = await getUserLastVisit({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
    });

    expect(res.data).toEqual({
      resourceId: table1.id,
      childResourceId: table1.views[0].id,
      resourceType: LastVisitResourceType.Table,
    });
  });

  it('should get last visit', async () => {
    await updateUserLastVisit({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
      resourceId: table2.id,
    });

    const res = await getUserLastVisit({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
    });

    expect(res.data).toEqual({
      resourceId: table2.id,
      childResourceId: table2.views[0].id,
      resourceType: LastVisitResourceType.Table,
    });

    await updateUserLastVisit({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
      resourceId: table1.id,
    });

    const res2 = await getUserLastVisit({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
    });

    expect(res2.data).toEqual({
      resourceId: table1.id,
      childResourceId: table1.views[0].id,
      resourceType: LastVisitResourceType.Table,
    });
  });

  it('should get last visit with child resource', async () => {
    await updateUserLastVisit({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
      resourceId: table1.id,
      childResourceId: view1.id,
    });

    const res = await getUserLastVisit({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
    });

    expect(res.data).toEqual({
      resourceId: table1.id,
      childResourceId: view1.id,
      resourceType: LastVisitResourceType.Table,
    });

    const res2 = await getUserLastVisit({
      resourceType: LastVisitResourceType.View,
      parentResourceId: table1.id,
    });

    expect(res2.data).toEqual({
      resourceId: view1.id,
      resourceType: LastVisitResourceType.View,
    });
  });

  it('should fallback to default view when delete a view', async () => {
    await updateUserLastVisit({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
      resourceId: table1.id,
      childResourceId: view1.id,
    });

    await deleteView(table1.id, view1.id);

    const res = await getUserLastVisit({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
    });

    expect(res.data).toEqual({
      resourceId: table1.id,
      childResourceId: table1.views[0].id,
      resourceType: LastVisitResourceType.Table,
    });

    const res2 = await getUserLastVisit({
      resourceType: LastVisitResourceType.View,
      parentResourceId: table1.id,
    });

    expect(res2.data).toEqual({
      resourceId: table1.views[0].id,
      resourceType: LastVisitResourceType.View,
    });

    const res3 = await getUserLastVisitMap({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
    });

    expect(res3.data).toEqual({
      [table1.id]: {
        parentResourceId: table1.id,
        resourceId: table1.views[0].id,
        resourceType: LastVisitResourceType.View,
      },
      [table2.id]: {
        parentResourceId: table2.id,
        resourceId: table2.views[0].id,
        resourceType: LastVisitResourceType.View,
      },
    });
  });

  it('should fallback to default view when delete a view without any visit', async () => {
    await createView(table1.id, { type: ViewType.Grid, name: 'view2', order: 1 });

    await deleteView(table1.id, table1.views[0].id);
    const views = await getViews(table1.id);

    const res = await getUserLastVisit({
      resourceType: LastVisitResourceType.Table,
      parentResourceId: base.id,
    });

    expect(res.data).toEqual({
      resourceId: table1.id,
      childResourceId: views[0].id,
      resourceType: LastVisitResourceType.Table,
    });
  });

  it('opens the last visited table of the project, not one that is in another', async () => {
    const elsewhere = (await createTable(base.id, { name: 'elsewhere' })).data;
    const project = (await createBase({ spaceId: globalThis.testConfig.spaceId, name: 'project' }))
      .data;
    try {
      await createTable(project.id, { name: 'first' });
      const visited = (await createTable(project.id, { name: 'visited' })).data;
      for (const { id } of [visited, elsewhere]) {
        await updateUserLastVisit({
          resourceType: LastVisitResourceType.Table,
          resourceId: id,
          parentResourceId: project.id,
        });
      }
      // The latest visit names this project for a table of the other one
      const visits = await app.get(PrismaService).userLastVisit.findMany({
        where: { parentResourceId: project.id, resourceType: LastVisitResourceType.Table },
        orderBy: { lastVisitTime: 'desc' },
      });
      expect(visits.map(({ resourceId }) => resourceId)).toEqual([elsewhere.id, visited.id]);

      const { data } = await getUserLastVisit({
        resourceType: LastVisitResourceType.Table,
        parentResourceId: project.id,
      });
      expect(data).toEqual({
        resourceId: visited.id,
        childResourceId: visited.views[0].id,
        resourceType: LastVisitResourceType.Table,
      });
    } finally {
      await permanentDeleteBase(project.id);
      await permanentDeleteTable(base.id, elsewhere.id);
    }
  });

  // A table does not show it: moving one deletes its visits
  it('remembers a dashboard in the project it has been moved to', async () => {
    const { spaceId } = globalThis.testConfig;
    const from = (await createBase({ spaceId, name: 'from' })).data;
    const to = (await createBase({ spaceId, name: 'to' })).data;
    try {
      // What the project opens before any visit
      await createDashboard(to.id, { name: 'first' });
      const moved = { resourceType: BaseNodeResourceType.Dashboard, name: 'moved' } as const;
      const { id: nodeId, resourceId } = (await createBaseNode(from.id, moved)).data;
      const resourceType = LastVisitResourceType.Dashboard;
      await updateUserLastVisit({ resourceType, resourceId, parentResourceId: from.id });
      await moveBaseNode(from.id, nodeId, { targetBaseId: to.id });
      await updateUserLastVisit({ resourceType, resourceId, parentResourceId: to.id });

      const dashboard = await getUserLastVisit({ resourceType, parentResourceId: to.id });
      expect(dashboard.data).toEqual({ resourceType, resourceId });
      const node = await getUserLastVisitBaseNode({ parentResourceId: to.id });
      expect(node.data).toEqual({ resourceType, resourceId });
      const left = await getUserLastVisitBaseNode({ parentResourceId: from.id });
      expect(isEmpty(left.data)).toBe(true);
    } finally {
      await permanentDeleteBase(from.id);
      await permanentDeleteBase(to.id);
    }
  });

  it('should get last visit list base', async () => {
    const prisma = app.get(PrismaService);
    await prisma.userLastVisit.deleteMany({
      where: { resourceType: LastVisitResourceType.Base, resourceId: base.id },
    });

    // eslint-disable-next-line @typescript-eslint/naming-convention
    const base_21: ICreateBaseVo[] = [];

    for (let i = 0; i < 21; i++) {
      const base = await createBase({
        spaceId: globalThis.testConfig.spaceId,
        name: `base_${i}`,
      }).then((res) => res.data);
      base_21.push(base);
    }

    for (const base of base_21) {
      await updateUserLastVisit({
        resourceType: LastVisitResourceType.Base,
        parentResourceId: base.spaceId,
        resourceId: base.id,
      });
    }
    const unrelatedBase = await createBase({
      spaceId: globalThis.testConfig.spaceId,
      name: 'unrelated_base',
    }).then((res) => res.data);

    const res = await getUserLastVisitListBase();
    expect(res.data.list.some(({ resource }) => resource.id === unrelatedBase.id)).toEqual(true);
    const createdBaseIds = new Set(base_21.map(({ id }) => id));
    const createdBaseVisits = res.data.list.filter(({ resource }) =>
      createdBaseIds.has(resource.id)
    );

    for (const base of [...base_21, unrelatedBase]) {
      await permanentDeleteBase(base.id);
    }
    expect(userLastVisitListBaseVoSchema.safeParse(res.data).success).toEqual(true);
    expect(res.data.total).toEqual(res.data.list.length);
    expect(createdBaseVisits.length).toEqual(21);
    expect(createdBaseVisits[0].resource.id).toEqual(base_21[20].id);
    expect(createdBaseVisits[20].resource.id).toEqual(base_21[0].id);

    const res2 = await getUserLastVisitListBase();

    expect(res2.data.list.filter(({ resource }) => createdBaseIds.has(resource.id)).length).toEqual(
      0
    );

    const userLastVisit = await prisma.userLastVisit.findMany({
      where: {
        resourceType: LastVisitResourceType.Base,
        resourceId: { in: [...createdBaseIds] },
      },
    });
    expect(userLastVisit.length).toEqual(0);
  });

  it("opens a base's last visited dashboard and clears its visits once it is deleted", async () => {
    const prisma = app.get(PrismaService);
    const first = (await createDashboard(base.id, { name: 'first' })).data;
    const visited = (await createDashboard(base.id, { name: 'visited' })).data;
    await updateUserLastVisit({
      resourceType: LastVisitResourceType.Dashboard,
      parentResourceId: base.id,
      resourceId: visited.id,
    });

    const lastVisit = await getUserLastVisit({
      resourceType: LastVisitResourceType.Dashboard,
      parentResourceId: base.id,
    });
    expect(lastVisit.data?.resourceId).toBe(visited.id);

    await deleteDashboard(base.id, visited.id);
    // the delete event clears the visits on a later tick
    await vi.waitFor(async () => {
      const rows = await prisma.userLastVisit.findMany({ where: { resourceId: visited.id } });
      expect(rows).toHaveLength(0);
    });
    const fallback = await getUserLastVisit({
      resourceType: LastVisitResourceType.Dashboard,
      parentResourceId: base.id,
    });
    expect(fallback.data?.resourceId).toBe(first.id);
    await deleteDashboard(base.id, first.id);
  });

  // pentest IDOR-VULN-03: with no visit of their own, the lookups used to fall back to the
  // first table/view under any base or table id, including another tenant's.
  it('answers nothing about a base or table the caller cannot open', async () => {
    const outsider = await createNewUserAxios({
      email: `last-visit-outsider-${Date.now()}@test-last-visit.com`,
      password: '12345678a',
    });
    const lookups = [
      { resourceType: LastVisitResourceType.Table, parentResourceId: base.id },
      { resourceType: LastVisitResourceType.Dashboard, parentResourceId: base.id },
      { resourceType: LastVisitResourceType.View, parentResourceId: table1.id },
    ];
    for (const params of lookups) {
      const res = await outsider.get(GET_USER_LAST_VISIT, { params });
      expect(res.status).toBe(200);
      expect(isEmpty(res.data)).toBe(true);
    }
    const map = await outsider.get(GET_USER_LAST_VISIT_MAP, {
      params: { resourceType: LastVisitResourceType.Table, parentResourceId: base.id },
    });
    expect(map.data).toEqual({});
  });

  /** Visits the project as if it were in the given place, and makes sure the visit says so. */
  const visitBaseIn = async (http: typeof axios, parentResourceId: string) => {
    const visit = { resourceType: LastVisitResourceType.Base, resourceId: base.id };
    const where = { ...visit, userId: (await http.get(USER_ME)).data.id };
    await http.post(UPDATE_USER_LAST_VISIT, { ...visit, parentResourceId });
    const visits = await app.get(PrismaService).userLastVisit.findMany({ where });
    expect(visits).toMatchObject([{ parentResourceId }]);
  };

  it('lists the projects the caller can open, whatever space their visits name', async () => {
    const email = `last-visit-list-outsider-${Date.now()}@test-last-visit.com`;
    const outsider = await createNewUserAxios({ email, password: '12345678a' });
    const spaceId = (await outsider.post(CREATE_SPACE, { name: 'outsider space' })).data.id;
    try {
      for (const parentResourceId of [spaceId, base.spaceId, base.id]) {
        await visitBaseIn(outsider, parentResourceId);
        const { data } = await outsider.get(GET_USER_LAST_VISIT_LIST_BASE);
        expect(data).toEqual({ total: 0, list: [] });
      }

      await emailBaseInvitation({
        baseId: base.id,
        emailBaseInvitationRo: { role: Role.Viewer, emails: [email] },
      });
      const { data } = await outsider.get(GET_USER_LAST_VISIT_LIST_BASE);
      expect(data.list).toMatchObject([
        { resource: { id: base.id, role: Role.Viewer, spaceId: base.spaceId } },
      ]);
    } finally {
      await outsider.delete(urlBuilder(PERMANENT_DELETE_SPACE, { spaceId }));
    }
  });

  it('lists a project with the space it is in, not the one its visit names', async () => {
    const otherSpace = (await createSpace({ name: 'other space' })).data;
    try {
      await visitBaseIn(axios, otherSpace.id);
      const { list } = (await getUserLastVisitListBase()).data;
      expect(list.find(({ resourceId }) => resourceId === base.id)?.resource.spaceId).toBe(
        base.spaceId
      );
    } finally {
      await permanentDeleteSpace(otherSpace.id);
    }
  });

  describe('getUserLastVisitBaseNode', () => {
    let testBase: ICreateBaseVo;
    let testTable: ITableFullVo;

    beforeAll(async () => {
      testBase = await createBase({
        spaceId: globalThis.testConfig.spaceId,
        name: 'base_node_test',
      }).then((res) => res.data);
      testTable = await createTable(testBase.id, { name: 'test_table' }).then((res) => res.data);
    });

    afterAll(async () => {
      await permanentDeleteTable(testBase.id, testTable.id);
      await permanentDeleteBase(testBase.id);
    });

    it('should return undefined when no visit record exists', async () => {
      const newBase = await createBase({
        spaceId: globalThis.testConfig.spaceId,
        name: 'empty_base',
      }).then((res) => res.data);

      const res = await getUserLastVisitBaseNode({
        parentResourceId: newBase.id,
      }).then((res) => res.data);

      expect(isEmpty(res)).toBe(true);

      await permanentDeleteBase(newBase.id);
    });

    it('should return table visit after visiting a table', async () => {
      await updateUserLastVisit({
        resourceType: LastVisitResourceType.Table,
        parentResourceId: testBase.id,
        resourceId: testTable.id,
      });

      const res = await getUserLastVisitBaseNode({
        parentResourceId: testBase.id,
      });

      expect(res.data).toEqual({
        resourceId: testTable.id,
        resourceType: LastVisitResourceType.Table,
      });
    });

    it('should return most recent visit when multiple base nodes visited', async () => {
      const table2 = await createTable(testBase.id, { name: 'test_table_2' }).then(
        (res) => res.data
      );

      // Visit first table
      await updateUserLastVisit({
        resourceType: LastVisitResourceType.Table,
        parentResourceId: testBase.id,
        resourceId: testTable.id,
      });

      // Visit second table
      await updateUserLastVisit({
        resourceType: LastVisitResourceType.Table,
        parentResourceId: testBase.id,
        resourceId: table2.id,
      });

      const res = await getUserLastVisitBaseNode({
        parentResourceId: testBase.id,
      });

      // Should return the most recent visit (table2)
      expect(res.data).toEqual({
        resourceId: table2.id,
        resourceType: LastVisitResourceType.Table,
      });

      await permanentDeleteTable(testBase.id, table2.id);
    });

    it('should not include view visits in base node results', async () => {
      // Clear previous visits by creating a fresh base
      const freshBase = await createBase({
        spaceId: globalThis.testConfig.spaceId,
        name: 'fresh_base',
      }).then((res) => res.data);
      const freshTable = await createTable(freshBase.id, { name: 'fresh_table' }).then(
        (res) => res.data
      );

      // Only visit a view (not a base node type)
      await updateUserLastVisit({
        resourceType: LastVisitResourceType.View,
        parentResourceId: freshTable.id,
        resourceId: freshTable.views[0].id,
      });

      const res = await getUserLastVisitBaseNode({
        parentResourceId: freshBase.id,
      }).then((res) => res.data);

      expect(isEmpty(res)).toBe(true);

      await permanentDeleteTable(freshBase.id, freshTable.id);
      await permanentDeleteBase(freshBase.id);
    });
  });

  describe('getUserLastVisitListBaseNode', () => {
    let listBase: ICreateBaseVo;

    beforeAll(async () => {
      listBase = await createBase({
        spaceId: globalThis.testConfig.spaceId,
        name: 'recent_nodes',
      }).then((res) => res.data);
    });

    afterAll(async () => {
      await permanentDeleteBase(listBase.id);
    });

    const visit = (resourceType: LastVisitResourceType, resourceId: string) =>
      updateUserLastVisit({ resourceType, parentResourceId: listBase.id, resourceId });

    const listVisits = () =>
      getUserLastVisitListBaseNode({ parentResourceId: listBase.id }).then((res) =>
        res.data.list.map(({ resourceType, resourceId }) => ({ resourceType, resourceId }))
      );

    it('lists the visited nodes of every type, newest first', async () => {
      const tableA = await createTable(listBase.id, { name: 'a' }).then((res) => res.data);
      const tableB = await createTable(listBase.id, { name: 'b' }).then((res) => res.data);
      const dashboard = await createDashboard(listBase.id, { name: 'd' }).then((res) => res.data);

      await visit(LastVisitResourceType.Table, tableA.id);
      await visit(LastVisitResourceType.Dashboard, dashboard.id);
      await visit(LastVisitResourceType.Table, tableB.id);
      // A view visit is no node of the project's tree.
      await updateUserLastVisit({
        resourceType: LastVisitResourceType.View,
        parentResourceId: tableB.id,
        resourceId: tableB.views[0].id,
      });

      expect(await listVisits()).toEqual([
        { resourceType: LastVisitResourceType.Table, resourceId: tableB.id },
        { resourceType: LastVisitResourceType.Dashboard, resourceId: dashboard.id },
        { resourceType: LastVisitResourceType.Table, resourceId: tableA.id },
      ]);
      // The project's last visited table is still the newest one.
      const lastTable = await getUserLastVisit({
        resourceType: LastVisitResourceType.Table,
        parentResourceId: listBase.id,
      });
      expect(lastTable.data?.resourceId).toBe(tableB.id);
    });

    it('keeps the latest six visits of each node type', async () => {
      const dashboard = await createDashboard(listBase.id, { name: 'kept' }).then(
        (res) => res.data
      );
      await visit(LastVisitResourceType.Dashboard, dashboard.id);
      const tables: ITableFullVo[] = [];
      for (let i = 0; i < 7; i++) {
        tables.push(await createTable(listBase.id, { name: `t${i}` }).then((res) => res.data));
      }
      for (const table of tables) {
        await visit(LastVisitResourceType.Table, table.id);
      }

      const visits = await listVisits();
      expect(visits.filter((item) => item.resourceType === LastVisitResourceType.Table)).toEqual(
        tables
          .slice(1)
          .reverse()
          .map((table) => ({ resourceType: LastVisitResourceType.Table, resourceId: table.id }))
      );
      // Pruning a type leaves the others' visits alone.
      expect(visits).toContainEqual({
        resourceType: LastVisitResourceType.Dashboard,
        resourceId: dashboard.id,
      });
    });

    it('answers an empty list for a base the caller cannot open', async () => {
      const outsider = await createNewUserAxios({
        email: `last-visit-list-outsider-${Date.now()}@test-last-visit.com`,
        password: '12345678a',
      });
      const res = await outsider.get(GET_USER_LAST_VISIT_LIST_BASE_NODE, {
        params: { parentResourceId: listBase.id },
      });
      expect(res.status).toBe(200);
      expect(res.data).toEqual({ total: 0, list: [] });
    });
  });
});
