import { DndKitContext, Draggable, Droppable } from '@teable/ui-lib/base/dnd-kit';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ids = ['view1', 'view2'];

const renderList = () => {
  const onDragStart = vi.fn();
  render(
    <DndKitContext onDragStart={onDragStart}>
      <Droppable items={ids}>
        {ids.map((id) => (
          <Draggable key={id} id={id}>
            {({ setNodeRef, attributes, listeners }) => (
              <div ref={setNodeRef} {...attributes} {...listeners}>
                <span data-testid={`tab-${id}`}>{id}</span>
                {createPortal(<input data-testid={`dialog-${id}`} />, document.body)}
              </div>
            )}
          </Draggable>
        ))}
      </Droppable>
    </DndKitContext>
  );
  return onDragStart;
};

const dragWithMouse = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.mouseDown(element, { button: 0, clientX: 10, clientY: 10 });
  });
  await act(async () => {
    fireEvent.mouseMove(document, { clientX: 60, clientY: 10 });
  });
};

const longPress = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.touchStart(element, { touches: [{ clientX: 10, clientY: 10 }] });
  });
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
};

describe('dragging an item that opens a dialog', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['mouse', dragWithMouse],
    ['touch', longPress],
  ])('drags the item by itself with the %s, not from its dialog', async (_, drag) => {
    const onDragStart = renderList();
    await drag(screen.getByTestId('dialog-view1'));
    expect(onDragStart).not.toHaveBeenCalled();

    await drag(screen.getByTestId('tab-view1'));
    expect(onDragStart).toHaveBeenCalledOnce();
  });
});
