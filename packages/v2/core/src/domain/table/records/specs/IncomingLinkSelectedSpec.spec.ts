import { describe, expect, it } from 'vitest';

import { IncomingLinkSelectedSpec } from './IncomingLinkSelectedSpec';

describe('IncomingLinkSelectedSpec.forLink', () => {
  const current = 'bse.tbl_current';

  it('checks the current row when it holds the host record id (two-way one-to-many)', () => {
    const spec = IncomingLinkSelectedSpec.forLink({
      currentTableName: current,
      selfKeyName: '__fk_host',
      fkHostTableName: current,
      foreignKeyName: '__id',
    });
    expect(spec.mode()).toBe('currentColumnNotNull');
    expect(spec.selfKeyName()).toBe('__fk_host');
  });

  it.each([
    ['a self-link many-to-one, keyed on the host row', current, '__id', '__fk_link'],
    ['a self-link many-to-many, keyed in a junction table', 'bse.junction_x', '__fk_a', '__fk_b'],
    ['a many-to-one from another table', 'bse.tbl_host', '__id', '__fk_link'],
  ])('looks the id up in the fk host table for %s', (_case, fkHost, selfKey, foreignKey) => {
    const spec = IncomingLinkSelectedSpec.forLink({
      currentTableName: current,
      selfKeyName: selfKey,
      fkHostTableName: fkHost,
      foreignKeyName: foreignKey,
    });
    expect(spec.mode()).toBe('hostReferenceExists');
    expect(spec.fkHostTableName()).toBe(fkHost);
    expect(spec.foreignKeyName()).toBe(foreignKey);
  });
});
