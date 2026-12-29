import { describe, expect, it } from 'vitest';
import { omitSharedUserEmails } from './omit-shared-user-emails';

describe('shared member projection', () => {
  it('keeps named columns and removes stored member emails without changing the source', () => {
    const member = { id: 'usrFormer', title: 'Former member', email: 'former@example.com' };
    const input = {
      id: 'recOne',
      fields: {
        id: member.id,
        email: 'visible column',
        fields: member,
        lookup: [[member], null],
      },
    };
    const projected = omitSharedUserEmails(input);
    const visible = { id: member.id, title: member.title };
    expect(projected.fields).toEqual({
      id: member.id,
      email: 'visible column',
      fields: visible,
      lookup: [[visible], null],
    });
    expect(input.fields.lookup[0]).toEqual([{ ...visible, email: 'former@example.com' }]);
  });

  it('removes email from record collaborator directory items keyed by userId', () => {
    const collaborators = [
      { userId: 'usrActive', userName: 'Active', email: 'active@example.com', avatar: null },
      { userId: 'usrDeparted', userName: 'Departed', email: 'departed@example.com' },
    ];
    const projected = omitSharedUserEmails({ collaborators, recordId: 'rec1' });
    expect(projected).toEqual({
      collaborators: [
        { userId: 'usrActive', userName: 'Active', avatar: null },
        { userId: 'usrDeparted', userName: 'Departed' },
      ],
      recordId: 'rec1',
    });
    expect(projected.collaborators[0]).not.toHaveProperty('email');
  });
});
