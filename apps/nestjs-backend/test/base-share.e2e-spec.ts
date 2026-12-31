import type { INestApplication } from '@nestjs/common';
import type {
  IFieldRo,
  IFieldVo,
  ILinkFieldOptions,
  ILookupOptionsRo,
  IViewVo,
} from '@teable/core';
import {
  FieldKeyType,
  FieldType,
  getRandomString,
  Relationship,
  Role,
  ViewType,
} from '@teable/core';
import type {
  IBaseNodeVo,
  IBaseShareByNodeIdVo,
  ICopyVo,
  IGetBaseShareVo,
  IGetDashboardListVo,
  IListBaseCollaboratorUserVo,
  IRecordGetCollaboratorsVo,
  IRecordsVo,
  ITableListVo,
  ITablePermissionVo,
  ITableVo,
  ITemporaryPasteVo,
  IUserMeVo,
} from '@teable/openapi';
import {
  BASE_COLLABORATE_LIST_USER,
  BASE_SHARE_AUTH,
  BASE_SHARE_ID_HEADER,
  BaseNodeResourceType,
  COPY_BASE_SHARE,
  COPY_BY_ID_URL,
  copyBaseShare,
  CREATE_COMMENT,
  CREATE_COMMENT_REACTION,
  CREATE_COMMENT_SUBSCRIBE,
  createBase,
  createBaseNode,
  createBaseShare,
  createComment,
  createCommentSubscribe,
  createDashboard,
  createPlugin,
  CREATE_RECORD,
  createField,
  createPluginPanel,
  createSpace,
  CREATE_VIEW,
  createView as createViewApi,
  CommentNodeType,
  DELETE_COMMENT,
  DELETE_COMMENT_REACTION,
  DELETE_COMMENT_SUBSCRIBE,
  DELETE_RECORD_URL,
  DISABLE_SHARE_VIEW,
  DUPLICATE_URL,
  axios,
  disableShareView,
  DUPLICATE_VIEW,
  deleteBaseCollaborator,
  deleteBaseShare,
  deleteDashboard,
  deletePlugin,
  deletePluginPanel,
  deleteSpace,
  emailBaseInvitation,
  enableShareView,
  EXPORT_BASE,
  GET_BASE_NODE,
  GET_BASE_NODE_LIST,
  GET_BASE_NODE_TREE,
  GET_BASE_LEVEL_SHARE,
  GET_BASE_SHARE,
  GET_BASE_SHARE_BY_NODE_ID,
  GET_COMMENT_ATTACHMENT_URL,
  GET_COMMENT_COUNT,
  GET_COMMENT_DETAIL,
  GET_COMMENT_LIST,
  GET_COMMENT_SUBSCRIBE,
  GET_DASHBOARD,
  GET_DASHBOARD_INSTALL_PLUGIN,
  GET_DASHBOARD_LIST,
  GET_RECORD_COMMENT_COUNT,
  GET_RECORDS_URL,
  GET_TABLE,
  RECORD_GET_COLLABORATORS,
  GET_TABLE_SEARCH_VECTOR_STATUS,
  GET_TABLE_LIST,
  GET_TABLE_PERMISSION,
  GET_GROUP_POINTS,
  GET_VIEW_FILTER_LINK_RECORDS,
  getBaseNodeList,
  getBaseShareByNodeId,
  getCommentList,
  getCommentSubscribe,
  getFields,
  getRecordGetCollaborators,
  getTableList,
  getUserCollaborators,
  getBaseLevelShare,
  getViewFilterLinkRecords,
  getViewList,
  installPlugin,
  installViewPlugin,
  LIST_BASE_SHARE,
  listBaseShare,
  listPluginPanels,
  moveBaseNode,
  OPERATION_UNDO,
  PASTE_BY_ID_STREAM_URL,
  PASTE_BY_ID_URL,
  PluginPosition,
  PrincipalType,
  publishPlugin,
  refreshBaseShare,
  SHARE_VIEW_GET,
  SHARE_VIEW_ID_HEADER,
  submitPlugin,
  TEMPORARY_PASTE_URL,
  UPDATE_COMMENT,
  UPDATE_RECORD,
  UPDATE_RECORDS,
  updateBaseShare,
  updateViewShareMeta,
  urlBuilder,
  USER_ME,
} from '@teable/openapi';
import type { AxiosInstance } from 'axios';
import { BASE_SHARE_DENIED_MESSAGE } from '../src/features/auth/decorators/allow-base-share.decorator';
import { createAnonymousUserAxios } from './utils/axios-instance/anonymous-user';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { getError } from './utils/get-error';
import {
  createRecords,
  createTable,
  deleteField,
  deleteTable,
  getRecords,
  initApp,
  permanentDeleteBase,
  updateRecord,
  updateViewFilter,
} from './utils/init-app';

const setCookieHeader = 'set-cookie';
const windowIdHeader = 'X-Window-Id';

