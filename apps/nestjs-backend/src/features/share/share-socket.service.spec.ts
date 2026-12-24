import { HttpErrorCode } from '@teable/core';
import { SEARCH_REQUIRES_ACCELERATION } from '@teable/openapi';
import { describe, expect, it, vi } from 'vitest';
import { CustomHttpException } from '../../custom.exception';
import { SearchAdmissionService } from '../search-admission/search-admission.service';
import {
  ShareSocketService,
  resolveScopedShareSearch,
  scopeSearchToVisibleFields,
} from './share-socket.service';

const createService = (_useV2 = false) => {
  const viewService = {
    getDocIdsByQuery: vi.fn(),
    getSnapshotBulk: vi.fn(),
  };
  const viewOpenApiV2Service = {
    getView: vi.fn(),
    getSnapshotBulk: vi.fn(),
  };
  const service = new ShareSocketService(
    viewOpenApiV2Service as never,
    {} as never,
    {} as never,
    new SearchAdmissionService()
  );
  return { service, viewService, viewOpenApiV2Service };
};

const shareInfo = {
  shareId: 'shrTest',
  tableId: 'tblShared',
  view: { id: 'viwShared' },
} as never;

describe('ShareSocketService View reads', () => {
  it.each([true, false])(
    'loads the shared View natively regardless of feature flag (%s)',
    async (useV2) => {
      const { service, viewService, viewOpenApiV2Service } = createService(useV2);
      viewOpenApiV2Service.getView.mockResolvedValue({ id: 'viwShared' });
      viewOpenApiV2Service.getSnapshotBulk.mockResolvedValue([{ id: 'viwShared' }]);

      await expect(service.getViewDocIdsByQuery(shareInfo)).resolves.toEqual({
        ids: ['viwShared'],
      });
      await expect(service.getViewSnapshotBulk(shareInfo, ['viwShared'])).resolves.toEqual([
        { id: 'viwShared' },
      ]);

      expect(viewOpenApiV2Service.getView).toHaveBeenCalledWith('tblShared', 'viwShared');
      expect(viewOpenApiV2Service.getSnapshotBulk).toHaveBeenCalledWith('tblShared', ['viwShared']);
      expect(viewService.getDocIdsByQuery).not.toHaveBeenCalled();
      expect(viewService.getSnapshotBulk).not.toHaveBeenCalled();
    }
  );

  it('keeps the share settings of the View and drops the password from them', async () => {
    const { service, viewOpenApiV2Service } = createService();
    const stored = { id: 'viwShared', shareMeta: { allowCopy: true, password: 'stored' } };
    viewOpenApiV2Service.getSnapshotBulk.mockResolvedValue([{ id: 'viwShared', data: stored }]);

    await expect(service.getViewSnapshotBulk(shareInfo, ['viwShared'])).resolves.toEqual([
      { id: 'viwShared', data: { id: 'viwShared', shareMeta: { allowCopy: true } } },
    ]);
  });

  it('rejects a missing shared View before either persistence path', async () => {
    const { service, viewService, viewOpenApiV2Service } = createService(true);
    const missingView = { shareId: 'shrTest', tableId: 'tblShared' };

    await expect(service.getViewDocIdsByQuery(missingView)).rejects.toMatchObject({
      code: HttpErrorCode.NOT_FOUND,
    });
    await expect(service.getViewSnapshotBulk(missingView, ['viwShared'])).rejects.toMatchObject({
      code: HttpErrorCode.NOT_FOUND,
    });
    expect(viewService.getDocIdsByQuery).not.toHaveBeenCalled();
    expect(viewService.getSnapshotBulk).not.toHaveBeenCalled();
    expect(viewOpenApiV2Service.getView).not.toHaveBeenCalled();
    expect(viewOpenApiV2Service.getSnapshotBulk).not.toHaveBeenCalled();
  });

  it.each([{ ids: [] }, { ids: ['viwOther'] }, { ids: ['viwShared', 'viwOther'] }])(
    'rejects snapshot IDs outside the single shared View scope: $ids',
    async ({ ids }) => {
      const { service, viewService, viewOpenApiV2Service } = createService(true);

      await expect(service.getViewSnapshotBulk(shareInfo, ids)).rejects.toMatchObject({
        code: HttpErrorCode.RESTRICTED_RESOURCE,
      });
      expect(viewService.getSnapshotBulk).not.toHaveBeenCalled();
      expect(viewOpenApiV2Service.getSnapshotBulk).not.toHaveBeenCalled();
    }
  );
});

