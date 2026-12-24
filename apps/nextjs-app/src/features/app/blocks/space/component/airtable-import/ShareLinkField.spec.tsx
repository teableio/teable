import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ShareLinkField } from './ShareLinkField';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key.split('.').pop() }),
}));

const baseId = 'appAAAAAAAAAAAAAA';

const Field = () => {
  const [value, setValue] = useState('');
  return <ShareLinkField value={value} onChange={setValue} selectedBaseId={baseId} />;
};

describe('ShareLinkField', () => {
  it('shows how to get the link, and flags a wrong one until it is replaced', () => {
    render(<Field />);
    const input = screen.getByRole('textbox');
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.queryByText('notSharedBase')).toBeNull();

    fireEvent.change(input, {
      target: { value: `https://airtable.com/${baseId}/tblCCCCCCCCCCCCCC/viwDDDDDDDDDDDDDD` },
    });
    expect(screen.getByText('notSharedBase')).toBeTruthy();
    expect(input.getAttribute('aria-invalid')).toBe('true');

    fireEvent.change(input, {
      target: { value: 'https://airtable.com/appZZZZZZZZZZZZZZ/shrBBBBBBBBBBBBBB' },
    });
    expect(screen.getByText('mismatch')).toBeTruthy();

    fireEvent.change(input, {
      target: { value: `https://airtable.com/${baseId}/shrBBBBBBBBBBBBBB` },
    });
    expect(screen.queryByText('notSharedBase')).toBeNull();
    expect(screen.queryByText('mismatch')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBe('false');
  });
});
