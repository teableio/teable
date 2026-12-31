import enSdk from '@teable/common-i18n/src/locales/en/sdk.json';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test-utils';
import { UndoRedoButtons } from './UndoRedoButtons';

vi.mock('@teable/sdk/hooks', () => ({
  useTablePermission: () => ({ 'record|update': true }),
  useUndoRedo: () => ({ undo: vi.fn(), redo: vi.fn() }),
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (key === 'sdk:undoRedo.undo') return enSdk.undoRedo.undo;
      if (key === 'sdk:undoRedo.redo') return enSdk.undoRedo.redo;
      return key;
    },
  }),
}));

describe('UndoRedoButtons', () => {
  it('exposes accessible names for Undo and Redo buttons', () => {
    render(<UndoRedoButtons />);

    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Redo' })).toBeInTheDocument();
  });
});