describe('ShareSocketService record snapshot projection', () => {
  it('intersects a requested projection with the server-owned shared-field allow-list', async () => {
    const getFields = vi.fn().mockResolvedValue([{ id: 'fldVisible', isPrimary: true }]);
    const getSocketSnapshotBulk = vi.fn().mockResolvedValue([]);
    const service = new ShareSocketService(
      {} as never,
      { getDiffIdsByIdAndFilter: vi.fn().mockResolvedValue([]), getSocketSnapshotBulk } as never,
      { getFields } as never,
      new SearchAdmissionService()
    );

    await service.getRecordSnapshotBulk(
      {
        shareId: 'shrTest',
        tableId: 'tblShared',
        shareMeta: { includeRecords: true },
        view: {
          id: 'viwShared',
          filter: null,
          shareMeta: { includeHiddenField: false },
        },
      } as never,
      ['recVisible'],
      true,
      { fldVisible: true, fldSecret: true }
    );

    expect(getSocketSnapshotBulk).toHaveBeenCalledWith('tblShared', ['recVisible'], {
      fldVisible: true,
    });
  });
});

const createFieldService = (_useV2 = false) => {
  const fieldService = {
    getFieldsByQuery: vi.fn(),
    getSnapshotBulk: vi.fn(),
  };
  const fieldOpenApiV2Service = {
    getFields: vi.fn(),
    getSnapshotBulk: vi.fn(),
  };
  const service = new ShareSocketService(
    {} as never,
    {} as never,
    fieldOpenApiV2Service as never,
    new SearchAdmissionService()
  );
  return { service, fieldService, fieldOpenApiV2Service };
};

const fieldShareInfo = {
  shareId: 'shrTest',
  tableId: 'tblShared',
  view: { id: 'viwShared', shareMeta: { includeHiddenField: false } },
} as never;

describe('ShareSocketService Field reads', () => {
  it.each([true, false])(
    'loads shared field snapshots natively regardless of feature flag (%s)',
    async (useV2) => {
      const { service, fieldService, fieldOpenApiV2Service } = createFieldService(useV2);
      fieldOpenApiV2Service.getFields.mockResolvedValue([{ id: 'fldTitle', isPrimary: true }]);
      fieldOpenApiV2Service.getSnapshotBulk.mockResolvedValue([
        { id: 'fldTitle', v: 1, type: 'json0', data: { id: 'fldTitle' } },
      ]);

      await expect(service.getFieldDocIdsByQuery(fieldShareInfo)).resolves.toEqual({
        ids: ['fldTitle'],
      });
      await expect(service.getFieldSnapshotBulk(fieldShareInfo, ['fldTitle'])).resolves.toEqual([
        { id: 'fldTitle', v: 1, type: 'json0', data: { id: 'fldTitle' } },
      ]);

      expect(fieldOpenApiV2Service.getFields).toHaveBeenCalledWith('tblShared', {
        viewId: 'viwShared',
        filterHidden: true,
      });
      expect(fieldOpenApiV2Service.getSnapshotBulk).toHaveBeenCalledWith('tblShared', ['fldTitle']);
      expect(fieldService.getFieldsByQuery).not.toHaveBeenCalled();
      expect(fieldService.getSnapshotBulk).not.toHaveBeenCalled();
    }
  );

  it('rejects snapshot IDs outside the shared field allow-list before v2 persistence', async () => {
    const { service, fieldService, fieldOpenApiV2Service } = createFieldService(true);
    fieldOpenApiV2Service.getFields.mockResolvedValue([{ id: 'fldTitle', isPrimary: true }]);

    await expect(service.getFieldSnapshotBulk(fieldShareInfo, ['fldSecret'])).rejects.toMatchObject(
      {
        code: HttpErrorCode.RESTRICTED_RESOURCE,
      }
    );
    expect(fieldOpenApiV2Service.getSnapshotBulk).not.toHaveBeenCalled();
    expect(fieldService.getSnapshotBulk).not.toHaveBeenCalled();
  });
});

