/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import type { IConvertFieldRo, IFieldVo } from '@teable/core';
import { FieldKeyType, FieldType, NumberFormattingType, Relationship, Role } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  axios as defaultAxios,
  BASE_ERD,
  CONVERT_FIELD,
  createAxios,
  emailBaseInvitation,
  getBaseErd,
  GET_RECORDS_URL,
  PLAN_FIELD_CREATE,
  urlBuilder,
  USER_ME,
  type IBaseErdVo,
  type ITableFullVo,
  type IUserMeVo,
} from '@teable/openapi';
import type { AxiosInstance } from 'axios';
import { ClsService } from 'nestjs-cls';
import { AuthService } from '../src/features/auth/auth.service';
import { JwtAuthInternalType } from '../src/features/auth/strategies/types';
import type { IClsStore } from '../src/types/cls';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { getError } from './utils/get-error';
import {
  createBase,
  createField,
  createTable,
  deleteField,
  getField,
  initApp,
  permanentDeleteBase,
  updateRecord,
} from './utils/init-app';

/**
 * A Creator of one base who cannot read another may keep the cross-base references the base
 * already has, but not repoint one at what it did not read: another column, other rows, another
 * aggregation. Both engines serve the convert route, so both are run.
 */
describe.each([
  { engine: 'v1', forceV2All: 'false' },
  { engine: 'v2', forceV2All: 'true' },
])(
  'Converting a cross-base reference the caller cannot read ($engine) (e2e)',
  ({ engine, forceV2All }) => {
    let app: INestApplication;
    let previousForceV2All: string | undefined;
    let previousSharedApp: string | undefined;
    let hostBaseId: string;
    let foreignBaseId: string;
    let payroll: ITableFullVo;
    let projects: ITableFullVo;
    let salaryField: IFieldVo;
    let ssnField: IFieldVo;
    let linkField: IFieldVo;
    let lookupField: IFieldVo;
    let creator: AxiosInstance;
    let creatorId: string;

    beforeAll(async () => {
      previousForceV2All = process.env.FORCE_V2_ALL;
      previousSharedApp = process.env.E2E_SHARED_APP;
      process.env.FORCE_V2_ALL = forceV2All;
      // The engine is a boot-time routing flag, so each run needs its own app.
      process.env.E2E_SHARED_APP = '0';
      app = (await initApp()).app;

      const spaceId = globalThis.testConfig.spaceId;
      foreignBaseId = (await createBase({ spaceId, name: `read-surface payroll ${engine}` })).id;
      hostBaseId = (await createBase({ spaceId, name: `read-surface projects ${engine}` })).id;
      if (engine === 'v1') {
        await app.get(PrismaService).base.updateMany({
          where: { id: { in: [hostBaseId, foreignBaseId] } },
          data: { v2Enabled: false },
        });
      }

      payroll = await createTable(foreignBaseId, {
        name: 'Payroll',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Salary', type: FieldType.Number },
          { name: 'SSN', type: FieldType.SingleLineText },
        ],
        records: [
          { fields: { Name: 'ann', Salary: 100, SSN: '111-11-1111' } },
          { fields: { Name: 'dan', Salary: 200, SSN: '222-22-2222' } },
        ],
      });
      salaryField = payroll.fields.find((field) => field.name === 'Salary')!;
      ssnField = payroll.fields.find((field) => field.name === 'SSN')!;
      projects = await createTable(hostBaseId, {
        name: 'Projects',
        fields: [{ name: 'Title', type: FieldType.SingleLineText }],
        records: [{ fields: { Title: 'apollo' } }],
      });
      // Set up by the owner, who reads both bases.
      linkField = await createField(projects.id, {
        name: 'Lead',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: payroll.id,
          baseId: foreignBaseId,
        },
      });
      lookupField = await createField(projects.id, {
        name: 'Lead salary',
        type: FieldType.Number,
        isLookup: true,
        lookupOptions: {
          foreignTableId: payroll.id,
          linkFieldId: linkField.id,
          lookupFieldId: salaryField.id,
        },
      });
      await updateRecord(projects.id, projects.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [linkField.id]: { id: payroll.records[0].id } } },
      });

      creator = await createNewUserAxios({
        email: `read-surface-${engine}@example.com`,
        password: '12345678',
      });
      const me = await creator.get<IUserMeVo>(USER_ME);
      creatorId = me.data.id;
      await emailBaseInvitation({
        baseId: hostBaseId,
        emailBaseInvitationRo: { emails: [me.data.email], role: Role.Creator },
      });
    });

    afterAll(async () => {
      for (const baseId of [hostBaseId, foreignBaseId]) {
        if (baseId) await permanentDeleteBase(baseId).catch(() => undefined);
      }
      await app?.close();
      for (const [key, value] of [
        ['FORCE_V2_ALL', previousForceV2All],
        ['E2E_SHARED_APP', previousSharedApp],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    const convert = (fieldId: string, ro: IConvertFieldRo) =>
      creator.put(urlBuilder(CONVERT_FIELD, { tableId: projects.id, fieldId }), ro);

    it('refuses to plan a new conditional lookup over an unreadable table', async () => {
      const error = await getError(() =>
        creator.post(urlBuilder(PLAN_FIELD_CREATE, { tableId: projects.id }), {
          type: FieldType.SingleLineText,
          isLookup: true,
          isConditionalLookup: true,
          lookupOptions: {
            foreignTableId: payroll.id,
            lookupFieldId: salaryField.id,
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: salaryField.id,
                  operator: 'is',
                  value: { type: 'field', fieldId: projects.fields[0].id },
                },
              ],
            },
          },
        })
      );
      expect(error?.status).toBe(403);
    });

    it('refuses to point a lookup at another column of the foreign table', async () => {
      const error = await getError(() =>
        convert(lookupField.id, {
          type: FieldType.SingleLineText,
          isLookup: true,
          lookupOptions: {
            foreignTableId: payroll.id,
            linkFieldId: linkField.id,
            lookupFieldId: ssnField.id,
          },
        })
      );

      expect(error?.status).toBe(403);
      const field = await getField(projects.id, lookupField.id);
      expect(field.lookupOptions).toMatchObject({ lookupFieldId: salaryField.id });
    });

    it('refuses to turn it into a conditional lookup over the whole table', async () => {
      const error = await getError(() =>
        convert(lookupField.id, {
          type: FieldType.SingleLineText,
          isLookup: true,
          isConditionalLookup: true,
          lookupOptions: {
            foreignTableId: payroll.id,
            lookupFieldId: ssnField.id,
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: ssnField.id, operator: 'isNotEmpty', value: null }],
            },
          },
        })
      );

      expect(error?.status).toBe(403);
    });

    it('refuses to show another column in the link', async () => {
      const error = await getError(() =>
        convert(linkField.id, {
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyOne,
            foreignTableId: payroll.id,
            lookupFieldId: ssnField.id,
            baseId: foreignBaseId,
          },
        })
      );

      expect(error?.status).toBe(403);
    });

    it('still lets the caller rename and reformat what a field already reads', async () => {
      const res = await convert(lookupField.id, {
        name: 'Lead pay',
        type: FieldType.Number,
        isLookup: true,
        options: { formatting: { type: NumberFormattingType.Decimal, precision: 0 } },
        lookupOptions: {
          foreignTableId: payroll.id,
          linkFieldId: linkField.id,
          lookupFieldId: salaryField.id,
        },
      });

      expect(res.status).toBe(200);
      expect(res.headers['x-teable-v2']).toBe(String(engine === 'v2'));
      const { data } = await creator.get(urlBuilder(GET_RECORDS_URL, { tableId: projects.id }), {
        params: { fieldKeyType: FieldKeyType.Id },
      });
      expect(JSON.stringify(data)).not.toContain('111-11-1111');
    });

    const payrollFieldIdsOf = (erd: IBaseErdVo) =>
      erd.nodes.find((node) => node.id === payroll.id)?.fields.map((field) => field.id) ?? [];

    it('lists only the fields of the foreign table this base is connected to', async () => {
      const { data: seen } = await creator.get<IBaseErdVo>(
        urlBuilder(BASE_ERD, { baseId: hostBaseId })
      );
      expect(payrollFieldIdsOf(seen)).toContain(salaryField.id);
      expect(payrollFieldIdsOf(seen)).not.toContain(ssnField.id);

      const { data: full } = await getBaseErd(hostBaseId);
      expect(payrollFieldIdsOf(full)).toContain(ssnField.id);
    });

    // A base-scoped internal token is owner of the host base and of nothing else: the
    // chat-script token carries the Creator, the automation token a robot.
    it.each([
      ['a chat-script (user) token', JwtAuthInternalType.User],
      ['an automation token', JwtAuthInternalType.Automation],
    ])('lists no more of the foreign table to %s', async (_label, type) => {
      const token = await app
        .get(ClsService<IClsStore>)
        .runWith({ user: { id: creatorId } } as unknown as IClsStore, () =>
          app.get(AuthService).getTempInternalToken(hostBaseId, type)
        );
      const client = createAxios();
      client.defaults.baseURL = defaultAxios.defaults.baseURL;
      client.defaults.headers.common.Authorization = `Bearer ${token.accessToken}`;

      const { data } = await client.get<IBaseErdVo>(urlBuilder(BASE_ERD, { baseId: hostBaseId }));

      expect(payrollFieldIdsOf(data)).toContain(salaryField.id);
      expect(payrollFieldIdsOf(data)).not.toContain(ssnField.id);
    });

    it('leaves out a link the foreign base set up into this one', async () => {
      const sponsor = await createField(payroll.id, {
        name: 'Sponsor',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: projects.id,
          baseId: hostBaseId,
          isOneWay: true,
        },
      });

      const { data: seen } = await creator.get<IBaseErdVo>(
        urlBuilder(BASE_ERD, { baseId: hostBaseId })
      );
      expect(payrollFieldIdsOf(seen)).not.toContain(sponsor.id);
      expect(JSON.stringify(seen.edges)).not.toContain(sponsor.id);

      const { data: full } = await getBaseErd(hostBaseId);
      expect(payrollFieldIdsOf(full)).toContain(sponsor.id);

      await deleteField(payroll.id, sponsor.id);
    });
  }
);