describe('BaseShareController (e2e)', () => {
  let app: INestApplication;
  const isForceV2 = process.env.FORCE_V2_ALL === 'true';
  let baseId: string;
  let folderNodeId: string;
  let rootTableId: string;
  let childTableId: string;
  let rootTableDefaultViewId: string;
  let childTableDefaultViewId: string;
  let rootTableNodeId: string;
  let childTableNodeId: string;
  let anonymousUser: ReturnType<typeof createAnonymousUserAxios>;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    anonymousUser = createAnonymousUserAxios(appCtx.appUrl);

    const base = await createBase({
      name: 'base-share-e2e',
      spaceId: globalThis.testConfig.spaceId,
    }).then((res) => res.data);
    baseId = base.id;

    const rootTable = await createTable(baseId, { name: 'root-table' });
    const childTable = await createTable(baseId, { name: 'child-table' });
    rootTableId = rootTable.id;
    childTableId = childTable.id;
    rootTableDefaultViewId = rootTable.defaultViewId!;
    childTableDefaultViewId = childTable.defaultViewId!;

    const folder = await createBaseNode(baseId, {
      resourceType: BaseNodeResourceType.Folder,
      name: 'share-folder',
    });
    folderNodeId = folder.data.id;

    const nodeList = await getBaseNodeList(baseId);
    const rootTableNode = nodeList.data.find((node) => node.resourceId === rootTableId);
    const childTableNode = nodeList.data.find((node) => node.resourceId === childTableId);
    if (!rootTableNode || !childTableNode) {
      throw new Error('Table nodes not found in base node list');
    }
    rootTableNodeId = rootTableNode.id;
    childTableNodeId = childTableNode.id;

    await moveBaseNode(baseId, childTableNodeId, { parentId: folderNodeId });
  });

  afterAll(async () => {
    await permanentDeleteBase(baseId);
    await app.close();
  });

  describe('BaseShareController - Admin API /api/base/:baseId/share', () => {
    const createdShareIds: string[] = [];

    afterEach(async () => {
      // Clean up all shares created during the test
      for (const shareId of createdShareIds) {
        await deleteBaseShare(baseId, shareId).catch(() => undefined);
      }
      createdShareIds.length = 0;
    });

    it('should create base share with nodeId', async () => {
      const res = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(res.data.shareId);
      expect(res.status).toEqual(201);
      expect(res.data.baseId).toEqual(baseId);
      expect(res.data.shareId).toBeDefined();
      expect(res.data.nodeId).toEqual(rootTableNodeId);
      expect(res.data.enabled).toBe(true);
      expect(res.data.password).toBe(false);
      expect(res.data.allowSave).toBeNull();
      expect(res.data.allowCopy).toBeNull();
    });

    it('should create base share with folder nodeId', async () => {
      const res = await createBaseShare(baseId, { nodeId: folderNodeId });
      createdShareIds.push(res.data.shareId);
      expect(res.status).toEqual(201);
      expect(res.data.nodeId).toEqual(folderNodeId);
    });

    it('should list all shared node IDs', async () => {
      // Create shares with different nodeIds
      const share1 = await createBaseShare(baseId, { nodeId: folderNodeId });
      createdShareIds.push(share1.data.shareId);
      const share2 = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share2.data.shareId);

      const res = await listBaseShare(baseId);
      expect(res.status).toEqual(200);
      expect(Array.isArray(res.data)).toBe(true);
      expect(res.data.length).toBeGreaterThanOrEqual(2);

      // List only returns nodeId
      const nodeIds = res.data.map((s) => s.nodeId);
      expect(nodeIds).toContain(folderNodeId);
      expect(nodeIds).toContain(rootTableNodeId);
    });

    it('should get base share by nodeId', async () => {
      // Use childTableNodeId to avoid conflicts with Public API tests using folderNodeId
      const share = await createBaseShare(baseId, { nodeId: childTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(baseId, share.data.shareId, { password: 'secret123' });

      const res = await getBaseShareByNodeId(baseId, childTableNodeId);
      expect(res.status).toEqual(200);
      expect(res.data.shareId).toEqual(share.data.shareId);
      expect(res.data.baseId).toEqual(baseId);
      expect(res.data.nodeId).toEqual(childTableNodeId);
      // password is returned as boolean
      expect(res.data.password).toBe(true);
    });

    it('hands the share link and settings only to members who manage shares', async () => {
      const viewerEmail = `base-share-viewer-${getRandomString(8).toLowerCase()}@example.com`;
      const viewerAxios = await createNewUserAxios({ email: viewerEmail, password: '12345678' });
      await emailBaseInvitation({
        baseId,
        emailBaseInvitationRo: { emails: [viewerEmail], role: Role.Viewer },
      });
      const nodeShare = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(nodeShare.data.shareId);
      // An editable share is what turns a leaked link into write access for a read-only member
      await updateBaseShare(baseId, nodeShare.data.shareId, { allowEdit: true });
      const wholeBaseShare = await createBaseShare(baseId, {});
      createdShareIds.push(wholeBaseShare.data.shareId);

      const viewerNodeShare = await viewerAxios
        .get<IBaseShareByNodeIdVo>(
          urlBuilder(GET_BASE_SHARE_BY_NODE_ID, { baseId, nodeId: rootTableNodeId })
        )
        .then((res) => res.data);
      expect(viewerNodeShare).toEqual({ baseId, nodeId: rootTableNodeId, enabled: true });

      const viewerWholeBaseShare = await viewerAxios
        .get<IBaseShareByNodeIdVo>(urlBuilder(GET_BASE_LEVEL_SHARE, { baseId }))
        .then((res) => res.data);
      expect(viewerWholeBaseShare).toEqual({ baseId, nodeId: null, enabled: true });

      // The owner, who manages shares, still gets both links and the settings
      expect((await getBaseShareByNodeId(baseId, rootTableNodeId)).data).toMatchObject({
        shareId: nodeShare.data.shareId,
        allowEdit: true,
      });
      expect((await getBaseLevelShare(baseId)).data?.shareId).toEqual(wholeBaseShare.data.shareId);
    });

    it('should update base share settings', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;

      // Update allowSave and allowCopy
      const updateRes = await updateBaseShare(baseId, shareId, {
        allowSave: true,
        allowCopy: true,
      });
      expect(updateRes.status).toEqual(200);
      expect(updateRes.data.allowSave).toBe(true);
      expect(updateRes.data.allowCopy).toBe(true);

      // Add password
      const passwordRes = await updateBaseShare(baseId, shareId, { password: 'newpass123' });
      expect(passwordRes.status).toEqual(200);
      expect(passwordRes.data.password).toBe(true);

      // Remove password by setting null
      const removePassRes = await updateBaseShare(baseId, shareId, { password: null });
      expect(removePassRes.status).toEqual(200);
      expect(removePassRes.data.password).toBe(false);

      // Update enabled status (do this last as disabled share may not be updatable)
      const disableRes = await updateBaseShare(baseId, shareId, { enabled: false });
      expect(disableRes.status).toEqual(200);
      expect(disableRes.data.enabled).toBe(false);
    });

    it('should delete base share', async () => {
      // Use childTableNodeId to avoid conflicts with other tests using folderNodeId
      const share = await createBaseShare(baseId, { nodeId: childTableNodeId });
      const shareId = share.data.shareId;

      const deleteRes = await deleteBaseShare(baseId, shareId);
      expect(deleteRes.status).toEqual(200);

      // Verify share is deleted (getByNodeId should return null or empty)
      const res = await getBaseShareByNodeId(baseId, childTableNodeId);
      expect(res.status).toEqual(200);
      expect(res.data).toBeFalsy();
    });

    it('should refresh base share id', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      const originalShareId = share.data.shareId;

      const refreshRes = await refreshBaseShare(baseId, originalShareId);
      createdShareIds.push(refreshRes.data.shareId);
      expect(refreshRes.status).toEqual(201);
      expect(refreshRes.data.shareId).not.toEqual(originalShareId);
      expect(refreshRes.data.baseId).toEqual(baseId);

      // Verify the share still exists with new shareId via nodeId lookup
      const newShareRes = await getBaseShareByNodeId(baseId, rootTableNodeId);
      expect(newShareRes.status).toEqual(200);
      expect(newShareRes.data.shareId).toEqual(refreshRes.data.shareId);
    });
  });

  describe('BaseShareOpenController - Public API /api/share/:shareId/base', () => {
    const createdShareIds: string[] = [];

    afterEach(async () => {
      // Clean up all shares created during the test
      for (const shareId of createdShareIds) {
        await deleteBaseShare(baseId, shareId).catch(() => undefined);
      }
      createdShareIds.length = 0;
    });

    it('should get base share info without password', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;

      const res = await anonymousUser.get<IGetBaseShareVo>(urlBuilder(GET_BASE_SHARE, { shareId }));
      expect(res.status).toEqual(200);
      expect(res.data.baseId).toEqual(baseId);
      expect(res.data.shareMeta).toBeDefined();
      expect(res.data.shareMeta.password).toBe(false);
      expect(res.data.shareMeta.nodeId).toEqual(rootTableNodeId);
    });

    it('should return defaultUrl for redirect', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;

      const res = await anonymousUser.get<IGetBaseShareVo>(urlBuilder(GET_BASE_SHARE, { shareId }));
      expect(res.status).toEqual(200);

      // Should have defaultUrl pointing straight to the final view page (T6802)
      expect(res.data.defaultUrl).toBe(
        `/base/${baseId}/table/${rootTableId}/${rootTableDefaultViewId}`
      );
    });

    it('should return nodeId in shareMeta when sharing a folder', async () => {
      const share = await createBaseShare(baseId, { nodeId: folderNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;
      const res = await anonymousUser.get<IGetBaseShareVo>(urlBuilder(GET_BASE_SHARE, { shareId }));
      expect(res.status).toEqual(200);
      expect(res.data.shareMeta.nodeId).toEqual(folderNodeId);

      // defaultUrl should point to the first table within the shared folder
      expect(res.data.defaultUrl).toBe(
        `/base/${baseId}/table/${childTableId}/${childTableDefaultViewId}`
      );
    });

    it('should return defaultUrl for shared table node', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;

      const res = await anonymousUser.get<IGetBaseShareVo>(urlBuilder(GET_BASE_SHARE, { shareId }));
      expect(res.status).toEqual(200);

      // defaultUrl should point to the shared table
      expect(res.data.defaultUrl).toBe(
        `/base/${baseId}/table/${rootTableId}/${rootTableDefaultViewId}`
      );
    });

    it('should include allowSave and allowCopy in shareMeta', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;
      await updateBaseShare(baseId, shareId, { allowSave: true, allowCopy: false });

      const res = await anonymousUser.get<IGetBaseShareVo>(urlBuilder(GET_BASE_SHARE, { shareId }));
      expect(res.status).toEqual(200);
      expect(res.data.shareMeta.allowSave).toBe(true);
      expect(res.data.shareMeta.allowCopy).toBe(false);
    });

    it('should require authentication for password-protected share', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;
      await updateBaseShare(baseId, shareId, { password: 'testpwd123' });

      // Direct access without auth should return 401 for password-protected shares
      const error = await getError(() =>
        anonymousUser.get(urlBuilder(GET_BASE_SHARE, { shareId }))
      );
      expect(error?.status).toEqual(401);
    });

    it('should authenticate with correct password', async () => {
      const password = 'correctpass123';
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;
      await updateBaseShare(baseId, shareId, { password });

      const authRes = await anonymousUser.post(urlBuilder(BASE_SHARE_AUTH, { shareId }), {
        password,
      });
      expect(authRes.status).toEqual(200);
      expect(authRes.data.token).toBeDefined();
      expect(authRes.headers[setCookieHeader]).toBeDefined();
    });

    it('rejects a password token presented for another share', async () => {
      // one share per node: the victim share lives on another node
      const own = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(own.data.shareId);
      const victim = await createBaseShare(baseId, { nodeId: childTableNodeId });
      createdShareIds.push(victim.data.shareId);
      await updateBaseShare(baseId, own.data.shareId, { password: 'attacker-pass' });
      await updateBaseShare(baseId, victim.data.shareId, { password: 'victim-secret' });

      const authRes = await anonymousUser.post(
        urlBuilder(BASE_SHARE_AUTH, { shareId: own.data.shareId }),
        { password: 'attacker-pass' }
      );
      const ownToken = authRes.data.token as string;

      const ownRes = await anonymousUser.get(
        urlBuilder(GET_BASE_SHARE, { shareId: own.data.shareId }),
        { headers: { cookie: `${own.data.shareId}=${ownToken}` } }
      );
      expect(ownRes.status).toEqual(200);

      // the cookie is looked up under the requested share, but the token names another one
      const error = await getError(() =>
        anonymousUser.get(urlBuilder(GET_BASE_SHARE, { shareId: victim.data.shareId }), {
          headers: { cookie: `${victim.data.shareId}=${ownToken}` },
        })
      );
      expect(error?.status).toEqual(401);
    });

    it('should reject authentication with wrong password', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;
      await updateBaseShare(baseId, shareId, { password: 'correctpass' });

      const error = await getError(() =>
        anonymousUser.post(urlBuilder(BASE_SHARE_AUTH, { shareId }), {
          password: 'wrongpassword',
        })
      );
      expect(error?.status).toEqual(400);
    });

    it('requires password for base share protected endpoints', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;
      await updateBaseShare(baseId, shareId, { password: '123123123' });

      const error = await getError(() =>
        anonymousUser.get(urlBuilder(GET_BASE_NODE_LIST, { baseId }), {
          headers: {
            [BASE_SHARE_ID_HEADER]: shareId,
          },
        })
      );
      expect(error?.status).toEqual(401);

      const authRes = await anonymousUser.post(urlBuilder(BASE_SHARE_AUTH, { shareId }), {
        password: '123123123',
      });
      const listRes = await anonymousUser.get(urlBuilder(GET_BASE_NODE_LIST, { baseId }), {
        headers: {
          [BASE_SHARE_ID_HEADER]: shareId,
          cookie: authRes.headers[setCookieHeader],
        },
      });
      expect(listRes.status).toEqual(200);
    });

    it('rejects disabled base share access', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;

      await updateBaseShare(baseId, shareId, { enabled: false });

      const getShareError = await getError(() =>
        anonymousUser.get(urlBuilder(GET_BASE_SHARE, { shareId }))
      );
      expect(getShareError?.status).toEqual(404);

      const listError = await getError(() =>
        anonymousUser.get(urlBuilder(GET_BASE_NODE_LIST, { baseId }), {
          headers: {
            [BASE_SHARE_ID_HEADER]: shareId,
          },
        })
      );
      expect(listError?.status).toEqual(403);
    });

    it('filters base node list/tree by shared node', async () => {
      const share = await createBaseShare(baseId, { nodeId: folderNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;

      const listRes = await anonymousUser.get<IBaseNodeVo[]>(
        urlBuilder(GET_BASE_NODE_LIST, { baseId }),
        {
          headers: {
            [BASE_SHARE_ID_HEADER]: shareId,
          },
        }
      );
      const listNodeIds = new Set(listRes.data.map((node) => node.id));
      // Verify folder and child table are included
      expect(listNodeIds.has(folderNodeId)).toBe(true);
      expect(listNodeIds.has(childTableNodeId)).toBe(true);

      const treeRes = await anonymousUser.get<{ nodes: IBaseNodeVo[] }>(
        urlBuilder(GET_BASE_NODE_TREE, { baseId }),
        {
          headers: {
            [BASE_SHARE_ID_HEADER]: shareId,
          },
        }
      );
      const treeNodeIds = new Set(treeRes.data.nodes.map((node) => node.id));
      // Verify folder and child table are included in tree
      expect(treeNodeIds.has(folderNodeId)).toBe(true);
      expect(treeNodeIds.has(childTableNodeId)).toBe(true);
    });

    it('should return 404 for non-existent share', async () => {
      const error = await getError(() =>
        anonymousUser.get(urlBuilder(GET_BASE_SHARE, { shareId: 'non-existent-share-id' }))
      );
      expect(error?.status).toEqual(404);
    });
  });

  describe('BaseShareOpenController - Copy Base Share /api/share/:shareId/base/copy', () => {
    let targetSpaceId: string;
    let copiedBaseId: string | undefined;
    let testShareId: string | undefined;
    const rejectedCopyName = 'should-not-copy';

    beforeAll(async () => {
      const space = await createSpace({ name: 'copy-target-space' });
      targetSpaceId = space.data.id;
    });

    afterAll(async () => {
      await deleteSpace(targetSpaceId);
    });

    afterEach(async () => {
      if (copiedBaseId) {
        await permanentDeleteBase(copiedBaseId);
        copiedBaseId = undefined;
      }
      if (testShareId) {
        await deleteBaseShare(baseId, testShareId).catch(() => undefined);
        testShareId = undefined;
      }
    });

    it('should copy base share to my space', async () => {
      const share = await createBaseShare(baseId, { nodeId: folderNodeId });
      testShareId = share.data.shareId;
      await updateBaseShare(baseId, testShareId, { allowSave: true });

      const copyRes = await copyBaseShare(testShareId, {
        spaceId: targetSpaceId,
        name: 'copied-base',
        withRecords: true,
      });

      expect(copyRes.status).toEqual(200);
      expect(copyRes.data.id).toBeDefined();
      expect(copyRes.data.name).toEqual('copied-base');

      copiedBaseId = copyRes.data.id;

      // Verify tables are copied
      const tableList = await getTableList(copiedBaseId);
      expect(tableList.data.length).toBeGreaterThan(0);
    });

    it('should copy base share with records', async () => {
      const share = await createBaseShare(baseId, { nodeId: folderNodeId });
      testShareId = share.data.shareId;
      await updateBaseShare(baseId, testShareId, { allowSave: true });

      const copyRes = await copyBaseShare(testShareId, {
        spaceId: targetSpaceId,
        name: 'copied-base-with-records',
        withRecords: true,
      });

      expect(copyRes.status).toEqual(200);
      copiedBaseId = copyRes.data.id;

      // Verify records are copied
      const tableList = await getTableList(copiedBaseId);
      const records = await getRecords(tableList.data[0].id);
      expect(records.records.length).toBeGreaterThan(0);
    });

    it('should not hand the share password of a plugin view over with the copy', async () => {
      const source = await createBase({
        name: 'shared-plugin-view-source',
        spaceId: globalThis.testConfig.spaceId,
      });
      const sourceBaseId = source.data.id;
      try {
        const table = await createTable(sourceBaseId, { name: 'plugin-view-table' });
        const { viewId } = (
          await installViewPlugin(table.id, { name: 'sheet', pluginId: 'plgsheetform' })
        ).data;
        await enableShareView({ tableId: table.id, viewId });
        await updateViewShareMeta(table.id, viewId, {
          includeRecords: true,
          password: 'plugin-view-pass',
        });
        const share = await createBaseShare(sourceBaseId, {});
        await updateBaseShare(sourceBaseId, share.data.shareId, { allowSave: true });

        const copyRes = await copyBaseShare(share.data.shareId, {
          spaceId: targetSpaceId,
          name: 'copied-plugin-view',
          withRecords: false,
        });
        copiedBaseId = copyRes.data.id;

        const [copiedTable] = (await getTableList(copiedBaseId)).data;
        const copiedViews = (await getViewList(copiedTable.id)).data;
        const copiedPluginView = copiedViews.find(({ type }) => type === ViewType.Plugin);
        expect(copiedPluginView?.shareMeta).toEqual({ includeRecords: true });
        expect(copiedPluginView?.enableShare).toBeFalsy();
      } finally {
        await permanentDeleteBase(sourceBaseId);
      }
    });

    it('should copy base share without records', async () => {
      const share = await createBaseShare(baseId, { nodeId: folderNodeId });
      testShareId = share.data.shareId;
      await updateBaseShare(baseId, testShareId, { allowSave: true });

      const copyRes = await copyBaseShare(testShareId, {
        spaceId: targetSpaceId,
        name: 'copied-base-without-records',
        withRecords: false,
      });

      expect(copyRes.status).toEqual(200);
      copiedBaseId = copyRes.data.id;

      // Verify no records are copied
      const tableList = await getTableList(copiedBaseId);
      const records = await getRecords(tableList.data[0].id);
      expect(records.records.length).toEqual(0);
    });

    it('should reject copy when allowSave is false', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      testShareId = share.data.shareId;
      await updateBaseShare(baseId, testShareId, { allowSave: false });

      const error = await getError(() =>
        copyBaseShare(testShareId!, {
          spaceId: targetSpaceId,
          name: rejectedCopyName,
          withRecords: true,
        })
      );

      expect(error?.status).toEqual(403);
    });

    it('should reject copy when allowSave is not set (null)', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      testShareId = share.data.shareId;

      const error = await getError(() =>
        copyBaseShare(testShareId!, {
          spaceId: targetSpaceId,
          name: rejectedCopyName,
          withRecords: true,
        })
      );

      expect(error?.status).toEqual(403);
    });

    it('should reject copy of password-protected base share without password', async () => {
      // Password-protected shares require authentication even for logged-in users
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      testShareId = share.data.shareId;
      await updateBaseShare(baseId, testShareId, { password: 'testpassword123', allowSave: true });

      const error = await getError(() =>
        copyBaseShare(testShareId!, {
          spaceId: targetSpaceId,
          name: rejectedCopyName,
          withRecords: true,
        })
      );

      expect(error?.status).toEqual(401);
    });

    it('should reject copy to non-existent space', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      testShareId = share.data.shareId;
      await updateBaseShare(baseId, testShareId, { allowSave: true });

      const error = await getError(() =>
        copyBaseShare(testShareId!, {
          spaceId: 'non-existent-space-id',
          name: rejectedCopyName,
          withRecords: true,
        })
      );

      expect(error?.status).toBeGreaterThanOrEqual(400);
    });

    it('should generate default name when name is not provided', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      testShareId = share.data.shareId;
      await updateBaseShare(baseId, testShareId, { allowSave: true });

      const copyRes = await copyBaseShare(testShareId, {
        spaceId: targetSpaceId,
        withRecords: true,
      });

      expect(copyRes.status).toEqual(200);
      copiedBaseId = copyRes.data.id;
      expect(copyRes.data.name).toBeDefined();
      expect(copyRes.data.name?.length).toBeGreaterThan(0);
    });

    it('should copy share when a plugin panel exists on a table outside the shared scope', async () => {
      // Panel on rootTable (outside the shared folder) must not break the copy
      // nor leak into the copied base; panel on childTable (inside) must be copied.
      const outsidePanel = await createPluginPanel(rootTableId, { name: 'outside-panel' });
      const insidePanel = await createPluginPanel(childTableId, { name: 'inside-panel' });

      try {
        const share = await createBaseShare(baseId, { nodeId: folderNodeId });
        testShareId = share.data.shareId;
        await updateBaseShare(baseId, testShareId, { allowSave: true });

        const copyRes = await copyBaseShare(testShareId, {
          spaceId: targetSpaceId,
          name: 'copied-base-with-panel',
          withRecords: true,
        });

        expect(copyRes.status).toEqual(200);
        copiedBaseId = copyRes.data.id;

        const tableList = await getTableList(copiedBaseId);
        expect(tableList.data.map(({ name }) => name)).toEqual(['child-table']);

        const copiedPanels = await listPluginPanels(tableList.data[0].id);
        expect(copiedPanels.data.map(({ name }) => name)).toEqual(['inside-panel']);
      } finally {
        await deletePluginPanel(rootTableId, outsidePanel.data.id).catch(() => undefined);
        await deletePluginPanel(childTableId, insidePanel.data.id).catch(() => undefined);
      }
    });
  });

  describe('BaseShareOpenController - Copy Base Share with Link Fields', () => {
    let linkBaseId: string;
    let linkTargetSpaceId: string;
    let copiedBaseId: string | undefined;
    let testShareId: string | undefined;
    let table1Id: string;
    let table2Id: string;
    let table3Id: string;
    let table1NodeId: string;
    let linkField12: { id: string; name: string };
    let linkField13: { id: string; name: string };

    beforeAll(async () => {
      // Create target space
      const space = await createSpace({ name: 'link-copy-target-space' });
      linkTargetSpaceId = space.data.id;

      // Create a separate base for link field tests
      const base = await createBase({
        name: 'base-share-link-e2e',
        spaceId: globalThis.testConfig.spaceId,
      });
      linkBaseId = base.data.id;

      // Create tables
      const table1 = await createTable(linkBaseId, { name: 'Orders' });
      const table2 = await createTable(linkBaseId, { name: 'Customers' });
      const table3 = await createTable(linkBaseId, { name: 'Products' });
      table1Id = table1.id;
      table2Id = table2.id;
      table3Id = table3.id;

      // Get node ID for table1 (Orders)
      const linkNodeList = await getBaseNodeList(linkBaseId);
      const table1Node = linkNodeList.data.find((n) => n.resourceId === table1Id);
      if (!table1Node) {
        throw new Error('Table1 node not found in link base node list');
      }
      table1NodeId = table1Node.id;

      // Create link from Orders to Customers
      const linkFieldRo12: IFieldRo = {
        name: 'customer',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: table2Id,
        },
      };
      const field12 = await createField(table1Id, linkFieldRo12);
      linkField12 = { id: field12.data.id, name: field12.data.name };

      // Create link from Orders to Products
      const linkFieldRo13: IFieldRo = {
        name: 'products',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: table3Id,
        },
      };
      const field13 = await createField(table1Id, linkFieldRo13);
      linkField13 = { id: field13.data.id, name: field13.data.name };

      // Create some link data
      const table1Records = await getRecords(table1Id);
      const table2Records = await getRecords(table2Id);
      const table3Records = await getRecords(table3Id);

      await updateRecord(table1Id, table1Records.records[0].id, {
        record: {
          fields: {
            [linkField12.name]: [{ id: table2Records.records[0].id }],
            [linkField13.name]: [{ id: table3Records.records[0].id }],
          },
        },
      });
    });

    afterAll(async () => {
      await permanentDeleteBase(linkBaseId);
      await deleteSpace(linkTargetSpaceId);
    });

    afterEach(async () => {
      if (copiedBaseId) {
        await permanentDeleteBase(copiedBaseId);
        copiedBaseId = undefined;
      }
      if (testShareId) {
        await deleteBaseShare(linkBaseId, testShareId).catch(() => undefined);
        testShareId = undefined;
      }
    });

    it('should copy base share with single table and disconnect link fields', async () => {
      const share = await createBaseShare(linkBaseId, { nodeId: table1NodeId });
      await updateBaseShare(linkBaseId, share.data.shareId, { allowSave: true });
      testShareId = share.data.shareId;

      const copyRes = await copyBaseShare(testShareId, {
        spaceId: linkTargetSpaceId,
        name: 'copied-link-base',
        withRecords: true,
      });

      expect(copyRes.status).toEqual(200);
      copiedBaseId = copyRes.data.id;

      // Only the shared table (Orders) should be copied;
      // linked tables (Customers, Products) are outside the shared node
      const tableList = await getTableList(copiedBaseId);
      expect(tableList.data.length).toBe(1);
      expect(tableList.data[0].name).toBe('Orders');

      // Link fields to tables outside the shared node should be disconnected (converted to text)
      const ordersFields = await getFields(tableList.data[0].id);
      const customerField = ordersFields.data.find((f) => f.name === linkField12.name);
      const productsField = ordersFields.data.find((f) => f.name === linkField13.name);
      expect(customerField?.type).toBe(FieldType.SingleLineText);
      expect(productsField?.type).toBe(FieldType.SingleLineText);
    });

    it('should convert disconnected link fields when copying partial base', async () => {
      // Create a separate base for this test to avoid state pollution
      const testBase = await createBase({
        name: 'partial-copy-test-base',
        spaceId: globalThis.testConfig.spaceId,
      });
      const testBaseId = testBase.data.id;

      // Create tables
      const ordersTable = await createTable(testBaseId, { name: 'Orders' });
      const customersTable = await createTable(testBaseId, { name: 'Customers' });
      const productsTable = await createTable(testBaseId, { name: 'Products' });

      // Create link from Orders to Customers
      await createField(ordersTable.id, {
        name: 'customer',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: customersTable.id,
        },
      });

      // Create link from Orders to Products (will be disconnected)
      await createField(ordersTable.id, {
        name: 'products',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: productsTable.id,
        },
      });

      // Get node IDs
      const nodeList = await getBaseNodeList(testBaseId);
      const ordersNode = nodeList.data.find((n) => n.resourceId === ordersTable.id);
      const customersNode = nodeList.data.find((n) => n.resourceId === customersTable.id);

      // Create a folder containing only Orders and Customers
      const folder = await createBaseNode(testBaseId, {
        resourceType: BaseNodeResourceType.Folder,
        name: 'partial-folder',
      });

      await moveBaseNode(testBaseId, ordersNode!.id, { parentId: folder.data.id });
      await moveBaseNode(testBaseId, customersNode!.id, { parentId: folder.data.id });

      // Share only the folder
      const share = await createBaseShare(testBaseId, { nodeId: folder.data.id });
      await updateBaseShare(testBaseId, share.data.shareId, { allowSave: true });

      const copyRes = await copyBaseShare(share.data.shareId, {
        spaceId: linkTargetSpaceId,
        name: 'copied-partial-link-base',
        withRecords: true,
      });

      expect(copyRes.status).toEqual(200);
      copiedBaseId = copyRes.data.id;

      // Verify only 2 tables are copied
      const tableList = await getTableList(copiedBaseId);
      expect(tableList.data.length).toBe(2);
      expect(
        tableList.data.map((t) => t.name).sort((a, b) => Number(a > b) - Number(a < b))
      ).toEqual(['Customers', 'Orders'].sort((a, b) => Number(a > b) - Number(a < b)));

      // Verify link to Customers remains as Link type
      const copiedOrdersTable = tableList.data.find((t) => t.name === 'Orders')!;
      const ordersFields = await getFields(copiedOrdersTable.id);
      const customerField = ordersFields.data.find((f) => f.name === 'customer');
      expect(customerField?.type).toBe(FieldType.Link);

      // Verify link to Products is converted to SingleLineText (disconnected)
      const productsField = ordersFields.data.find((f) => f.name === 'products');
      expect(productsField?.type).toBe(FieldType.SingleLineText);

      // Cleanup
      await permanentDeleteBase(testBaseId);
    });

    it('should handle lookup fields based on disconnected links', async () => {
      // Create a separate base for this test
      const testBase = await createBase({
        name: 'lookup-copy-test-base',
        spaceId: globalThis.testConfig.spaceId,
      });
      const testBaseId = testBase.data.id;

      // Create tables
      const ordersTable = await createTable(testBaseId, { name: 'Orders' });
      const customersTable = await createTable(testBaseId, { name: 'Customers' });
      const productsTable = await createTable(testBaseId, { name: 'Products' });

      // Create link from Orders to Products
      const linkToProducts = await createField(ordersTable.id, {
        name: 'products',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: productsTable.id,
        },
      });

      // Create a lookup field based on link to Products
      const productsFields = await getFields(productsTable.id);
      await createField(ordersTable.id, {
        name: 'product lookup',
        type: FieldType.SingleLineText,
        isLookup: true,
        lookupOptions: {
          foreignTableId: productsTable.id,
          linkFieldId: linkToProducts.data.id,
          lookupFieldId: productsFields.data[0].id,
        } as ILookupOptionsRo,
      });

      // Get node IDs for Orders and Customers tables only (exclude Products)
      const nodeList = await getBaseNodeList(testBaseId);
      const ordersNode = nodeList.data.find((n) => n.resourceId === ordersTable.id);
      const customersNode = nodeList.data.find((n) => n.resourceId === customersTable.id);

      // Create a folder containing only Orders and Customers
      const folder = await createBaseNode(testBaseId, {
        resourceType: BaseNodeResourceType.Folder,
        name: 'lookup-test-folder',
      });

      await moveBaseNode(testBaseId, ordersNode!.id, { parentId: folder.data.id });
      await moveBaseNode(testBaseId, customersNode!.id, { parentId: folder.data.id });

      // Share only the folder
      const share = await createBaseShare(testBaseId, { nodeId: folder.data.id });
      await updateBaseShare(testBaseId, share.data.shareId, { allowSave: true });

      const copyRes = await copyBaseShare(share.data.shareId, {
        spaceId: linkTargetSpaceId,
        name: 'copied-lookup-test-base',
        withRecords: true,
      });

      expect(copyRes.status).toEqual(200);
      copiedBaseId = copyRes.data.id;

      // Verify lookup field is converted to SingleLineText (disconnected)
      const tableList = await getTableList(copiedBaseId);
      const copiedOrdersTable = tableList.data.find((t) => t.name === 'Orders')!;
      const ordersFields = await getFields(copiedOrdersTable.id);
      const lookupField = ordersFields.data.find((f) => f.name === 'product lookup');

      expect(lookupField?.type).toBe(FieldType.SingleLineText);
      expect(lookupField?.isLookup).toBeFalsy();

      // Cleanup
      await permanentDeleteBase(testBaseId);
    });
  });

  describe('BaseShareOpenController - Copy Share to Existing Base', () => {
    let sourceBaseId: string;
    let targetSpaceId: string;
    let targetBaseId: string;
    let copiedBaseId: string | undefined;
    let testShareId: string | undefined;

    beforeAll(async () => {
      const space = await createSpace({ name: 'copy-to-existing-base-space' });
      targetSpaceId = space.data.id;

      const srcBase = await createBase({
        name: 'share-copy-source',
        spaceId: globalThis.testConfig.spaceId,
      });
      sourceBaseId = srcBase.data.id;

      await createTable(sourceBaseId, { name: 'SourceTable1' });
      await createTable(sourceBaseId, { name: 'SourceTable2' });
    });

    afterAll(async () => {
      await permanentDeleteBase(sourceBaseId);
      await deleteSpace(targetSpaceId);
    });

    afterEach(async () => {
      if (copiedBaseId) {
        await permanentDeleteBase(copiedBaseId);
        copiedBaseId = undefined;
      }
      if (targetBaseId) {
        await permanentDeleteBase(targetBaseId).catch(() => undefined);
      }
      if (testShareId) {
        await deleteBaseShare(sourceBaseId, testShareId).catch(() => undefined);
        testShareId = undefined;
      }
    });

    it('should copy share tables into an existing base', async () => {
      const existingBase = await createBase({
        name: 'existing-target-base',
        spaceId: targetSpaceId,
      });
      targetBaseId = existingBase.data.id;

      await createTable(targetBaseId, { name: 'ExistingTable' });

      const nodeList = await getBaseNodeList(sourceBaseId);
      const firstNode = nodeList.data[0];

      const share = await createBaseShare(sourceBaseId, { nodeId: firstNode.id });
      testShareId = share.data.shareId;
      await updateBaseShare(sourceBaseId, testShareId, { allowSave: true });

      const copyRes = await copyBaseShare(testShareId, {
        spaceId: targetSpaceId,
        withRecords: true,
        baseId: targetBaseId,
      });

      expect(copyRes.status).toEqual(200);
      expect(copyRes.data.id).toEqual(targetBaseId);

      const tableList = await getTableList(targetBaseId);
      const tableNames = tableList.data.map((t) => t.name);
      expect(tableNames).toContain('ExistingTable');
      expect(tableList.data.length).toBeGreaterThan(1);
    });

    it('should preserve existing base name and icon when copying into it', async () => {
      const existingBase = await createBase({
        name: 'my-precious-base',
        spaceId: targetSpaceId,
      });
      targetBaseId = existingBase.data.id;

      const nodeList = await getBaseNodeList(sourceBaseId);
      const firstNode = nodeList.data[0];

      const share = await createBaseShare(sourceBaseId, { nodeId: firstNode.id });
      testShareId = share.data.shareId;
      await updateBaseShare(sourceBaseId, testShareId, { allowSave: true });

      const copyRes = await copyBaseShare(testShareId, {
        spaceId: targetSpaceId,
        withRecords: false,
        baseId: targetBaseId,
      });

      expect(copyRes.status).toEqual(200);
      expect(copyRes.data.name).toEqual('my-precious-base');
    });

    it('should reject copy to non-existent base', async () => {
      const nodeList = await getBaseNodeList(sourceBaseId);
      const firstNode = nodeList.data[0];

      const share = await createBaseShare(sourceBaseId, { nodeId: firstNode.id });
      testShareId = share.data.shareId;
      await updateBaseShare(sourceBaseId, testShareId, { allowSave: true });
      targetBaseId = '';

      const error = await getError(() =>
        copyBaseShare(testShareId!, {
          spaceId: targetSpaceId,
          withRecords: false,
          baseId: 'non-existent-base-id',
        })
      );

      expect(error?.status).toBeGreaterThanOrEqual(400);
    });

    it('should reject copy to base in different space', async () => {
      const otherSpace = await createSpace({ name: 'other-space-for-mismatch' });
      const existingBase = await createBase({
        name: 'base-in-other-space',
        spaceId: otherSpace.data.id,
      });
      targetBaseId = existingBase.data.id;

      const nodeList = await getBaseNodeList(sourceBaseId);
      const firstNode = nodeList.data[0];

      const share = await createBaseShare(sourceBaseId, { nodeId: firstNode.id });
      testShareId = share.data.shareId;
      await updateBaseShare(sourceBaseId, testShareId, { allowSave: true });

      const error = await getError(() =>
        copyBaseShare(testShareId!, {
          spaceId: targetSpaceId,
          withRecords: false,
          baseId: targetBaseId,
        })
      );

      expect(error?.status).toBeGreaterThanOrEqual(400);

      await permanentDeleteBase(targetBaseId);
      targetBaseId = '';
      await deleteSpace(otherSpace.data.id);
    });

    it('should reject copy when allowSave is false even with valid targetBaseId', async () => {
      const existingBase = await createBase({
        name: 'target-no-save',
        spaceId: targetSpaceId,
      });
      targetBaseId = existingBase.data.id;

      const nodeList = await getBaseNodeList(sourceBaseId);
      const firstNode = nodeList.data[0];

      const share = await createBaseShare(sourceBaseId, { nodeId: firstNode.id });
      testShareId = share.data.shareId;
      await updateBaseShare(sourceBaseId, testShareId, { allowSave: false });

      const error = await getError(() =>
        copyBaseShare(testShareId!, {
          spaceId: targetSpaceId,
          withRecords: false,
          baseId: targetBaseId,
        })
      );

      expect(error?.status).toEqual(403);
    });

    it('should save the same share into the same base twice with folders deduplicated', async () => {
      const srcWithFolder = await createBase({
        name: 'share-copy-folder-source',
        spaceId: globalThis.testConfig.spaceId,
      });
      const srcWithFolderId = srcWithFolder.data.id;

      try {
        // Folder only, no table: mirrors the production report (a shared app inside a
        // folder). Copying it emits no per-resource events, so the node-list cache is
        // only flushed by the BASE_SHARE_COPY_COMPLETE listener.
        const folder = await createBaseNode(srcWithFolderId, {
          resourceType: BaseNodeResourceType.Folder,
          name: 'Shared Folder',
        });

        const share = await createBaseShare(srcWithFolderId, { nodeId: folder.data.id });
        await updateBaseShare(srcWithFolderId, share.data.shareId, { allowSave: true });

        const existingBase = await createBase({
          name: 'save-twice-target',
          spaceId: targetSpaceId,
        });
        targetBaseId = existingBase.data.id;

        // Warm the node-list cache so a copy that fails to flush it would keep
        // serving this pre-copy list and the saved nodes would stay invisible.
        await getBaseNodeList(targetBaseId);

        const firstCopy = await copyBaseShare(share.data.shareId, {
          spaceId: targetSpaceId,
          withRecords: false,
          baseId: targetBaseId,
        });
        expect(firstCopy.status).toEqual(200);

        const secondCopy = await copyBaseShare(share.data.shareId, {
          spaceId: targetSpaceId,
          withRecords: false,
          baseId: targetBaseId,
        });
        expect(secondCopy.status).toEqual(200);

        // The cache flush listener runs asynchronously after the copy responds.
        await vi.waitFor(
          async () => {
            const targetNodes = await getBaseNodeList(targetBaseId);
            const folderNames = targetNodes.data
              .filter((node) => node.resourceType === BaseNodeResourceType.Folder)
              .map((node) => node.resourceMeta?.name)
              .sort((a, b) => Number(a > b) - Number(a < b));
            expect(folderNames).toEqual(['Shared Folder', 'Shared Folder 2']);
          },
          { timeout: 5000, interval: 200 }
        );
      } finally {
        await permanentDeleteBase(srcWithFolderId).catch(() => undefined);
      }
    });

    // [V2-BUG] copying tables into an existing base via BaseDuplicateV2Service /
    // DuplicateBaseHandler avoids physical dbTableName collisions (keepDbTableNames: false)
    // but never deduplicates logical table names against existing tables in targetBaseId
    // (T16420; triaged from T6703/T16413)
    it.skipIf(isForceV2)(
      'should handle copying tables with same name into existing base',
      async () => {
        const existingBase = await createBase({
          name: 'base-with-same-table-name',
          spaceId: targetSpaceId,
        });
        targetBaseId = existingBase.data.id;

        await createTable(targetBaseId, { name: 'SourceTable1' });

        const nodeList = await getBaseNodeList(sourceBaseId);
        const sourceTableNode = nodeList.data.find(
          (node) =>
            node.resourceType === BaseNodeResourceType.Table &&
            node.resourceMeta?.name === 'SourceTable1'
        );

        if (!sourceTableNode) {
          throw new Error('SourceTable1 node not found in base node list');
        }

        const share = await createBaseShare(sourceBaseId, { nodeId: sourceTableNode.id });
        testShareId = share.data.shareId;
        await updateBaseShare(sourceBaseId, testShareId, { allowSave: true });

        const copyRes = await copyBaseShare(testShareId, {
          spaceId: targetSpaceId,
          withRecords: true,
          baseId: targetBaseId,
        });

        expect(copyRes.status).toEqual(200);

        const tableList = await getTableList(targetBaseId);
        const tableNames = tableList.data.map((t) => t.name);
        expect(tableNames).toContain('SourceTable1');
        const renamedTable = tableNames.find(
          (n) => n.startsWith('SourceTable1') && n !== 'SourceTable1'
        );
        expect(renamedTable).toBeDefined();
      }
    );
  });

  describe('BaseShareOpenController - Edge Cases', () => {
    const createdShareIds: string[] = [];

    afterEach(async () => {
      for (const shareId of createdShareIds) {
        await deleteBaseShare(baseId, shareId).catch(() => undefined);
      }
      createdShareIds.length = 0;
    });

    it('should reject copy after share is disabled', async () => {
      // Create a share with allowSave enabled, then disable it, then try to copy
      const share = await createBaseShare(baseId, { nodeId: folderNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;
      await updateBaseShare(baseId, shareId, { allowSave: true });

      // Disable the share
      await updateBaseShare(baseId, shareId, { enabled: false });

      // Attempt to copy — should fail because the share is disabled
      const error = await getError(() =>
        copyBaseShare(shareId, {
          spaceId: globalThis.testConfig.spaceId,
          name: 'should-not-exist',
          withRecords: false,
        })
      );
      // Disabled share should not be found (404) or be forbidden (403)
      expect(error?.status).toBeGreaterThanOrEqual(400);
    });

    it('should invalidate old shareId after refresh', async () => {
      // Create share, refresh to get new shareId, then access with old shareId
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      const oldShareId = share.data.shareId;
      createdShareIds.push(oldShareId);

      // Refresh to get a new shareId
      const refreshed = await refreshBaseShare(baseId, oldShareId);
      const newShareId = refreshed.data.shareId;
      createdShareIds.push(newShareId);
      expect(newShareId).not.toEqual(oldShareId);

      // Old shareId should no longer work
      const error = await getError(() =>
        anonymousUser.get(urlBuilder(GET_BASE_SHARE, { shareId: oldShareId }))
      );
      expect(error?.status).toEqual(404);

      // New shareId should work
      const res = await anonymousUser.get(urlBuilder(GET_BASE_SHARE, { shareId: newShareId }));
      expect(res.status).toEqual(200);
    });

    it('should invalidate old JWT cookie after shareId refresh', async () => {
      const password = 'refreshtest123';
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      const oldShareId = share.data.shareId;
      createdShareIds.push(oldShareId);
      await updateBaseShare(baseId, oldShareId, { password });

      // Authenticate with old shareId to get JWT cookie
      const authRes = await anonymousUser.post(
        urlBuilder(BASE_SHARE_AUTH, { shareId: oldShareId }),
        {
          password,
        }
      );
      expect(authRes.status).toEqual(200);
      const oldCookie = authRes.headers[setCookieHeader];

      // Refresh the shareId
      const refreshed = await refreshBaseShare(baseId, oldShareId);
      const newShareId = refreshed.data.shareId;
      createdShareIds.push(newShareId);

      // Old cookie + old shareId should fail (share not found)
      const oldError = await getError(() =>
        anonymousUser.get(urlBuilder(GET_BASE_SHARE, { shareId: oldShareId }), {
          headers: { cookie: oldCookie },
        })
      );
      expect(oldError?.status).toEqual(404);

      // Old cookie + new shareId should fail (cookie is keyed by old shareId, JWT contains old shareId)
      const mismatchError = await getError(() =>
        anonymousUser.get(urlBuilder(GET_BASE_SHARE, { shareId: newShareId }), {
          headers: { cookie: oldCookie },
        })
      );
      // Should require re-authentication (401) since the new share still has password
      expect(mismatchError?.status).toEqual(401);
    });

    it('should handle concurrent creation of share for same nodeId', async () => {
      // Two concurrent requests to create a share for the same nodeId
      // Due to unique constraint on nodeId, at most one should succeed via create;
      // the other should either get a conflict error or be handled gracefully
      const results = await Promise.allSettled([
        createBaseShare(baseId, { nodeId: rootTableNodeId }),
        createBaseShare(baseId, { nodeId: rootTableNodeId }),
      ]);

      const successes = results.filter((r) => r.status === 'fulfilled');
      const failures = results.filter((r) => r.status === 'rejected');

      // At least one should succeed
      expect(successes.length).toBeGreaterThanOrEqual(1);
      // If both "succeed" (second sees existing → conflict before DB), that's fine too
      // The key invariant: only one share should exist for this nodeId
      expect(successes.length + failures.length).toBe(2);

      // Clean up all successfully created shares
      for (const result of successes) {
        const r = result as PromiseFulfilledResult<Awaited<ReturnType<typeof createBaseShare>>>;
        createdShareIds.push(r.value.data.shareId);
      }

      // Verify only one share exists for this nodeId
      const shareList = await listBaseShare(baseId);
      const sharesForNode = shareList.data.filter((s) => s.nodeId === rootTableNodeId);
      expect(sharesForNode.length).toBe(1);
    });

    it('should allow authenticated user to access share via share header', async () => {
      // Logged-in user (not anonymous) accesses share endpoints via X-Tea-Base-Share header
      const share = await createBaseShare(baseId, { nodeId: folderNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;

      // Authenticated user should be able to get base node list via share header
      const listRes = await anonymousUser.get(urlBuilder(GET_BASE_NODE_LIST, { baseId }), {
        headers: {
          [BASE_SHARE_ID_HEADER]: shareId,
        },
      });
      expect(listRes.status).toEqual(200);
      expect(Array.isArray(listRes.data)).toBe(true);

      // Should only see nodes under the shared folder
      const nodeIds = new Set(listRes.data.map((n: IBaseNodeVo) => n.id));
      expect(nodeIds.has(folderNodeId)).toBe(true);
      expect(nodeIds.has(childTableNodeId)).toBe(true);
      // Root table is outside the shared folder, should not be visible
      expect(nodeIds.has(rootTableNodeId)).toBe(false);
    });

    it('keeps a node share to its nodes when reading one node, and hides emails', async () => {
      const share = await createBaseShare(baseId, { nodeId: folderNodeId });
      createdShareIds.push(share.data.shareId);
      const headers = { [BASE_SHARE_ID_HEADER]: share.data.shareId };
      const readNode = (nodeId: string) =>
        anonymousUser.get<IBaseNodeVo>(urlBuilder(GET_BASE_NODE, { baseId, nodeId }), {
          headers,
          validateStatus: () => true,
        });

      const sharedNodes = (
        await anonymousUser.get<IBaseNodeVo[]>(urlBuilder(GET_BASE_NODE_LIST, { baseId }), {
          headers,
        })
      ).data;
      const sharedNodeIds = sharedNodes.map((node) => node.id);
      const folder = await readNode(folderNodeId);
      const childTable = await readNode(childTableNodeId);
      expect(folder.status).toEqual(200);
      expect(childTable.status).toEqual(200);
      expect(folder.data.children?.map(({ id }) => id)).toContain(childTableNodeId);

      // The root table lies outside the shared folder, by its node id and by its table id alike
      for (const nodeId of [rootTableNodeId, rootTableId]) {
        expect((await readNode(nodeId)).status).toEqual(403);
      }

      // A share hands nobody a collaborator's email
      for (const node of [...sharedNodes, folder.data, childTable.data]) {
        expect(sharedNodeIds).toContain(node.id);
        expect(node.resourceMeta.createdByUser?.name).toBeTruthy();
        expect(node.resourceMeta.createdByUser).not.toHaveProperty('email');
      }

      // A member still reads the emails
      const memberView = (await getBaseNodeList(baseId)).data.find(
        (node) => node.id === folderNodeId
      );
      expect(memberView?.resourceMeta.createdByUser?.email).toBeTruthy();
    });

    it('hides collaborator emails and disables email search on record collaborators for base and node shares', async () => {
      const memberEmail = `record-collab-${getRandomString(8).toLowerCase()}@example.com`;
      const memberAxios = await createNewUserAxios({ email: memberEmail, password: '12345678' });
      const member = (await memberAxios.get<IUserMeVo>(USER_ME)).data;
      const fieldName = `CollabOwner${getRandomString(4)}`;
      const collabTable = await createTable(baseId, {
        name: `record-collab-table-${getRandomString(6)}`,
        fields: [
          {
            name: fieldName,
            type: FieldType.User,
            options: { isMultiple: false },
          },
        ],
        records: [{ fields: { [fieldName]: { id: member.id, email: memberEmail } } }],
      });
      const fieldId = collabTable.fields!.find((field) => field.name === fieldName)!.id;
      const nodeList = await getBaseNodeList(baseId);
      const tableNodeId = nodeList.data.find((node) => node.resourceId === collabTable.id)!.id;

      const shareIds: string[] = [];
      try {
        const nodeShare = await createBaseShare(baseId, { nodeId: tableNodeId });
        shareIds.push(nodeShare.data.shareId);
        const wholeBaseShare = await createBaseShare(baseId, {});
        shareIds.push(wholeBaseShare.data.shareId);

        // Owner still sees email and can match by email.
        const ownerResponse = await getRecordGetCollaborators(collabTable.id, {
          fieldId,
          search: memberEmail,
        });
        expect(ownerResponse.status).toBe(200);
        const ownerItem = ownerResponse.data.find((item) => item.userId === member.id);
        expect(ownerItem?.email).toBe(memberEmail);

        for (const shareId of shareIds) {
          const headers = { [BASE_SHARE_ID_HEADER]: shareId };
          const listRes = await anonymousUser.get<IRecordGetCollaboratorsVo>(
            urlBuilder(RECORD_GET_COLLABORATORS, { tableId: collabTable.id }),
            { headers, params: { fieldId }, validateStatus: () => true }
          );
          expect(listRes.status).toBe(200);
          const found = listRes.data.find((item) => item.userId === member.id);
          expect(found).toBeDefined();
          for (const item of listRes.data) {
            expect(item).not.toHaveProperty('email');
          }

          // Search by email must not act as a match oracle (name prefix equals userName, so use full email).
          for (const search of [memberEmail, memberEmail.toUpperCase()]) {
            const searchRes = await anonymousUser.get<IRecordGetCollaboratorsVo>(
              urlBuilder(RECORD_GET_COLLABORATORS, { tableId: collabTable.id }),
              { headers, params: { fieldId, search }, validateStatus: () => true }
            );
            expect(searchRes.status).toBe(200);
            expect(searchRes.data).toEqual([]);
          }

          // Search by user name still works and returns no email.
          const byName = await anonymousUser.get<IRecordGetCollaboratorsVo>(
            urlBuilder(RECORD_GET_COLLABORATORS, { tableId: collabTable.id }),
            { headers, params: { fieldId, search: member.name }, validateStatus: () => true }
          );
          expect(byName.status).toBe(200);
          expect(byName.data.some((item) => item.userId === member.id)).toBe(true);
          for (const item of byName.data) {
            expect(item).not.toHaveProperty('email');
          }
        }
      } finally {
        for (const shareId of shareIds) {
          await deleteBaseShare(baseId, shareId).catch(() => undefined);
        }
        await deleteTable(baseId, collabTable.id).catch(() => undefined);
      }
    });
  });

  describe('BaseShare - allowEdit permission', () => {
    let editBaseId: string;
    let editTableId: string;
    let editTableNodeId: string;
    let editFolderNodeId: string;
    let loggedInUser: AxiosInstance;
    const createdShareIds: string[] = [];

    beforeAll(async () => {
      const base = await createBase({
        name: 'allowEdit-e2e',
        spaceId: globalThis.testConfig.spaceId,
      }).then((res) => res.data);
      editBaseId = base.id;

      const table = await createTable(editBaseId, { name: 'edit-table' });
      editTableId = table.id;

      const folder = await createBaseNode(editBaseId, {
        resourceType: BaseNodeResourceType.Folder,
        name: 'edit-folder',
      });
      editFolderNodeId = folder.data.id;

      const nodeList = await getBaseNodeList(editBaseId);
      const tableNode = nodeList.data.find((n) => n.resourceId === editTableId);
      if (!tableNode) throw new Error('Table node not found');
      editTableNodeId = tableNode.id;

      loggedInUser = await createNewUserAxios({
        email: 'allow-edit-e2e@test.com',
        password: 'TestPassword123!',
      });
    });

    afterAll(async () => {
      await permanentDeleteBase(editBaseId);
    });

    afterEach(async () => {
      for (const shareId of createdShareIds) {
        await deleteBaseShare(editBaseId, shareId).catch(() => undefined);
      }
      createdShareIds.length = 0;
    });

    it('should enforce allowEdit/allowSave mutual exclusivity on update', async () => {
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowSave: true });

      // Switch to allowEdit
      const updated = await updateBaseShare(editBaseId, share.data.shareId, {
        allowEdit: true,
      });
      expect(updated.data.allowEdit).toBe(true);
      expect(updated.data.allowSave).toBe(false);
    });

    it('should create fresh share after soft-deleted share is removed', async () => {
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowEdit: true, allowCopy: true });

      // Soft-delete it
      await deleteBaseShare(editBaseId, share.data.shareId);

      // Re-create with same nodeId — should create a fresh share with default settings
      const fresh = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(fresh.data.shareId);
      expect(fresh.data.enabled).toBe(true);
      expect(fresh.data.shareId).not.toEqual(share.data.shareId);
      expect(fresh.data.allowEdit).toBeNull();
      expect(fresh.data.allowCopy).toBeNull();
    });

    it('should grant editor-level permissions to logged-in user with allowEdit', async () => {
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowEdit: true });

      const permRes = await loggedInUser.get<ITablePermissionVo>(
        urlBuilder(GET_TABLE_PERMISSION, { baseId: editBaseId, tableId: editTableId }),
        { headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId } }
      );
      expect(permRes.status).toEqual(200);
      // Editor-level: can create/update/delete records
      expect(permRes.data.record['record|create']).toBe(true);
      expect(permRes.data.record['record|update']).toBe(true);
      expect(permRes.data.record['record|delete']).toBe(true);
      // Excluded: view|share must be denied
      expect(permRes.data.view['view|share']).toBeFalsy();
      expect(permRes.data.record['record|comment']).toBeFalsy();
    });

    it('keeps the comments of a shared record out of the share, and leaves them to members', async () => {
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowEdit: true });
      const headers = { [BASE_SHARE_ID_HEADER]: share.data.shareId };
      const recordId = (await getRecords(editTableId)).records[0].id;
      const content = (value: string) => [
        {
          type: CommentNodeType.Paragraph as const,
          children: [{ type: CommentNodeType.Text as const, value }],
        },
      ];
      const { data: comment } = await createComment(editTableId, recordId, {
        content: content('for members'),
        quoteId: null,
      });
      await createCommentSubscribe(editTableId, recordId);

      const ids = { tableId: editTableId, recordId, commentId: comment.id };
      const routes: [method: 'get' | 'post' | 'patch' | 'delete', url: string, data?: unknown][] = [
        ['get', urlBuilder(GET_COMMENT_LIST, ids)],
        ['get', urlBuilder(GET_COMMENT_DETAIL, ids)],
        ['get', urlBuilder(GET_RECORD_COMMENT_COUNT, ids)],
        ['post', urlBuilder(GET_COMMENT_COUNT, ids), { recordIds: [recordId] }],
        ['get', urlBuilder(GET_COMMENT_ATTACHMENT_URL, { ...ids, path: 'comment%2Fimage' })],
        ['get', urlBuilder(GET_COMMENT_SUBSCRIBE, ids)],
        ['post', urlBuilder(CREATE_COMMENT_SUBSCRIBE, ids)],
        ['delete', urlBuilder(DELETE_COMMENT_SUBSCRIBE, ids)],
        ['post', urlBuilder(CREATE_COMMENT, ids), { content: content('shared'), quoteId: null }],
        ['patch', urlBuilder(UPDATE_COMMENT, ids), { content: content('shared') }],
        ['patch', urlBuilder(CREATE_COMMENT_REACTION, ids), { reaction: '👍' }],
        ['delete', urlBuilder(DELETE_COMMENT_REACTION, ids), { reaction: '👍' }],
        ['delete', urlBuilder(DELETE_COMMENT, ids)],
      ];
      // A visitor who never signed in, one the share lets edit, and the owner on the share page
      for (const [who, client] of Object.entries({ anonymousUser, loggedInUser, owner: axios })) {
        for (const [method, url, data] of routes) {
          const res = await client.request<{ message?: string }>({
            method,
            url,
            data,
            headers,
            validateStatus: () => true,
          });
          expect([res.status, res.data?.message], `${who} ${method} ${url}`).toEqual([
            403,
            BASE_SHARE_DENIED_MESSAGE,
          ]);
        }
      }

      const { comments } = (await getCommentList(editTableId, recordId, {})).data;
      expect(comments.map(({ id, reaction }) => [id, reaction])).toEqual([[comment.id, undefined]]);
      expect(comments[0].content).toMatchObject(content('for members'));
      expect((await getCommentSubscribe(editTableId, recordId)).data).toMatchObject({
        createdBy: globalThis.testConfig.userId,
      });
    });

    it('does not let an editing share visitor share a view by creating or copying it', async () => {
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowEdit: true });
      const headers = { [BASE_SHARE_ID_HEADER]: share.data.shareId };
      const createUrl = urlBuilder(CREATE_VIEW, { tableId: editTableId });

      // A shared view opens a public link that outlives the base share: view|share, which
      // the share withholds, not view|create.
      for (const shareFields of [
        { enableShare: true },
        { shareId: `shr${'v'.repeat(16)}` },
        { shareMeta: { allowCopy: true } },
      ]) {
        const error = await getError(() =>
          loggedInUser.post(
            createUrl,
            { type: ViewType.Form, name: 'visitor form', ...shareFields },
            { headers }
          )
        );
        expect(error?.status).toBe(403);
      }
      const plain = await loggedInUser.post<IViewVo>(
        createUrl,
        { type: ViewType.Grid, name: 'visitor grid' },
        { headers }
      );
      expect(plain.status).toBe(201);
      expect(plain.data.enableShare).toBeFalsy();

      const source = (await createViewApi(editTableId, { type: ViewType.Form, name: 'owner form' }))
        .data;
      const sourceShare = await enableShareView({ tableId: editTableId, viewId: source.id });
      const copy = await loggedInUser.post<IViewVo>(
        urlBuilder(DUPLICATE_VIEW, { tableId: editTableId, viewId: source.id }),
        undefined,
        { headers }
      );
      expect(copy.status).toBe(201);
      expect(copy.data.enableShare).toBeFalsy();
      expect(copy.data.shareId).toBeUndefined();
      expect(copy.data.shareMeta).toBeUndefined();
      const views = (await getViewList(editTableId)).data;
      const storedCopy = views.find((view) => view.id === copy.data.id);
      expect(storedCopy?.enableShare).toBeFalsy();
      expect(storedCopy?.shareId).toBeUndefined();
      expect(views.find((view) => view.id === source.id)?.shareId).toBe(sourceShare.data.shareId);
    });

    it('does not let an editing share visitor turn the share of a view off', async () => {
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowEdit: true });
      const { id: viewId } = (
        await createViewApi(editTableId, { type: ViewType.Grid, name: 'owner shared grid' })
      ).data;
      await enableShareView({ tableId: editTableId, viewId });
      const isShared = async () =>
        Boolean(
          (await getViewList(editTableId)).data.find((view) => view.id === viewId)?.enableShare
        );

      const error = await getError(() =>
        loggedInUser.post(
          urlBuilder(DISABLE_SHARE_VIEW, { tableId: editTableId, viewId }),
          undefined,
          { headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId } }
        )
      );
      expect(error?.status).toBe(403);
      expect(await isShared()).toBe(true);

      await disableShareView({ tableId: editTableId, viewId });
      expect(await isShared()).toBe(false);
    });

    it('should only grant read-only permissions to anonymous user even with allowEdit', async () => {
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowEdit: true });

      const permRes = await anonymousUser.get<ITablePermissionVo>(
        urlBuilder(GET_TABLE_PERMISSION, { baseId: editBaseId, tableId: editTableId }),
        { headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId } }
      );
      expect(permRes.status).toEqual(200);
      // Anonymous user should NOT have write permissions
      expect(permRes.data.record['record|create']).toBeFalsy();
      expect(permRes.data.record['record|update']).toBeFalsy();
      expect(permRes.data.record['record|delete']).toBeFalsy();
    });

    it('should allow logged-in user to create records via allowEdit share', async () => {
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowEdit: true });

      const fields = await getFields(editTableId);
      const firstField = fields.data[0];

      const createRes = await loggedInUser.post(
        urlBuilder(CREATE_RECORD, { tableId: editTableId }),
        { records: [{ fields: { [firstField.id]: 'share-edit-test' } }], fieldKeyType: 'id' },
        { headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId } }
      );
      expect(createRes.status).toEqual(201);
      expect(createRes.data.records).toHaveLength(1);

      const recordId = createRes.data.records[0].id;

      // Update the record
      const updateRes = await loggedInUser.patch(
        urlBuilder(UPDATE_RECORD, { tableId: editTableId, recordId }),
        { record: { fields: { [firstField.id]: 'updated-via-share' } }, fieldKeyType: 'id' },
        { headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId } }
      );
      expect(updateRes.status).toEqual(200);

      // Delete the record
      const deleteRes = await loggedInUser.delete(
        urlBuilder(DELETE_RECORD_URL, { tableId: editTableId, recordId }),
        { headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId } }
      );
      expect(deleteRes.status).toEqual(200);
    });

    it.each(['node', 'whole-base'])(
      'lets a visitor of an editable %s share fill user cells with the people it lists',
      async (scope) => {
        const table = await createTable(editBaseId, {
          name: `user-cells-${scope}`,
          records: [],
          fields: [
            { name: 'title', type: FieldType.SingleLineText },
            { name: 'one', type: FieldType.User, options: { isMultiple: false } },
            { name: 'many', type: FieldType.User, options: { isMultiple: true } },
          ],
        });
        const [, one, many] = table.fields;
        const memberEmail = `share-user-cell-${getRandomString(8).toLowerCase()}@test.com`;
        await createNewUserAxios({ email: memberEmail, password: 'TestPassword123!' });
        await emailBaseInvitation({
          baseId: editBaseId,
          emailBaseInvitationRo: { emails: [memberEmail], role: Role.Viewer },
        });

        const node = (await getBaseNodeList(editBaseId)).data.find(
          (n) => n.resourceId === table.id
        );
        const { shareId } = (
          await createBaseShare(editBaseId, scope === 'node' ? { nodeId: node?.id } : {})
        ).data;
        createdShareIds.push(shareId);
        await updateBaseShare(editBaseId, shareId, { allowEdit: true });
        const config = { headers: { [BASE_SHARE_ID_HEADER]: shareId } };

        const { users } = (
          await loggedInUser.get<IListBaseCollaboratorUserVo>(
            urlBuilder(BASE_COLLABORATE_LIST_USER, { baseId: editBaseId }),
            config
          )
        ).data;
        expect(users.length).toBeGreaterThan(1);
        expect(users.some(({ email }) => email)).toBe(false);
        // The cell value the user picker builds from a listed person
        const [first, second] = users.map(({ id, name, avatar, email }) => ({
          id,
          title: name,
          avatarUrl: avatar,
          email,
        }));

        const create = (fields: Record<string, unknown>) =>
          loggedInUser.post<IRecordsVo>(
            urlBuilder(CREATE_RECORD, { tableId: table.id }),
            { records: [{ fields }], fieldKeyType: FieldKeyType.Id },
            config
          );
        const created = await create({ [one.id]: first, [many.id]: [first] });
        expect(created.status).toBe(201);
        const [record] = created.data.records;
        expect(record.fields[one.id]).toMatchObject({ id: first.id });
        expect(record.fields[one.id]).not.toHaveProperty('email');
        expect(record.fields[many.id]).toMatchObject([{ id: first.id }]);
        expect(JSON.stringify(record.fields)).not.toContain('"email":');

        const updated = await loggedInUser.patch(
          urlBuilder(UPDATE_RECORD, { tableId: table.id, recordId: record.id }),
          {
            record: {
              fields: {
                [one.id]: second,
                [many.id]: [...(record.fields[many.id] as unknown[]), second],
              },
            },
            fieldKeyType: FieldKeyType.Id,
          },
          config
        );
        expect(updated.status).toBe(200);
        expect(updated.data.fields[many.id]).toMatchObject([{ id: first.id }, { id: second.id }]);
        expect(JSON.stringify(updated.data.fields)).not.toContain('"email":');
        const read = await loggedInUser.get<IRecordsVo>(
          urlBuilder(GET_RECORDS_URL, { tableId: table.id }),
          { ...config, params: { fieldKeyType: FieldKeyType.Id } }
        );
        expect(read.data.records[0].fields[one.id]).toMatchObject({ id: second.id });
        expect(JSON.stringify(read.data.records)).not.toContain('"email":');
        const stored = (await getRecords(table.id, { fieldKeyType: FieldKeyType.Id })).records[0];
        expect(stored.fields[one.id]).toHaveProperty('email', expect.any(String));
        expect(stored.fields[one.id]).toMatchObject({ id: second.id });
        expect(stored.fields[many.id]).toMatchObject([{ id: first.id }, { id: second.id }]);

        // The visitor has an account but no access to the project
        const { id: visitorId } = (await loggedInUser.get<IUserMeVo>(USER_ME)).data;
        const error = await getError(() =>
          create({ [one.id]: { id: visitorId, title: 'visitor', email: '' } })
        );
        expect(error?.status).toBe(400);
        expect(error?.data).toMatchObject({ domainCode: 'validation.field.user_not_found' });

        await updateBaseShare(editBaseId, shareId, { allowEdit: false, allowCopy: true });
        const copied = await loggedInUser.post<ICopyVo>(
          urlBuilder(COPY_BY_ID_URL, { tableId: table.id }),
          {
            viewId: table.defaultViewId,
            selection: { recordIds: [record.id], fieldIds: [one.id, many.id] },
          },
          config
        );
        expect(copied.data.header).toMatchObject([{ sharedUser: true }, { sharedUser: true }]);
        expect(copied.data.rawContent).toMatchObject([
          [{ id: second.id }, [{ id: first.id }, { id: second.id }]],
        ]);
        expect(JSON.stringify(copied.data.rawContent)).not.toContain('"email":');
      }
    );

    it('retains a departed user only in their original cell when editing through a share', async () => {
      const memberEmail = `share-former-member-${getRandomString(8).toLowerCase()}@test.com`;
      const member = await createNewUserAxios({ email: memberEmail, password: 'TestPassword123!' });
      const { id: departedId } = (await member.get<IUserMeVo>(USER_ME)).data;
      await emailBaseInvitation({
        baseId: editBaseId,
        emailBaseInvitationRo: { emails: [memberEmail], role: Role.Viewer },
      });

      const table = await createTable(editBaseId, {
        name: 'share-retains-departed-user',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          {
            name: 'Assignees',
            type: FieldType.User,
            options: { isMultiple: true, shouldNotify: false },
          },
          {
            name: 'Reviewers',
            type: FieldType.User,
            options: { isMultiple: true, shouldNotify: false },
          },
        ],
        records: [{ fields: { Title: 'Assigned' } }, { fields: { Title: 'Unassigned' } }],
      });
      const [, assignees, reviewers] = table.fields;
      const [assigned, unassigned] = table.records;
      const current = (await getUserCollaborators(editBaseId)).data.users.find(
        ({ id }) => id !== departedId
      )!;
      const currentUser = { id: current.id, email: '' };
      await updateRecord(table.id, assigned.id, {
        record: { fields: { [assignees.id]: [{ id: departedId }] } },
        fieldKeyType: FieldKeyType.Id,
      });
      await deleteBaseCollaborator({
        baseId: editBaseId,
        deleteBaseCollaboratorRo: { principalId: departedId, principalType: PrincipalType.User },
      });

      const { shareId: baseShareId } = (await createBaseShare(editBaseId, {})).data;
      createdShareIds.push(baseShareId);
      await updateBaseShare(editBaseId, baseShareId, { allowEdit: true });
      const viewId = table.defaultViewId!;
      const { shareId: viewShareId } = (await enableShareView({ tableId: table.id, viewId })).data;
      await updateViewShareMeta(table.id, viewId, { allowEdit: true, includeRecords: true });
      const patchView = (fields: Record<string, unknown>) =>
        loggedInUser.patch(
          urlBuilder(UPDATE_RECORD, { tableId: table.id, recordId: assigned.id }),
          { record: { fields }, fieldKeyType: FieldKeyType.Id },
          { headers: { [SHARE_VIEW_ID_HEADER]: viewShareId } }
        );
      const patchBase = (records: { id: string; fields: Record<string, unknown> }[]) =>
        loggedInUser.patch(
          urlBuilder(UPDATE_RECORDS, { tableId: table.id }),
          { records, fieldKeyType: FieldKeyType.Id },
          { headers: { [BASE_SHARE_ID_HEADER]: baseShareId } }
        );
      const retainedUser = { id: departedId, title: 'Forged profile', email: '' };
      const userNotFound = { status: 400, data: { domainCode: 'validation.field.user_not_found' } };

      // The regular record route remains collaborator-scoped for bare IDs.
      const deniedWithoutShare = await getError(() =>
        updateRecord(table.id, assigned.id, {
          record: { fields: { [assignees.id]: [retainedUser, currentUser] } },
          fieldKeyType: FieldKeyType.Id,
        })
      );
      expect(deniedWithoutShare).toMatchObject(userNotFound);

      expect((await patchView({ [assignees.id]: [retainedUser, currentUser] })).status).toBe(200);
      const deniedOtherField = await getError(() => patchView({ [reviewers.id]: [retainedUser] }));
      expect(deniedOtherField).toMatchObject(userNotFound);

      const firstRowWithRetained = {
        id: assigned.id,
        fields: { [assignees.id]: [currentUser, retainedUser] },
      };
      const deniedOtherRecord = await getError(() =>
        patchBase([
          firstRowWithRetained,
          { id: unassigned.id, fields: { [assignees.id]: [retainedUser] } },
        ])
      );
      expect(deniedOtherRecord).toMatchObject(userNotFound);
      const batch = await patchBase([
        firstRowWithRetained,
        { id: unassigned.id, fields: { [assignees.id]: [currentUser] } },
      ]);
      expect(batch.status).toBe(200);

      const { records } = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
      expect(records.find(({ id }) => id === assigned.id)?.fields[assignees.id]).toMatchObject([
        { id: current.id },
        { id: departedId },
      ]);
      expect(records.find(({ id }) => id === unassigned.id)?.fields[assignees.id]).toMatchObject([
        { id: current.id },
      ]);

      await patchView({ [assignees.id]: [currentUser] });
      const deniedReaddition = await getError(() => patchBase([firstRowWithRetained]));
      expect(deniedReaddition).toMatchObject(userNotFound);
    });

    it('should deny anonymous user record creation even with allowEdit', async () => {
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowEdit: true });

      const fields = await getFields(editTableId);
      const firstField = fields.data[0];

      const error = await getError(() =>
        anonymousUser.post(
          urlBuilder(CREATE_RECORD, { tableId: editTableId }),
          { records: [{ fields: { [firstField.id]: 'should-fail' } }], fieldKeyType: 'id' },
          { headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId } }
        )
      );
      expect(error?.status).toEqual(403);
    });

    it('should cap permissions at share level even for base owner', async () => {
      // The default test user is the base owner
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowEdit: true });

      // Access via share header — should get editor-level, not owner-level
      const permRes = await loggedInUser.get<ITablePermissionVo>(
        urlBuilder(GET_TABLE_PERMISSION, { baseId: editBaseId, tableId: editTableId }),
        { headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId } }
      );
      expect(permRes.status).toEqual(200);
      // view|share is excluded from share permissions, even though owner normally has it
      expect(permRes.data.view['view|share']).toBeFalsy();
    });

    it('should include allowEdit in shareMeta via public API', async () => {
      const share = await createBaseShare(editBaseId, { nodeId: editTableNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(editBaseId, share.data.shareId, { allowEdit: true });

      const res = await anonymousUser.get<IGetBaseShareVo>(
        urlBuilder(GET_BASE_SHARE, { shareId: share.data.shareId })
      );
      expect(res.status).toEqual(200);
      expect(res.data.shareMeta.allowEdit).toBe(true);
    });
  });

  describe('Whole Base Share', () => {
    const createdShareIds: string[] = [];

    afterEach(async () => {
      for (const shareId of createdShareIds) {
        await deleteBaseShare(baseId, shareId).catch(() => undefined);
      }
      createdShareIds.length = 0;
    });

    it('should create whole-base share (no nodeId)', async () => {
      const res = await createBaseShare(baseId, {});
      createdShareIds.push(res.data.shareId);
      expect(res.status).toEqual(201);
      expect(res.data.baseId).toEqual(baseId);
      expect(res.data.shareId).toBeDefined();
      expect(res.data.nodeId).toBeNull();
      expect(res.data.enabled).toBe(true);
    });

    it('should prevent duplicate whole-base share', async () => {
      const share = await createBaseShare(baseId, {});
      createdShareIds.push(share.data.shareId);

      const error = await getError(() => createBaseShare(baseId, {}));
      expect(error?.status).toEqual(409);
    });

    it('should get base-level share via /node endpoint (no nodeId)', async () => {
      const share = await createBaseShare(baseId, {});
      createdShareIds.push(share.data.shareId);

      const res = await getBaseLevelShare(baseId);
      expect(res.status).toEqual(200);
      expect(res.data).not.toBeNull();
      expect(res.data!.shareId).toEqual(share.data.shareId);
      expect(res.data!.nodeId).toBeNull();
    });

    it('should include whole-base share in list with nodeId null', async () => {
      const share = await createBaseShare(baseId, {});
      createdShareIds.push(share.data.shareId);

      const res = await listBaseShare(baseId);
      expect(res.status).toEqual(200);
      const baseShareEntry = res.data.find((s) => s.nodeId === null);
      expect(baseShareEntry).toBeDefined();
    });

    it('should return valid defaultUrl for whole-base share via public API', async () => {
      const share = await createBaseShare(baseId, {});
      createdShareIds.push(share.data.shareId);

      const res = await anonymousUser.get<IGetBaseShareVo>(
        urlBuilder(GET_BASE_SHARE, { shareId: share.data.shareId })
      );
      expect(res.status).toEqual(200);
      expect(res.data.shareMeta.nodeId).toBeNull();
      expect(res.data.defaultUrl).toBeDefined();
      // Should point to first table in base
      expect(res.data.defaultUrl).toContain(`/base/${baseId}/table/`);
    });

    it('should allow allowEdit for whole-base share', async () => {
      const share = await createBaseShare(baseId, {});
      createdShareIds.push(share.data.shareId);
      const updated = await updateBaseShare(baseId, share.data.shareId, { allowEdit: true });
      expect(updated.data.allowEdit).toBe(true);
      expect(updated.data.allowSave).toBe(false);
    });

    it('should update whole-base share settings', async () => {
      const share = await createBaseShare(baseId, {});
      createdShareIds.push(share.data.shareId);

      const updateRes = await updateBaseShare(baseId, share.data.shareId, {
        allowCopy: true,
        allowEdit: true,
      });
      expect(updateRes.status).toEqual(200);
      expect(updateRes.data.allowCopy).toBe(true);
      expect(updateRes.data.allowEdit).toBe(true);
    });

    it('should delete (soft) whole-base share', async () => {
      const share = await createBaseShare(baseId, {});
      const shareId = share.data.shareId;

      await deleteBaseShare(baseId, shareId);

      const res = await getBaseLevelShare(baseId);
      expect(res.data).toBeFalsy();
    });

    it('should coexist with node-level shares', async () => {
      // Create both whole-base and node-level shares
      const baseShare = await createBaseShare(baseId, {});
      createdShareIds.push(baseShare.data.shareId);

      const nodeShare = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(nodeShare.data.shareId);
      // Both should work independently
      const list = await listBaseShare(baseId);
      expect(list.data.length).toBeGreaterThanOrEqual(2);

      const baseShareRes = await anonymousUser.get<IGetBaseShareVo>(
        urlBuilder(GET_BASE_SHARE, { shareId: baseShare.data.shareId })
      );
      expect(baseShareRes.status).toEqual(200);
      expect(baseShareRes.data.shareMeta.nodeId).toBeNull();

      const nodeRes = await anonymousUser.get<IGetBaseShareVo>(
        urlBuilder(GET_BASE_SHARE, { shareId: nodeShare.data.shareId })
      );
      expect(nodeRes.status).toEqual(200);
      expect(nodeRes.data.shareMeta.nodeId).toEqual(rootTableNodeId);
    });

    it('should support password protection for whole-base share', async () => {
      const password = 'wholebase123';
      const share = await createBaseShare(baseId, {});
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(baseId, share.data.shareId, { password });

      // Access without password should fail
      const error = await getError(() =>
        anonymousUser.get(urlBuilder(GET_BASE_SHARE, { shareId: share.data.shareId }))
      );
      expect(error?.status).toEqual(401);

      // Auth with correct password should work
      const authRes = await anonymousUser.post(
        urlBuilder(BASE_SHARE_AUTH, { shareId: share.data.shareId }),
        { password }
      );
      expect(authRes.status).toEqual(200);
      expect(authRes.data.token).toBeDefined();
    });

    it('should show all nodes in base via share header for whole-base share', async () => {
      const share = await createBaseShare(baseId, {});
      createdShareIds.push(share.data.shareId);

      const listRes = await anonymousUser.get<IBaseNodeVo[]>(
        urlBuilder(GET_BASE_NODE_LIST, { baseId }),
        {
          headers: {
            [BASE_SHARE_ID_HEADER]: share.data.shareId,
          },
        }
      );
      expect(listRes.status).toEqual(200);
      const nodeIds = new Set(listRes.data.map((n: IBaseNodeVo) => n.id));
      // Both root table and folder should be visible
      expect(nodeIds.has(rootTableNodeId)).toBe(true);
      expect(nodeIds.has(folderNodeId)).toBe(true);
      expect(nodeIds.has(childTableNodeId)).toBe(true);
    });

    it('should copy whole-base share with all tables', async () => {
      const space = await createSpace({ name: 'whole-base-copy-space' });
      let copiedBaseId: string | undefined;

      try {
        const share = await createBaseShare(baseId, {});
        createdShareIds.push(share.data.shareId);
        await updateBaseShare(baseId, share.data.shareId, { allowSave: true });

        const copyRes = await copyBaseShare(share.data.shareId, {
          spaceId: space.data.id,
          name: 'copied-whole-base',
          withRecords: true,
        });

        expect(copyRes.status).toEqual(200);
        copiedBaseId = copyRes.data.id;

        // Verify all tables from the original base are copied
        const tableList = await getTableList(copiedBaseId);
        const tableNames = tableList.data
          .map((t) => t.name)
          .sort((a, b) => Number(a > b) - Number(a < b));
        expect(tableNames).toContain('root-table');
        expect(tableNames).toContain('child-table');
      } finally {
        if (copiedBaseId) await permanentDeleteBase(copiedBaseId);
        await deleteSpace(space.data.id);
      }
    });

    it('should reject copy of whole-base share when allowSave is false', async () => {
      const space = await createSpace({ name: 'whole-base-copy-reject-space' });

      try {
        const share = await createBaseShare(baseId, {});
        createdShareIds.push(share.data.shareId);

        const error = await getError(() =>
          copyBaseShare(share.data.shareId, {
            spaceId: space.data.id,
            name: 'should-not-copy',
            withRecords: false,
          })
        );
        expect(error?.status).toEqual(403);
      } finally {
        await deleteSpace(space.data.id);
      }
    });

    it('should reject cross-base access via whole-base share header', async () => {
      const share = await createBaseShare(baseId, {});
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;
      await updateBaseShare(baseId, shareId, { allowEdit: true });

      const attacker = await createNewUserAxios({
        email: 'whole-base-share-attacker@test.com',
        password: 'TestPassword123!',
      });

      const ownBaseRes = await attacker.get(urlBuilder(GET_BASE_NODE_LIST, { baseId }), {
        headers: { [BASE_SHARE_ID_HEADER]: shareId },
      });
      expect(ownBaseRes.status).toEqual(200);

      const victimBase = await createBase({
        name: 'whole-base-share-victim',
        spaceId: globalThis.testConfig.spaceId,
      }).then((res) => res.data);

      try {
        const exportError = await getError(() =>
          attacker.get(urlBuilder(EXPORT_BASE, { baseId: victimBase.id }), {
            headers: { [BASE_SHARE_ID_HEADER]: shareId },
          })
        );
        expect(exportError?.status).toEqual(403);

        const listError = await getError(() =>
          attacker.get(urlBuilder(GET_BASE_NODE_LIST, { baseId: victimBase.id }), {
            headers: { [BASE_SHARE_ID_HEADER]: shareId },
          })
        );
        expect(listError?.status).toEqual(403);
      } finally {
        await permanentDeleteBase(victimBase.id);
      }
    });
  });

  describe('BaseShare - User-scoped endpoints with share header', () => {
    let shareId: string;
    let loggedInUser: AxiosInstance;
    let userSpaceId: string;

    beforeAll(async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      shareId = share.data.shareId;

      loggedInUser = await createNewUserAxios({
        email: 'share-user-scoped-e2e@test.com',
        password: 'TestPassword123!',
      });

      // Create a space owned by the logged-in user
      const space = await loggedInUser.post<{ id: string; name: string }>('/space', {
        name: 'user-scoped-test-space',
      });
      userSpaceId = space.data.id;
    });

    afterAll(async () => {
      await deleteBaseShare(baseId, shareId).catch(() => undefined);
      await loggedInUser.delete(`/space/${userSpaceId}`).catch(() => undefined);
    });

    it('refuses project-level routes a share must not reach, and still opens the shared table', async () => {
      const get = (url: string) =>
        loggedInUser.get(url, {
          headers: { [BASE_SHARE_ID_HEADER]: shareId },
          validateStatus: () => true,
        });
      // Each answers for the whole project, not for the node the share was made for, and no
      // share page calls it; each is refused by the share check itself, not by some permission
      // the share happens to lack
      for (const url of [
        `/base/${baseId}/export`,
        `/base/${baseId}/export-stream`,
        `/base/${baseId}/collaborators`,
        `/base/${baseId}/duplicate-check`,
        `/template/by-base/${baseId}`,
        // under the shared table's own path, yet answering for the project: delete-references
        // names the tables and fields elsewhere that point at it
        ...[
          'default-view-id',
          'delete-references',
          'actor-columns',
          'duplicate-check',
          'index/policy',
          'index/query-policy',
        ].map((route) => `/base/${baseId}/table/${rootTableId}/${route}`),
        urlBuilder(LIST_BASE_SHARE, { baseId }),
        urlBuilder(GET_BASE_LEVEL_SHARE, { baseId }),
        urlBuilder(GET_BASE_SHARE_BY_NODE_ID, { baseId, nodeId: rootTableNodeId }),
      ]) {
        const { status, data } = await get(url);
        expect([status, data?.message], url).toEqual([403, BASE_SHARE_DENIED_MESSAGE]);
      }
      // the same for a visitor who never signed in
      const anonymous = await anonymousUser.get(
        `/base/${baseId}/table/${rootTableId}/delete-references`,
        { headers: { [BASE_SHARE_ID_HEADER]: shareId }, validateStatus: () => true }
      );
      expect([anonymous.status, anonymous.data?.message]).toEqual([403, BASE_SHARE_DENIED_MESSAGE]);
      // A route the share pages call answers only for the table the share covers: the table
      // itself, and what the node's info dialog reads of it
      for (const route of [GET_TABLE, GET_TABLE_SEARCH_VECTOR_STATUS]) {
        const status = async (tableId: string) =>
          (await get(urlBuilder(route, { baseId, tableId }))).status;
        expect(await status(rootTableId), route).toEqual(200);
        expect(await status(childTableId), route).toEqual(403);
      }
    });

    it('lets a share visitor pick collaborators by name, never by email', async () => {
      const list = (search?: string) =>
        loggedInUser.get<IListBaseCollaboratorUserVo>(
          urlBuilder(BASE_COLLABORATE_LIST_USER, { baseId }),
          { headers: { [BASE_SHARE_ID_HEADER]: shareId }, params: { search } }
        );
      const owner = (await getUserCollaborators(baseId)).data.users[0];
      expect(owner.email).toBeTruthy();

      const { users } = (await list()).data;
      expect(users.map(({ id }) => id)).toContain(owner.id);
      expect(users.every(({ email }) => email === '')).toBe(true);
      expect((await list(owner.name)).data.users.map(({ id }) => id)).toContain(owner.id);
      expect((await list(owner.email)).data.users).toEqual([]);
    });

    it('should allow logged-in user to list spaces with share header', async () => {
      const res = await loggedInUser.get('/space', {
        headers: { [BASE_SHARE_ID_HEADER]: shareId },
      });
      expect(res.status).toEqual(200);
      expect(Array.isArray(res.data)).toBe(true);
      expect(res.data.length).toBeGreaterThan(0);
    });

    it('should allow logged-in user to list bases in space with share header', async () => {
      const res = await loggedInUser.get(`/space/${userSpaceId}/base`, {
        headers: { [BASE_SHARE_ID_HEADER]: shareId },
      });
      expect(res.status).toEqual(200);
      expect(Array.isArray(res.data)).toBe(true);
    });

    it('should allow logged-in user to create space with share header', async () => {
      const res = await loggedInUser.post(
        '/space',
        { name: 'created-with-share-header' },
        { headers: { [BASE_SHARE_ID_HEADER]: shareId } }
      );
      expect(res.status).toEqual(201);
      // Clean up
      await loggedInUser.delete(`/space/${res.data.id}`).catch(() => undefined);
    });

    it('should allow copy base share when spaceId in body triggers PermissionGuard', async () => {
      // The copy endpoint has @ResourceMeta('spaceId', 'body') + @Permissions('base|create').
      // PermissionGuard must skip share check for space-scoped resourceId,
      // otherwise the spaceId gets rejected as "not accessible via share".
      const allowSaveShare = await createBaseShare(baseId, { nodeId: folderNodeId });
      await updateBaseShare(baseId, allowSaveShare.data.shareId, { allowSave: true });
      let copiedBaseId: string | undefined;

      try {
        // Use loggedInUser's axios to copy into their own space
        const copyRes = await loggedInUser.post(
          urlBuilder(COPY_BASE_SHARE, { shareId: allowSaveShare.data.shareId }),
          { spaceId: userSpaceId, name: 'copy-with-share-header', withRecords: false }
        );
        expect(copyRes.status).toEqual(200);
        copiedBaseId = copyRes.data.id;
      } finally {
        if (copiedBaseId) {
          await loggedInUser.delete(`/base/${copiedBaseId}/permanent`).catch(() => undefined);
        }
        await deleteBaseShare(baseId, allowSaveShare.data.shareId).catch(() => undefined);
      }
    });
  });

  describe('BaseShare - node scoped dashboards', () => {
    const createdShareIds: string[] = [];
    let dashboardId: string;
    let dashboardNodeId: string;
    let pluginId: string;
    let pluginInstallId: string;

    const shareHeaders = (shareId: string) => ({
      headers: { [BASE_SHARE_ID_HEADER]: shareId },
    });

    // The dashboard node is written by an event listener after the create call returns.
    const findDashboardNode = async () => {
      for (let attempt = 0; attempt < 20; attempt++) {
        const nodeList = await getBaseNodeList(baseId);
        const node = nodeList.data.find((item) => item.resourceId === dashboardId);
        if (node) return node;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error('Dashboard node not found in base node list');
    };

    beforeAll(async () => {
      const dashboard = await createDashboard(baseId, { name: 'share-dashboard' });
      dashboardId = dashboard.data.id;

      const plugin = await createPlugin({
        name: 'share-dash-plugin',
        logo: 'https://logo.com',
        positions: [PluginPosition.Dashboard],
      });
      pluginId = plugin.data.id;
      await submitPlugin(pluginId);
      await publishPlugin(pluginId);
      const installed = await installPlugin(baseId, dashboardId, {
        name: 'share-dash-plugin',
        pluginId,
      });
      pluginInstallId = installed.data.pluginInstallId;

      dashboardNodeId = (await findDashboardNode()).id;
    });

    afterAll(async () => {
      await deleteDashboard(baseId, dashboardId).catch(() => undefined);
      await deletePlugin(pluginId).catch(() => undefined);
    });

    afterEach(async () => {
      for (const shareId of createdShareIds) {
        await deleteBaseShare(baseId, shareId).catch(() => undefined);
      }
      createdShareIds.length = 0;
    });

    const expectDashboardVisible = async (shareId: string) => {
      const listRes = await anonymousUser.get<IGetDashboardListVo>(
        urlBuilder(GET_DASHBOARD_LIST, { baseId }),
        shareHeaders(shareId)
      );
      expect(listRes.status).toEqual(200);
      expect(listRes.data.map((item) => item.id)).toContain(dashboardId);

      const getRes = await anonymousUser.get(
        urlBuilder(GET_DASHBOARD, { baseId, id: dashboardId }),
        shareHeaders(shareId)
      );
      expect(getRes.status).toEqual(200);

      const pluginRes = await anonymousUser.get(
        urlBuilder(GET_DASHBOARD_INSTALL_PLUGIN, { baseId, dashboardId, pluginInstallId }),
        shareHeaders(shareId)
      );
      expect(pluginRes.status).toEqual(200);
    };

    it('hides dashboards outside a table-scoped share', async () => {
      const share = await createBaseShare(baseId, { nodeId: rootTableNodeId });
      createdShareIds.push(share.data.shareId);
      const shareId = share.data.shareId;

      const listRes = await anonymousUser.get<IGetDashboardListVo>(
        urlBuilder(GET_DASHBOARD_LIST, { baseId }),
        shareHeaders(shareId)
      );
      expect(listRes.status).toEqual(200);
      expect(listRes.data.map((item) => item.id)).not.toContain(dashboardId);

      const getDashboardError = await getError(() =>
        anonymousUser.get(
          urlBuilder(GET_DASHBOARD, { baseId, id: dashboardId }),
          shareHeaders(shareId)
        )
      );
      expect(getDashboardError?.status).toEqual(403);

      const pluginError = await getError(() =>
        anonymousUser.get(
          urlBuilder(GET_DASHBOARD_INSTALL_PLUGIN, { baseId, dashboardId, pluginInstallId }),
          shareHeaders(shareId)
        )
      );
      expect(pluginError?.status).toEqual(403);
    });

    it('exposes dashboards through a whole-base share', async () => {
      const share = await createBaseShare(baseId, {});
      createdShareIds.push(share.data.shareId);
      await expectDashboardVisible(share.data.shareId);
    });

    it('exposes a dashboard inside a shared folder', async () => {
      await moveBaseNode(baseId, dashboardNodeId, { parentId: folderNodeId });
      const share = await createBaseShare(baseId, { nodeId: folderNodeId });
      createdShareIds.push(share.data.shareId);
      await expectDashboardVisible(share.data.shareId);
    });
  });

  describe('BaseShare - scoped table reads', () => {
    it('lists the shared table and preserves link labels in its records', async () => {
      const { data: base } = await createBase({
        name: 'base-share-table-scope',
        spaceId: globalThis.testConfig.spaceId,
      });
      try {
        const orders = await createTable(base.id, { name: 'Orders' });
        const customers = await createTable(base.id, { name: 'Customers' });
        const customerId = customers.records[0].id;
        await updateRecord(customers.id, customerId, {
          fieldKeyType: FieldKeyType.Id,
          record: { fields: { [customers.fields[0].id]: 'Customer A' } },
        });
        const { data: customerField } = await createField(orders.id, {
          name: 'customer',
          type: FieldType.Link,
          options: { relationship: Relationship.ManyMany, foreignTableId: customers.id },
        });
        await updateRecord(orders.id, orders.records[0].id, {
          fieldKeyType: FieldKeyType.Id,
          record: { fields: { [customerField.id]: [{ id: customerId }] } },
        });

        const { data: nodes } = await getBaseNodeList(base.id);
        const ordersNode = nodes.find((node) => node.resourceId === orders.id);
        if (!ordersNode) throw new Error('Orders node not found');
        const { data: share } = await createBaseShare(base.id, { nodeId: ordersNode.id });
        const options = { headers: { [BASE_SHARE_ID_HEADER]: share.shareId } };

        const { data: tables } = await anonymousUser.get<ITableListVo>(
          urlBuilder(GET_TABLE_LIST, { baseId: base.id }),
          options
        );
        expect(tables.map((table) => table.id)).toEqual([orders.id]);

        const { data: table } = await anonymousUser.get<ITableVo>(
          urlBuilder(GET_TABLE, { baseId: base.id, tableId: orders.id }),
          options
        );
        expect(table.id).toBe(orders.id);

        const { data } = await anonymousUser.get<IRecordsVo>(
          urlBuilder(GET_RECORDS_URL, { tableId: orders.id }),
          { ...options, params: { fieldKeyType: FieldKeyType.Id } }
        );
        const order = data.records.find((record) => record.id === orders.records[0].id);
        expect(order?.fields[customerField.id]).toEqual([{ id: customerId, title: 'Customer A' }]);
      } finally {
        await permanentDeleteBase(base.id);
      }
    });
  });

  describe('BaseShare - a table the shared one links to', () => {
    const createdShareIds: string[] = [];
    let linkBaseId: string;
    let ordersTableId: string;
    let customersTableId: string;
    let unlinkedTableId: string;
    let ordersNodeId: string;
    let customerRecordId: string;
    let customerPrimaryFieldId: string;
    let ordersLinkFieldId: string;
    let customersLinkFieldId: string;
    let loggedInUser: AxiosInstance;

    beforeAll(async () => {
      const base = await createBase({
        name: 'base-share-linked-table',
        spaceId: globalThis.testConfig.spaceId,
      }).then((res) => res.data);
      linkBaseId = base.id;

      const orders = await createTable(linkBaseId, { name: 'Orders' });
      const customers = await createTable(linkBaseId, { name: 'Customers' });
      const unlinked = await createTable(linkBaseId, { name: 'Unlinked' });
      ordersTableId = orders.id;
      customersTableId = customers.id;
      unlinkedTableId = unlinked.id;
      customerPrimaryFieldId = customers.fields[0].id;
      customerRecordId = customers.records[0].id;

      const ordersLink = await createField(ordersTableId, {
        name: 'customer',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: customersTableId,
        },
      });
      ordersLinkFieldId = ordersLink.data.id;
      // the link is two-way: Customers got a field that points back at Orders
      customersLinkFieldId = (ordersLink.data.options as ILinkFieldOptions).symmetricFieldId!;

      const nodeList = await getBaseNodeList(linkBaseId);
      const ordersNode = nodeList.data.find((node) => node.resourceId === ordersTableId);
      if (!ordersNode) throw new Error('Orders node not found');
      ordersNodeId = ordersNode.id;

      loggedInUser = await createNewUserAxios({
        email: `linked-table-e2e-${Date.now()}@test.com`,
        password: 'TestPassword123!',
      });
    });

    afterAll(async () => {
      await permanentDeleteBase(linkBaseId);
    });

    afterEach(async () => {
      for (const shareId of createdShareIds) {
        await deleteBaseShare(linkBaseId, shareId).catch(() => undefined);
      }
      createdShareIds.length = 0;
    });

    it('lists and opens only the shared table, not the table it links to', async () => {
      const share = await createBaseShare(linkBaseId, { nodeId: ordersNodeId });
      createdShareIds.push(share.data.shareId);
      const get = <T>(url: string, params?: Record<string, unknown>) =>
        anonymousUser.get<T>(url, {
          headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId },
          params,
          validateStatus: () => true,
        });
      const snapshotUrl = `/base/${linkBaseId}/table/socket/snapshot-bulk`;

      const tables = await get<ITableVo[]>(urlBuilder(GET_TABLE_LIST, { baseId: linkBaseId }));
      expect(tables.data.map(({ id }) => id)).toEqual([ordersTableId]);
      // the realtime table collection reads these two routes
      const docIds = await get<{ ids: string[] }>(`/base/${linkBaseId}/table/socket/doc-ids`);
      expect(docIds.data.ids).toEqual([ordersTableId]);
      const snapshots = await get<{ id: string }[]>(snapshotUrl, { ids: [ordersTableId] });
      expect(snapshots.data.map(({ id }) => id)).toEqual([ordersTableId]);

      // the linked table is as far out of reach as one nothing links to
      for (const tableId of [customersTableId, unlinkedTableId]) {
        const statuses = [
          (await get(snapshotUrl, { ids: [ordersTableId, tableId] })).status,
          (await get(urlBuilder(GET_TABLE, { baseId: linkBaseId, tableId }))).status,
          (await get(urlBuilder(GET_RECORDS_URL, { tableId }))).status,
        ];
        expect(statuses, tableId).toEqual([403, 403, 403]);
      }
    });

    it('opens the link view of a shared field only when the share covers the linked table', async () => {
      const nodeShare = await createBaseShare(linkBaseId, { nodeId: ordersNodeId });
      const wholeShare = await createBaseShare(linkBaseId, {});
      createdShareIds.push(nodeShare.data.shareId, wholeShare.data.shareId);
      const readLinkView = (fieldId: string, shareId?: string) =>
        anonymousUser.get<{ tableId: string }>(urlBuilder(SHARE_VIEW_GET, { shareId: fieldId }), {
          headers: shareId ? { [BASE_SHARE_ID_HEADER]: shareId } : {},
          validateStatus: () => true,
        });

      // a share of the whole project covers both tables: record detail and the record picker
      // read the linked records through this view, from either side of the link
      const linkView = await readLinkView(ordersLinkFieldId, wholeShare.data.shareId);
      expect([linkView.status, linkView.data.tableId]).toEqual([200, customersTableId]);
      expect((await readLinkView(customersLinkFieldId, wholeShare.data.shareId)).status).toEqual(
        200
      );
      // a share of Orders alone does not cover Customers, from either side
      expect((await readLinkView(ordersLinkFieldId, nodeShare.data.shareId)).status).toEqual(403);
      expect((await readLinkView(customersLinkFieldId, nodeShare.data.shareId)).status).toEqual(
        403
      );
      // and without a share the visitor has no claim on the field at all
      expect((await readLinkView(ordersLinkFieldId)).status).toEqual(403);
    });

    it('lets an allowEdit share edit the shared table and nothing it links to', async () => {
      const share = await createBaseShare(linkBaseId, { nodeId: ordersNodeId });
      createdShareIds.push(share.data.shareId);
      await updateBaseShare(linkBaseId, share.data.shareId, { allowEdit: true });
      const options = { headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId } };

      const ordersCreate = await loggedInUser.post(
        urlBuilder(CREATE_RECORD, { tableId: ordersTableId }),
        { records: [{ fields: {} }], fieldKeyType: 'id' },
        options
      );
      expect(ordersCreate.status).toEqual(201);

      const customerRecordUrl = { tableId: customersTableId, recordId: customerRecordId };
      const errors = await Promise.all([
        getError(() =>
          loggedInUser.get(urlBuilder(GET_RECORDS_URL, { tableId: customersTableId }), options)
        ),
        getError(() =>
          loggedInUser.post(
            urlBuilder(CREATE_RECORD, { tableId: customersTableId }),
            {
              records: [{ fields: { [customerPrimaryFieldId]: 'new-customer' } }],
              fieldKeyType: 'id',
            },
            options
          )
        ),
        getError(() =>
          loggedInUser.patch(
            urlBuilder(UPDATE_RECORD, customerRecordUrl),
            { record: { fields: { [customerPrimaryFieldId]: 'renamed' } }, fieldKeyType: 'id' },
            options
          )
        ),
        getError(() =>
          loggedInUser.delete(urlBuilder(DELETE_RECORD_URL, customerRecordUrl), options)
        ),
      ]);
      expect(errors.map((error) => error?.status)).toEqual([403, 403, 403, 403]);
    });

    describe('link cells and the titles behind a filter', () => {
      const customerName = 'Acme';
      const windowId = 'win-share-link-targets';
      let ordersViewId: string;

      beforeAll(async () => {
        await updateRecord(customersTableId, customerRecordId, {
          fieldKeyType: FieldKeyType.Id,
          record: { fields: { [customerPrimaryFieldId]: customerName } },
        });
        ordersViewId = (await getViewList(ordersTableId)).data[0].id;
      });

      const openShare = async (nodeId?: string) => {
        const { shareId } = (await createBaseShare(linkBaseId, { nodeId })).data;
        createdShareIds.push(shareId);
        await updateBaseShare(linkBaseId, shareId, { allowEdit: true });
        const config = {
          headers: { [BASE_SHARE_ID_HEADER]: shareId, [windowIdHeader]: windowId },
          validateStatus: () => true,
        };
        const createOrder = (value?: unknown) =>
          loggedInUser.post<IRecordsVo>(
            urlBuilder(CREATE_RECORD, { tableId: ordersTableId }),
            {
              records: [{ fields: value === undefined ? {} : { [ordersLinkFieldId]: value } }],
              fieldKeyType: 'id',
              typecast: true,
            },
            config
          );
        const setCustomer = (recordId: string, value: unknown, typecast = false) =>
          loggedInUser.patch(
            urlBuilder(UPDATE_RECORD, { tableId: ordersTableId, recordId }),
            {
              record: { fields: { [ordersLinkFieldId]: value } },
              fieldKeyType: 'id',
              typecast,
            },
            config
          );
        return { config, createOrder, setCustomer };
      };

      const addCustomer = async (name: string) =>
        (
          await createRecords(customersTableId, {
            fieldKeyType: FieldKeyType.Id,
            records: [{ fields: { [customerPrimaryFieldId]: name } }],
          })
        ).records[0].id;

      const customerOf = async (recordId: string) =>
        (await getRecords(ordersTableId, { fieldKeyType: FieldKeyType.Id })).records.find(
          ({ id }) => id === recordId
        )?.fields[ordersLinkFieldId];

      const linked = () => [{ id: customerRecordId, title: customerName }];

      it('does not let a visitor link records of a table the share leaves out', async () => {
        const customerId = await addCustomer('Globex');
        const { createOrder, setCustomer } = await openShare(ordersNodeId);
        const orderId = (await createOrder()).data.records[0].id;

        const answers = [
          await setCustomer(orderId, 'Globex', true),
          await setCustomer(orderId, 'nobody has this name', true),
          await setCustomer(orderId, [{ id: customerId }]),
          await createOrder('Globex'),
        ];

        // the same answer whether or not the guess is right
        expect(answers.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
        expect(JSON.stringify(answers.map(({ data }) => data))).not.toContain(customerId);
        expect(await customerOf(orderId)).toBeUndefined();
      });

      describe('records the shared table already links to', () => {
        const initech = { id: '', title: 'Initech' };
        const umbrella = { id: '', title: 'Umbrella' };
        const outsider = { id: '', title: 'Hooli' };
        let share: Awaited<ReturnType<typeof openShare>>;
        let ordersPrimaryFieldId: string;

        beforeAll(async () => {
          for (const customer of [initech, umbrella, outsider]) {
            customer.id = await addCustomer(customer.title);
          }
          ordersPrimaryFieldId = (await getFields(ordersTableId)).data.find(
            ({ isPrimary }) => isPrimary
          )!.id;
        });

        beforeEach(async () => {
          share = await openShare(ordersNodeId);
        });

        const addOrder = async (...customers: { id: string }[]) => {
          const orderId = (await share.createOrder()).data.records[0].id;
          await updateRecord(ordersTableId, orderId, {
            fieldKeyType: FieldKeyType.Id,
            record: {
              fields: {
                [ordersLinkFieldId]: customers.length ? customers.map(({ id }) => ({ id })) : null,
              },
            },
          });
          return orderId;
        };

        /** What a group header or a kanban stack holds, as the visitor's page reads it. */
        const groupValueOf = async ({ id }: { id: string }, fieldId = ordersLinkFieldId) => {
          const { data } = await loggedInUser.get<{ type: number; value?: unknown }[]>(
            urlBuilder(GET_GROUP_POINTS, { tableId: ordersTableId }),
            {
              ...share.config,
              params: {
                viewId: ordersViewId,
                groupBy: JSON.stringify([{ fieldId, order: 'asc' }]),
              },
            }
          );
          return data
            .map(({ value }) => value)
            .find((value) => {
              const items = [value].flat() as ({ id?: string } | null | undefined)[];
              return items.length === 1 && items[0]?.id === id;
            });
        };

        it('takes the value of a group or stack for a new, a moved and a pasted record', async () => {
          await addOrder(initech);
          const movedId = await addOrder(umbrella);
          const pastedId = await addOrder();
          const groupValue = await groupValueOf(initech);
          expect(groupValue).toBeDefined();

          const added = await share.createOrder(groupValue);
          expect(added.status).toEqual(201);
          expect(await customerOf(added.data.records[0].id)).toEqual([initech]);

          expect((await share.setCustomer(movedId, groupValue)).status).toEqual(200);
          expect(await customerOf(movedId)).toEqual([initech]);

          // the second row goes past the selection and joins the group
          const pasted = await loggedInUser.patch<{ createdRecordIds: string[] }>(
            urlBuilder(PASTE_BY_ID_URL, { tableId: ordersTableId }),
            {
              viewId: ordersViewId,
              selection: { recordIds: [pastedId], fieldIds: [ordersPrimaryFieldId] },
              content: 'first\nsecond',
              newRecordFields: { [ordersLinkFieldId]: groupValue },
            },
            share.config
          );
          expect(pasted.status).toEqual(200);
          expect(await customerOf(pasted.data.createdRecordIds[0])).toEqual([initech]);
        });

        it('takes the value of a group or stack of a field that holds one link', async () => {
          const { id: fieldId } = (
            await createField(ordersTableId, {
              name: 'main customer',
              type: FieldType.Link,
              options: {
                relationship: Relationship.ManyOne,
                foreignTableId: customersTableId,
                isOneWay: true,
              },
            })
          ).data;
          const [linkedId, movedId] = [await addOrder(), await addOrder()];
          await updateRecord(ordersTableId, linkedId, {
            fieldKeyType: FieldKeyType.Id,
            record: { fields: { [fieldId]: { id: initech.id } } },
          });
          const move = async (value: unknown) =>
            (
              await loggedInUser.patch(
                urlBuilder(UPDATE_RECORD, { tableId: ordersTableId, recordId: movedId }),
                { record: { fields: { [fieldId]: value } }, fieldKeyType: 'id' },
                share.config
              )
            ).status;

          expect(await move(outsider)).toEqual(403);
          const groupValue = await groupValueOf(initech, fieldId);
          expect(groupValue).toMatchObject(initech);
          expect(await move(groupValue)).toEqual(200);
          await deleteField(ordersTableId, fieldId);
        });

        it('takes a cell copied within the table and one that drops a link', async () => {
          const orderId = await addOrder(initech, umbrella);
          expect((await share.setCustomer(orderId, [umbrella])).status).toEqual(200);
          expect(await customerOf(orderId)).toEqual([umbrella]);

          for (const url of [PASTE_BY_ID_URL, PASTE_BY_ID_STREAM_URL]) {
            const targetId = await addOrder();
            const pasted = await loggedInUser.patch(
              urlBuilder(url, { tableId: ordersTableId }),
              {
                viewId: ordersViewId,
                selection: { recordIds: [targetId], fieldIds: [ordersLinkFieldId] },
                content: [[[umbrella]]],
              },
              share.config
            );
            expect(pasted.status, url).toEqual(200);
            expect(await customerOf(targetId), url).toEqual([umbrella]);
          }
        });

        it('takes a cell copied into a row that is not saved yet, by its id only', async () => {
          await addOrder(initech);
          const fields = (await getFields(ordersTableId)).data;
          const linkField = fields.find(({ id }) => id === ordersLinkFieldId);
          const textField = fields.find(({ id }) => id === ordersPrimaryFieldId);
          const preview = (cell: unknown, copiedFrom?: IFieldVo) =>
            loggedInUser.patch<ITemporaryPasteVo>(
              urlBuilder(TEMPORARY_PASTE_URL, { tableId: ordersTableId }),
              {
                viewId: ordersViewId,
                projection: [ordersLinkFieldId],
                ranges: [
                  [0, 0],
                  [0, 0],
                ],
                content: [[cell]],
                header: copiedFrom && [copiedFrom],
              },
              share.config
            );

          for (const copiedFrom of [linkField, undefined]) {
            const copied = await preview([initech], copiedFrom);
            expect(copied.status).toEqual(200);
            expect(copied.data[0].fields[ordersLinkFieldId]).toEqual([initech]);
          }
          const refused = [
            await preview([outsider], linkField),
            await preview(initech.title, linkField),
            await preview(initech.title),
            // a cell of another kind of field is looked up by its title, whatever id it carries
            await preview([{ id: initech.id, title: outsider.title }], textField),
          ];
          expect(refused.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
        });

        it('refuses the titles of those records and any other record', async () => {
          await addOrder(initech);
          const orderId = await addOrder();
          const answers = [
            await share.setCustomer(orderId, [outsider]),
            await share.setCustomer(orderId, [initech, outsider]),
            await share.setCustomer(orderId, initech.title, true),
          ];
          expect(answers.map(({ status }) => status)).toEqual([403, 403, 403]);

          for (const url of [PASTE_BY_ID_URL, PASTE_BY_ID_STREAM_URL]) {
            for (const content of [initech.title, outsider.title, [[[outsider]]]]) {
              await loggedInUser.patch(
                urlBuilder(url, { tableId: ordersTableId }),
                {
                  viewId: ordersViewId,
                  selection: { recordIds: [orderId], fieldIds: [ordersLinkFieldId] },
                  content,
                },
                share.config
              );
            }
          }
          expect(await customerOf(orderId)).toBeUndefined();
        });
      });

      it('goes by the share as well as by what the visitor may read in another project', async () => {
        const otherBase = (
          await createBase({
            name: 'base-share-other-project',
            spaceId: globalThis.testConfig.spaceId,
          })
        ).data;
        try {
          const suppliers = await createTable(otherBase.id, { name: 'Suppliers' });
          const [shown, other] = suppliers.records.map(({ id }) => ({ id }));
          const link = (
            await createField(ordersTableId, {
              name: 'supplier',
              type: FieldType.Link,
              options: {
                baseId: otherBase.id,
                relationship: Relationship.ManyMany,
                foreignTableId: suppliers.id,
                isOneWay: true,
              },
            })
          ).data;
          // a share of the whole project, opened by the owner of both projects
          const { config, createOrder } = await openShare();
          const orderId = (await createOrder()).data.records[0].id;
          const setSupplier = (value: unknown, options = {}, visitor: AxiosInstance = axios) =>
            visitor.patch(
              urlBuilder(UPDATE_RECORD, { tableId: ordersTableId, recordId: orderId }),
              { record: { fields: { [link.id]: value } }, fieldKeyType: 'id' },
              options
            );

          expect((await setSupplier([shown], config)).status).toEqual(403);
          expect((await setSupplier([shown])).status).toEqual(200);
          expect((await setSupplier([shown], config)).status).toEqual(200);
          expect((await setSupplier([other], config)).status).toEqual(403);
          // who may not read the other project leaves the cell as it is, share or not
          for (const value of [[shown], null]) {
            expect((await setSupplier(value, config, loggedInUser)).status).toEqual(403);
          }
          await deleteField(ordersTableId, link.id);
        } finally {
          await permanentDeleteBase(otherBase.id);
        }
      });

      it('still lets a visitor empty, copy and restore a cell that links there', async () => {
        const { config, createOrder, setCustomer } = await openShare(ordersNodeId);
        const orderId = (await createOrder()).data.records[0].id;
        await updateRecord(ordersTableId, orderId, {
          fieldKeyType: FieldKeyType.Id,
          record: { fields: { [ordersLinkFieldId]: [{ id: customerRecordId }] } },
        });

        const copy = await loggedInUser.post<{ id: string }>(
          urlBuilder(DUPLICATE_URL, { tableId: ordersTableId, recordId: orderId }),
          { viewId: ordersViewId, anchorId: orderId, position: 'after' },
          config
        );
        expect(copy.status).toEqual(201);
        expect(await customerOf(copy.data.id)).toEqual(linked());

        expect((await setCustomer(orderId, null)).status).toEqual(200);
        expect(await customerOf(orderId)).toBeUndefined();

        const undone = await loggedInUser.post(
          urlBuilder(OPERATION_UNDO, { tableId: ordersTableId }),
          undefined,
          config
        );
        expect(undone.data).toMatchObject({ status: 'fulfilled' });
        expect(await customerOf(orderId)).toEqual(linked());
      });

      it('links as usual when the share covers both tables', async () => {
        const { createOrder, setCustomer } = await openShare();
        const byTitle = await createOrder(customerName);
        expect(byTitle.status).toEqual(201);
        expect(await customerOf(byTitle.data.records[0].id)).toEqual(linked());

        const orderId = (await createOrder()).data.records[0].id;
        expect((await setCustomer(orderId, [{ id: customerRecordId }])).status).toEqual(200);
        expect(await customerOf(orderId)).toEqual(linked());
      });

      it('names the records behind a filter only when the share covers their table', async () => {
        await updateViewFilter(ordersTableId, ordersViewId, {
          filter: {
            conjunction: 'and',
            filterSet: [
              { fieldId: ordersLinkFieldId, operator: 'isNoneOf', value: [customerRecordId] },
            ],
          },
        });
        const url = urlBuilder(GET_VIEW_FILTER_LINK_RECORDS, {
          tableId: ordersTableId,
          viewId: ordersViewId,
        });
        const titles = [
          { tableId: customersTableId, records: [{ id: customerRecordId, title: customerName }] },
        ];

        const node = await openShare(ordersNodeId);
        const whole = await openShare();

        expect((await anonymousUser.get(url, node.config)).data).toEqual([]);
        expect((await anonymousUser.get(url, whole.config)).data).toEqual(titles);
        expect((await getViewFilterLinkRecords(ordersTableId, ordersViewId)).data).toEqual(titles);
      });
    });
  });
});
