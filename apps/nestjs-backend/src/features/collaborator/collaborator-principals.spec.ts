import { PrincipalType } from '@teable/openapi';
import knex from 'knex';
import {
  collaboratorHeldBy,
  isCollaboratorHeldBy,
  whereCollaboratorHeldBy,
} from './collaborator-principals';

describe('collaborator principals', () => {
  const user = { principalId: 'usrA', principalType: PrincipalType.User };
  const department = { principalId: 'custom-id', principalType: PrincipalType.Department };

  it('filters users and departments apart', () => {
    expect(collaboratorHeldBy('usrA', ['custom-id'])).toEqual({
      OR: [
        { principalType: 'user', principalId: { in: ['usrA'] } },
        { principalType: 'department', principalId: { in: ['custom-id'] } },
      ],
    });
    for (const none of [undefined, null, []]) {
      expect(collaboratorHeldBy('usrA', none)).toEqual({
        OR: [{ principalType: 'user', principalId: { in: ['usrA'] } }],
      });
    }
  });

  it('matches a row that is read by type and id', () => {
    expect(isCollaboratorHeldBy(user, 'usrA')).toBe(true);
    expect(isCollaboratorHeldBy(department, 'usrB', ['custom-id'])).toBe(true);
    expect(isCollaboratorHeldBy(user, 'usrB', ['usrA'])).toBe(false);
    expect(isCollaboratorHeldBy(department, 'custom-id')).toBe(false);
  });

  it('groups the knex conditions so that they combine with the rest of the query', () => {
    const query = (departmentIds?: string[]) =>
      knex({ client: 'pg' })('collaborator as c')
        .where('c.resource_id', 'spcA')
        .where(whereCollaboratorHeldBy('c', 'usrA', departmentIds))
        .toQuery();
    expect(query(['custom-id'])).toBe(
      `select * from "collaborator" as "c" where "c"."resource_id" = 'spcA' and (("c"."principal_type" = 'user' and "c"."principal_id" = 'usrA') or ("c"."principal_type" = 'department' and "c"."principal_id" in ('custom-id')))`
    );
    expect(query()).toBe(
      `select * from "collaborator" as "c" where "c"."resource_id" = 'spcA' and (("c"."principal_type" = 'user' and "c"."principal_id" = 'usrA'))`
    );
  });
});
