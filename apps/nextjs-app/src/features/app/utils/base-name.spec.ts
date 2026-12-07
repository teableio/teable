import { BASE_RUNTIME_NEXT } from '@teable/openapi';
import { getBaseDisplayName, getUntitledBaseName } from './base-name';

const t = (key: 'common:untitledBase' | 'common:untitledApp') =>
  key === 'common:untitledApp' ? 'Untitled app' : 'Untitled project';

describe('getBaseDisplayName', () => {
  it('shows the placeholder for a name no person or AI has set', () => {
    expect(getBaseDisplayName(null, t)).toBe('Untitled project');
    expect(getBaseDisplayName(undefined, t)).toBe('Untitled project');
  });

  it('treats a whitespace-only name as unnamed', () => {
    expect(getBaseDisplayName('   ', t)).toBe('Untitled project');
  });

  it('keeps a real name and trims surrounding whitespace', () => {
    expect(getBaseDisplayName('Sales', t)).toBe('Sales');
    expect(getBaseDisplayName('  Sales  ', t)).toBe('Sales');
  });

  it("calls an unnamed teable-next project an app, as teable-next's builder does", () => {
    expect(getBaseDisplayName(null, t, BASE_RUNTIME_NEXT)).toBe('Untitled app');
    expect(getBaseDisplayName('   ', t, BASE_RUNTIME_NEXT)).toBe('Untitled app');
    expect(getBaseDisplayName(' Shop ', t, BASE_RUNTIME_NEXT)).toBe('Shop');
  });
});

describe('getUntitledBaseName', () => {
  it('is the placeholder for where the base runs', () => {
    expect(getUntitledBaseName(t)).toBe('Untitled project');
    expect(getUntitledBaseName(t, BASE_RUNTIME_NEXT)).toBe('Untitled app');
  });
});
