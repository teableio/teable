import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AiAutoFillDialog } from './AiAutoFillDialog';

vi.mock('@/features/app/hooks/useEnv', () => ({ useEnv: () => ({}) }));

const texts = {
  emptyOnly: 'Empty only',
  emptyOnlyDesc: 'Leaves the rest',
  all: 'All',
  allDesc: 'Overwrites',
  saveOnly: 'Save only',
  saveOnlyDesc: 'Generates nothing',
  recommended: 'Recommended',
  limitWarning: 'Too many rows',
};

describe('AiAutoFillDialog', () => {
  it.each(['{{count}}', '{{ count }}'])('shows how many rows %s stands for', (placeholder) => {
    render(
      <AiAutoFillDialog
        open
        rowCount={12}
        emptyCount={5}
        cancelText="Cancel"
        labels={{ ...texts, description: `Generates ${placeholder} of ${placeholder} rows` }}
        confirmLabels={{ emptyOnly: 'Fill', all: 'Generate', saveOnly: 'Save' }}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />
    );

    expect(screen.getByText('Generates 5 of 5 rows')).toBeTruthy();
  });
});
