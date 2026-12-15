import { createEvent, fireEvent, render } from '@testing-library/react';
import type { RefObject } from 'react';
import { act } from 'react';
import { vi } from 'vitest';
import { AppContext } from '../../context/app/AppContext';
import { Grid, type IGridRef } from './Grid';
import type { IGridColumn } from './interface';
import type { ICell } from './renderers';
import { CellType } from './renderers';

const columns: IGridColumn[] = [
  { id: 'first', name: 'First', width: 600 },
  { id: 'second', name: 'Second', width: 600 },
];

const nextFrames = async () => {
  await act(async () => {
    for (let i = 0; i < 2; i++) {
      const { promise, resolve } = Promise.withResolvers<void>();
      requestAnimationFrame(() => resolve());
      await promise;
    }
  });
};

const renderGrid = async () => {
  const gridRef: RefObject<IGridRef | null> = { current: null };
  const onScrollChanged = vi.fn<(scrollLeft: number, scrollTop: number) => void>();
  const grid = () => (
    <AppContext.Provider value={{ locale: {} as never, lang: 'en' }}>
      <Grid
        ref={gridRef}
        style={{ width: 800, height: 400 }}
        columns={columns}
        rowCount={200}
        smoothScrollX
        smoothScrollY
        onScrollChanged={onScrollChanged}
        getCellContent={([columnIndex, rowIndex]) =>
          ({
            type: CellType.Text,
            data: `${columnIndex}:${rowIndex}`,
            displayData: `${columnIndex}:${rowIndex}`,
            customEditor: () => <textarea data-testid="editor" />,
          }) as ICell
        }
      />
    </AppContext.Provider>
  );
  // The wheel listener attaches once the container is mounted, on the next render
  const { rerender } = render(grid());
  rerender(grid());
  await nextFrames();
  const stage = document.querySelector('[data-t-grid-stage]') as HTMLElement;
  return { gridRef, stage, canvas: stage.querySelector('canvas') as HTMLElement };
};

const scrollbars = () => {
  const [horizontal, vertical] = document.querySelectorAll<HTMLElement>('.scrollbar');
  return { left: horizontal.scrollLeft, top: vertical.scrollTop };
};

const wheel = (target: HTMLElement) => {
  const event = createEvent.wheel(target, { deltaX: 30, deltaY: 120 });
  fireEvent(target, event);
  return { ...scrollbars(), prevented: event.defaultPrevented };
};

describe('grid wheel', () => {
  it('scrolls a grid that got no mouse move, as in a window without focus', async () => {
    const { canvas } = await renderGrid();
    const { left, top, prevented } = wheel(canvas);
    expect(left).toBeGreaterThan(0);
    expect(top).toBeGreaterThan(0);
    // left to the browser, a horizontal swipe goes back or forward in history
    expect(prevented).toBe(true);
  });

  it('leaves the wheel to an editor the pointer is over', async () => {
    const { gridRef, stage } = await renderGrid();
    await act(async () => gridRef.current!.setActiveCell([0, 0]));
    await nextFrames();
    const editor = document.querySelector<HTMLElement>('[data-testid="editor"]')!;
    expect(stage.contains(editor)).toBe(false);
    expect(wheel(editor)).toEqual({ left: 0, top: 0, prevented: false });
  });
});