describe('ShareSocketService link filters on a view share', () => {
  const byLink = (fieldId: string) => [
    { filterLinkCellSelected: fieldId },
    { filterLinkCellSelected: [fieldId, 'recHost'] as [string, string] },
    { filterLinkCellCandidate: fieldId },
    { filterLinkCellCandidate: [fieldId, 'recHost'] as [string, string] },
  ];

  it.each([false, true])(
    'takes only the link fields the share exposes (hidden fields included: %s)',
    async (includeHiddenField) => {
      const { service, fieldOpenApiV2Service } = createFieldService();
      fieldOpenApiV2Service.getFields.mockResolvedValue([{ id: 'fldTitle' }, { id: 'fldLink' }]);
      const shareMeta = { includeRecords: true, includeHiddenField };
      const viewShare = {
        shareId: 'shrTest',
        tableId: 'tblShared',
        shareMeta,
        view: { id: 'viwShared', shareMeta },
      } as never;

      for (const query of byLink('fldLink')) {
        fieldOpenApiV2Service.getFields.mockClear();
        await expect(service.assertQueryFieldsVisible(viewShare, query)).resolves.toEqual(
          includeHiddenField ? undefined : ['fldTitle', 'fldLink']
        );
        expect(fieldOpenApiV2Service.getFields).toHaveBeenCalledTimes(1);
      }
      for (const query of byLink('fldElsewhere')) {
        await expect(service.assertQueryFieldsVisible(viewShare, query)).rejects.toMatchObject({
          code: HttpErrorCode.RESTRICTED_RESOURCE,
        });
      }
    }
  );
});

