import { createEvent, fireEvent, render } from '@testing-library/react';
import type { RefObject } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppContext } from '../../context/app/AppContext';
import { InteractionMode, useInteractionModeStore } from '../../store';
import { GRID_DEFAULT } from './configs';
import { Grid, type IGridRef } from './Grid';
import type { IGridColumn } from './interface';
import { CellType } from './renderers';

const columns: IGridColumn[] = [
  { id: 'first', name: 'First', width: 600 },
  { id: 'second', name: 'Second', width: 600 },
];

const SIZE = { width: 800, height: 400 };

// happy-dom has no layout, so it never reports a size of its own
class FixedResizeObserver implements ResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe() {
    this.callback([{ contentRect: SIZE } as ResizeObserverEntry], this);
  }
  unobserve() {}
  disconnect() {}
}

const nextFrames = async () => {
  await act(async () => {
    for (let i = 0; i < 2; i++) {
      const { promise, resolve } = Promise.withResolvers<void>();
      requestAnimationFrame(() => resolve());
      await promise;
    }
  });
};

// The scroller runs its fling on a timer here: happy-dom's animation frames are not native
const glide = async () => {
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 60);
    await promise;
  });
};

const renderGrid = async () => {
  const gridRef: RefObject<IGridRef | null> = { current: null };
  const onRowExpand = vi.fn();
  const grid = () => (
    <AppContext.Provider value={{ locale: {} as never, lang: 'en' }}>
      <Grid
        ref={gridRef}
        style={SIZE}
        columns={columns}
        rowCount={200}
        smoothScrollX
        smoothScrollY
        isTouchDevice
        onRowExpand={onRowExpand}
        getCellContent={() => ({ type: CellType.Loading })}
      />
    </AppContext.Provider>
  );
  // The touch listeners attach once the container is mounted, on the next render
  const { rerender } = render(grid());
  rerender(grid());
  await nextFrames();
  return {
    gridRef,
    onRowExpand,
    container: document.querySelector<HTMLElement>('[data-t-grid-container]')!,
  };
};

const scrollbars = () => {
  const [horizontal, vertical] = document.querySelectorAll<HTMLElement>('.scrollbar');
  return { horizontal, vertical };
};

const scrollTop = () => scrollbars().vertical.scrollTop;

const px = (value: string) => Number.parseFloat(value);

// A browser reports every move of the scrollbars, happy-dom only those it is told about
const publishScroll = () => {
  fireEvent.scroll(scrollbars().horizontal);
  fireEvent.scroll(scrollbars().vertical);
};

// As far as a browser lets the thumbs go: the size of the content less that of the scrollbar
const dragThumbsToEnd = () => {
  const { horizontal, vertical } = scrollbars();
  const contentWidth = px((horizontal.firstElementChild as HTMLElement).style.width);
  const rows = Array.from(vertical.firstElementChild!.children) as HTMLElement[];
  const contentHeight = rows.reduce((sum, { style }) => sum + px(style.height), 0);
  horizontal.scrollLeft = contentWidth - px(horizontal.style.width);
  vertical.scrollTop = contentHeight - px(vertical.style.height);
  publishScroll();
  return { left: horizontal.scrollLeft, top: vertical.scrollTop };
};

const tap = (container: HTMLElement, y: number) => {
  const stage = container.querySelector('canvas')!;
  touch(container, 'touchStart', y);
  publishScroll();
  for (const type of ['pointerDown', 'pointerUp'] as const) {
    const event = createEvent[type](stage, { pointerId: 1, pointerType: 'touch', button: 0 });
    Object.defineProperties(event, { offsetX: { value: 100 }, offsetY: { value: y } });
    fireEvent(stage, event);
  }
};

const touch = (
  target: HTMLElement,
  type: 'touchStart' | 'touchMove' | 'touchEnd',
  pageY: number,
  timeStamp?: number
) => {
  const event = createEvent[type](target, {
    changedTouches: [{ identifier: 0, target, pageX: 100, pageY, clientX: 100, clientY: pageY }],
  } as never);
  // The speed of a fling is taken from the times of the touches
  if (timeStamp != null) Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  fireEvent(target, event);
};

const fling = (container: HTMLElement) => {
  touch(container, 'touchStart', 380, 1000);
  for (let i = 1; i <= 6; i++) touch(container, 'touchMove', 380 - i * 40, 1000 + i * 16);
  touch(container, 'touchEnd', 140, 1100);
};

describe('grid touch panning', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FixedResizeObserver);
    vi.spyOn(document.body, 'clientHeight', 'get').mockReturnValue(window.innerHeight);
    useInteractionModeStore.setState({ interactionMode: InteractionMode.Touch });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useInteractionModeStore.setState({ interactionMode: InteractionMode.System });
  });

  it('starts from where the grid was scrolled to without a finger', async () => {
    const { gridRef, container } = await renderGrid();
    act(() => gridRef.current!.scrollTo(undefined, 2000));
    expect(scrollTop()).toBe(2000);

    touch(container, 'touchStart', 300);
    touch(container, 'touchMove', 280);
    touch(container, 'touchMove', 260);

    expect(scrollTop()).toBeGreaterThan(2000);
    expect(scrollTop()).toBeLessThanOrEqual(2040);
  });

  it('opens the tapped row when the grid is scrolled all the way down', async () => {
    const { container, onRowExpand } = await renderGrid();
    const { top } = dragThumbsToEnd();

    tap(container, 200);

    expect(scrollTop()).toBe(top);
    expect(onRowExpand).toHaveBeenCalledTimes(1);
    expect(onRowExpand).toHaveBeenCalledWith(
      Math.floor((top + 200 - GRID_DEFAULT.columnHeadHeight) / GRID_DEFAULT.rowHeight)
    );
  });

  it('keeps the last column in place while panning up and down', async () => {
    const { container } = await renderGrid();
    const { left, top } = dragThumbsToEnd();

    touch(container, 'touchStart', 200);
    touch(container, 'touchMove', 220);
    touch(container, 'touchMove', 260);

    expect(scrollTop()).toBeLessThan(top);
    expect(scrollbars().horizontal.scrollLeft).toBe(left);
  });

  it('stays at the record it was sent to while a fling was gliding', async () => {
    const { gridRef, container } = await renderGrid();
    fling(container);
    const released = scrollTop();
    await glide();
    expect(scrollTop()).toBeGreaterThan(released);

    act(() => gridRef.current!.scrollToItem([0, 150]));
    const located = scrollTop();
    expect(located).toBeGreaterThan(released + 1000);
    await glide();

    expect(scrollTop()).toBe(located);
  });

  it('stops gliding at a record already in view', async () => {
    const { gridRef, container } = await renderGrid();
    act(() => gridRef.current!.scrollTo(undefined, 2000));
    publishScroll();
    fling(container);
    publishScroll();
    const released = scrollTop();
    const inView = Math.ceil(released / GRID_DEFAULT.rowHeight) + 3;

    act(() => gridRef.current!.scrollToItem([0, inView]));
    await glide();

    expect(scrollTop()).toBe(released);
  });

  it('keeps gliding when a grid that follows it hands its scroll back', async () => {
    const { gridRef, container } = await renderGrid();
    fling(container);
    const released = scrollTop();

    act(() => gridRef.current!.scrollTo(scrollbars().horizontal.scrollLeft, undefined));
    await glide();

    expect(scrollTop()).toBeGreaterThan(released);
  });
});