describe('ShareSocketService visible-field search scoping', () => {
  it('bounds field-less search to visibleFieldIds while keeping explicit search fields intact', () => {
    expect(scopeSearchToVisibleFields(['secret'], ['fldPrimary', 'fldVisible'])).toEqual([
      'secret',
      'fldPrimary,fldVisible',
    ]);
    expect(scopeSearchToVisibleFields(['secret', '', true], ['fldPrimary'])).toEqual([
      'secret',
      'fldPrimary',
      true,
    ]);
    expect(
      scopeSearchToVisibleFields(['secret', 'fldVisible'], ['fldPrimary', 'fldVisible'])
    ).toEqual(['secret', 'fldVisible']);
    expect(scopeSearchToVisibleFields(['secret'], undefined)).toEqual(['secret']);
    expect(scopeSearchToVisibleFields(['secret'], [])).toBeUndefined();

    const visibleFields = [
      { id: 'fldTitle', name: 'Title' },
      { id: 'fldNotes', name: 'Notes' },
    ];
    expect(resolveScopedShareSearch(['needle', 'fldTitle', true], visibleFields)).toEqual([
      'needle',
      'fldTitle',
      true,
    ]);
    expect(resolveScopedShareSearch(['needle', 'Title', true], visibleFields)).toEqual([
      'needle',
      'fldTitle',
      true,
    ]);
    expect(resolveScopedShareSearch(['needle', '', true], visibleFields)).toEqual([
      'needle',
      'fldTitle,fldNotes',
      true,
    ]);
    expect(resolveScopedShareSearch(['needle'], visibleFields)).toEqual([
      'needle',
      'fldTitle,fldNotes',
    ]);
  });

  it('preserves explicit visible column search on replayed target views (ignoreViewQuery)', async () => {
    const getFields = vi.fn().mockResolvedValue([
      { id: 'fldTitle', name: 'Title', isPrimary: true },
      { id: 'fldNotes', name: 'Notes', isPrimary: false },
      { id: 'fldHidden', name: 'Hidden', isPrimary: false },
    ]);
    const getView = vi.fn().mockResolvedValue({ filter: null, sort: { sortObjs: [] }, group: [] });
    const getSocketDocIds = vi.fn().mockResolvedValue({ ids: [] });
    const service = new ShareSocketService(
      { getView } as never,
      { getSocketDocIds } as never,
      { getFields } as never,
      new SearchAdmissionService()
    );
    const replayedShareInfo = {
      shareId: 'fldLink',
      tableId: 'tblForeign',
      linkFieldId: 'fldLink',
      shareMeta: { includeRecords: true },
      linkOptions: { filterByViewId: 'viwCandidates' },
      targetAccess: { hiddenFieldIds: ['fldHidden'] },
    } as never;

    await service.getRecordDocIdsByQuery(replayedShareInfo, {
      search: ['needle', 'Title', true],
    });

    expect(getSocketDocIds).toHaveBeenCalledWith(
      'tblForeign',
      expect.objectContaining({
        ignoreViewQuery: true,
        search: ['needle', 'fldTitle', true],
      }),
      { filterSource: 'savedView' }
    );
  });

  it('pins field-less socket doc-id searches on link shares to exposed fields', async () => {
    const getFields = vi.fn().mockResolvedValue([
      { id: 'fldPrimary', isPrimary: true },
      { id: 'fldVisible', isPrimary: false },
      { id: 'fldHidden', isPrimary: false },
    ]);
    const getSocketDocIds = vi.fn().mockResolvedValue({ ids: [] });
    const service = new ShareSocketService(
      {} as never,
      { getSocketDocIds } as never,
      { getFields } as never,
      new SearchAdmissionService()
    );

    await service.getRecordDocIdsByQuery(
      {
        shareId: 'fldLink',
        tableId: 'tblForeign',
        shareMeta: { includeRecords: true },
        linkOptions: {
          foreignTableId: 'tblForeign',
          filterByViewId: 'viwCandidates',
          visibleFieldIds: ['fldVisible'],
        },
      } as never,
      { search: ['secret'] } as never
    );

    expect(getSocketDocIds).toHaveBeenCalledWith(
      'tblForeign',
      expect.objectContaining({
        search: ['secret', 'fldPrimary,fldVisible'],
        projection: ['fldPrimary', 'fldVisible'],
      })
    );
  });

  it('checks authorized searched socket requests before querying rows', async () => {
    const getFields = vi.fn().mockResolvedValue([{ id: 'fldVisible', name: 'Visible' }]);
    const getSocketDocIds = vi.fn().mockResolvedValue({ ids: [] });
    const denied = new CustomHttpException(
      'Search requires acceleration',
      HttpErrorCode.RESTRICTED_RESOURCE,
      {
        feature: 'searchAcceleration',
        reason: SEARCH_REQUIRES_ACCELERATION,
      }
    );
    const assertSearchAllowed = vi.fn().mockRejectedValue(denied);
    const service = new ShareSocketService(
      {} as never,
      { getSocketDocIds } as never,
      { getFields } as never,
      new SearchAdmissionService({ assertSearchAllowed })
    );
    const info = {
      shareId: 'shrTest',
      tableId: 'tblShared',
      view: { id: 'viwShared' },
      shareMeta: { includeRecords: true },
    };
    await expect(
      service.getRecordDocIdsByQuery(info as never, { search: ['needle', 'fldHidden'] })
    ).rejects.toMatchObject({ code: HttpErrorCode.RESTRICTED_RESOURCE });
    await expect(
      service.getRecordDocIdsByQuery({ ...info, shareMeta: { includeRecords: false } } as never, {
        search: ['needle'],
      })
    ).resolves.toEqual({ ids: [] });
    expect(assertSearchAllowed).not.toHaveBeenCalled();
    expect(getSocketDocIds).not.toHaveBeenCalled();

    await expect(
      service.getRecordDocIdsByQuery(info as never, { search: ['needle', 'fldVisible'] })
    ).rejects.toBe(denied);
    expect(assertSearchAllowed).toHaveBeenCalledExactlyOnceWith('tblShared');
    expect(getSocketDocIds).not.toHaveBeenCalled();
    const databaseError = new Error('private database details');
    assertSearchAllowed.mockRejectedValueOnce(databaseError);
    await expect(
      service.getRecordDocIdsByQuery(info as never, { search: ['needle'] })
    ).rejects.toMatchObject({
      response: { message: 'Search is temporarily unavailable', statusCode: 503 },
      cause: databaseError,
    });

    await expect(service.getRecordDocIdsByQuery(info as never, { search: [''] })).resolves.toEqual({
      ids: [],
    });
    expect(assertSearchAllowed).toHaveBeenCalledTimes(2);
    expect(getSocketDocIds).toHaveBeenCalledTimes(1);
  });
});

describe('ShareSocketService link-share record scope', () => {
  const linkFilter = {
    conjunction: 'and' as const,
    filterSet: [{ fieldId: 'fldVisible', operator: 'is', value: 'public' }],
  };
  const linkShareInfo = {
    shareId: 'fldLink',
    tableId: 'tblForeign',
    linkFieldId: 'fldLink',
    shareMeta: { includeRecords: true },
    linkOptions: { filterByViewId: 'viwCandidates', filter: linkFilter },
  };
  // getDiffIdsByIdAndFilter answers the scope check first, then the linked check.
  const createLinkScopeService = (outOfScope: string[], notLinked: string[]) => {
    const getDiffIdsByIdAndFilter = vi
      .fn()
      .mockResolvedValueOnce(outOfScope)
      .mockResolvedValueOnce(notLinked);
    const getSocketSnapshotBulk = vi.fn().mockResolvedValue([]);
    const getSocketDocIds = vi.fn().mockResolvedValue({ ids: [] });
    const getFields = vi.fn().mockResolvedValue([{ id: 'fldPrimary', isPrimary: true }]);
    const service = new ShareSocketService(
      {} as never,
      { getDiffIdsByIdAndFilter, getSocketSnapshotBulk, getSocketDocIds } as never,
      { getFields } as never,
      new SearchAdmissionService()
    );
    return { service, getDiffIdsByIdAndFilter, getSocketSnapshotBulk, getSocketDocIds };
  };

  it('refuses a snapshot of a record outside the link scope that the field does not link to', async () => {
    const fixture = createLinkScopeService(['recSecret'], ['recSecret']);

    await expect(
      fixture.service.getRecordSnapshotBulk(
        linkShareInfo as never,
        ['recPublic', 'recSecret'],
        true
      )
    ).rejects.toMatchObject({ status: 403 });

    expect(fixture.getDiffIdsByIdAndFilter).toHaveBeenNthCalledWith(
      1,
      'tblForeign',
      ['recPublic', 'recSecret'],
      linkFilter,
      { viewId: 'viwCandidates' }
    );
    expect(fixture.getDiffIdsByIdAndFilter).toHaveBeenNthCalledWith(
      2,
      'tblForeign',
      ['recSecret'],
      undefined,
      { filterLinkCellSelected: 'fldLink' }
    );
    expect(fixture.getSocketSnapshotBulk).not.toHaveBeenCalled();
  });

  it('still reads a record the field links to after it leaves the link scope', async () => {
    const fixture = createLinkScopeService(['recLinked'], []);

    await fixture.service.getRecordSnapshotBulk(linkShareInfo as never, ['recLinked'], true);

    expect(fixture.getSocketSnapshotBulk).toHaveBeenCalledWith('tblForeign', ['recLinked'], {
      fldPrimary: true,
    });
  });

  it('checks links through the link a shared lookup field looks up', async () => {
    const fixture = createLinkScopeService(['recLinked'], []);

    await fixture.service.getLinkShareHiddenRecordIds(
      { ...linkShareInfo, shareId: 'fldLookup', linkFieldId: 'fldInnerLink' } as never,
      ['recLinked']
    );

    expect(fixture.getDiffIdsByIdAndFilter).toHaveBeenLastCalledWith(
      'tblForeign',
      ['recLinked'],
      undefined,
      { filterLinkCellSelected: 'fldInnerLink' }
    );
  });

  it('narrows selected ids to the records the share exposes', async () => {
    const fixture = createLinkScopeService(['recLinked', 'recSecret'], ['recSecret']);

    await expect(
      fixture.service.scopeLinkShareSelection(linkShareInfo as never, {
        selectedRecordIds: ['recPublic', 'recLinked', 'recSecret'],
      })
    ).resolves.toEqual({ selectedRecordIds: ['recPublic', 'recLinked'] });
  });

  it('returns no doc ids when none of the selected records is exposed', async () => {
    const fixture = createLinkScopeService(['recSecret'], ['recSecret']);

    await expect(
      fixture.service.getRecordDocIdsByQuery(linkShareInfo as never, {
        selectedRecordIds: ['recSecret'],
      })
    ).resolves.toEqual({ ids: [] });
    expect(fixture.getSocketDocIds).not.toHaveBeenCalled();
  });

  it('accepts records linked from its own link field only', async () => {
    const fixture = createLinkScopeService([], []);
    const own = { filterLinkCellSelected: ['fldLink', 'recHost'] as [string, string] };

    await expect(
      fixture.service.scopeLinkShareSelection(linkShareInfo as never, own)
    ).resolves.toBe(own);
    await expect(
      fixture.service.scopeLinkShareSelection(linkShareInfo as never, {
        filterLinkCellSelected: 'fldOtherLink',
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(fixture.getDiffIdsByIdAndFilter).not.toHaveBeenCalled();
  });

  it("refuses another link field's candidates", async () => {
    const fixture = createLinkScopeService([], []);

    for (const filterLinkCellCandidate of ['fldOtherLink', ['fldOtherLink', 'recHost']]) {
      await expect(
        fixture.service.scopeLinkShareSelection(linkShareInfo as never, {
          filterLinkCellCandidate: filterLinkCellCandidate as string,
        })
      ).rejects.toMatchObject({ status: 403 });
    }
  });

  it("narrows the link field's filter with the caller's on doc ids", async () => {
    const fixture = createLinkScopeService([], []);
    const callerFilter = { conjunction: 'and' as const, filterSet: [] };

    await fixture.service.getRecordDocIdsByQuery(linkShareInfo as never, { filter: callerFilter });

    expect(fixture.getSocketDocIds).toHaveBeenCalledWith(
      'tblForeign',
      expect.objectContaining({
        viewId: 'viwCandidates',
        filter: {
          conjunction: 'and',
          filterSet: [{ conjunction: 'and', filterSet: [linkFilter, callerFilter] }],
        },
      })
    );
  });

  it('leaves candidate queries and view shares alone', async () => {
    const fixture = createLinkScopeService([], []);
    const candidate = { filterLinkCellCandidate: 'fldLink', selectedRecordIds: ['recPicked'] };
    const viewShareQuery = { selectedRecordIds: ['recAny'] };

    await expect(
      fixture.service.scopeLinkShareSelection(linkShareInfo as never, candidate)
    ).resolves.toBe(candidate);
    await expect(fixture.service.scopeLinkShareSelection(shareInfo, viewShareQuery)).resolves.toBe(
      viewShareQuery
    );
    expect(fixture.getDiffIdsByIdAndFilter).not.toHaveBeenCalled();
  });

  it('still rejects records excluded by targetAccess.rowFilter even if linked', async () => {
    const getDiffIdsByIdAndFilter = vi.fn().mockResolvedValueOnce(['recMatrixHidden']);
    const getSocketSnapshotBulk = vi.fn().mockResolvedValue([]);
    const service = new ShareSocketService(
      {} as never,
      { getDiffIdsByIdAndFilter, getSocketSnapshotBulk } as never,
      { getFields: vi.fn().mockResolvedValue([{ id: 'fldPrimary', isPrimary: true }]) } as never,
      new SearchAdmissionService()
    );
    const rowFilter = {
      conjunction: 'and' as const,
      filterSet: [{ fieldId: 'fldPrimary', operator: 'is', value: 'allowed' }],
    };

    await expect(
      service.getRecordSnapshotBulk(
        { ...linkShareInfo, targetAccess: { rowFilter } } as never,
        ['recMatrixHidden'],
        true
      )
    ).rejects.toMatchObject({ status: 403 });
    expect(getDiffIdsByIdAndFilter).toHaveBeenCalledExactlyOnceWith(
      'tblForeign',
      ['recMatrixHidden'],
      rowFilter
    );
    expect(getSocketSnapshotBulk).not.toHaveBeenCalled();
  });
});
