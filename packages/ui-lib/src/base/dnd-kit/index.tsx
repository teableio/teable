import type { Active } from '@dnd-kit/core';
import {
  DndContext,
  useSensors,
  useSensor,
  TouchSensor,
  MouseSensor,
  DragOverlay,
  useDndContext,
} from '@dnd-kit/core';
import { useSortable, SortableContext, type SortableContextProps } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import React, { useEffect, useId, useMemo, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';

type IProvidedProps = ReturnType<typeof useSortable> & {
  style: React.CSSProperties;
};

interface IDraggableContainerProps {
  id: string;
  style?: React.CSSProperties;
  disabled?: boolean;
  children: (provided: IProvidedProps) => React.ReactElement;
}

/**
 * A menu or dialog that an item opens is drawn in a portal, yet React still hands a press inside it
 * to the item's listeners: selecting text in the dialog would drag the item behind it.
 */
const isPressOnItem = ({ currentTarget, target }: React.SyntheticEvent) =>
  currentTarget.contains(target as Node);

class ItemMouseSensor extends MouseSensor {
  static readonly activators: typeof MouseSensor.activators = MouseSensor.activators.map(
    ({ eventName, handler }) => ({
      eventName,
      handler: (event, options) => isPressOnItem(event) && handler(event, options),
    })
  );
}

class ItemTouchSensor extends TouchSensor {
  static readonly activators: typeof TouchSensor.activators = TouchSensor.activators.map(
    ({ eventName, handler }) => ({
      eventName,
      handler: (event, options) => isPressOnItem(event) && handler(event, options),
    })
  );
}

const DndKitContext = (props: React.ComponentProps<typeof DndContext>) => {
  // dnd-kit's own ids come from a counter, which the server and the browser count differently.
  const id = useId();
  const sensors = useSensors(
    useSensor(ItemTouchSensor, {
      activationConstraint: {
        delay: 250,
        tolerance: 5,
      },
    }),
    useSensor(ItemMouseSensor, {
      activationConstraint: {
        distance: 8,
      },
    })
  );
  return (
    <DndContext sensors={sensors} id={id} {...props}>
      {props.children}
    </DndContext>
  );
};

const Droppable = (
  props: SortableContextProps & { overlayRender?: (active: Active | null) => JSX.Element }
) => {
  const context = useDndContext();
  const { overlayRender, ...rest } = props;
  const children = props.children;
  const { active } = context;
  // The overlay's portal needs the document: none on the server, where the list still renders.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const customerOverLay = useMemo(() => {
    if (Array.isArray(children)) {
      return children.find((item) => !Array.isArray(item) && !item?.key) ?? null;
    }
    return null;
  }, [children]);

  const dragOverRender = useMemo(() => {
    if (!Array.isArray(children)) {
      return null;
    }
    if (active?.id) {
      // customer dragoverlay
      const listChildren = customerOverLay ? (children[0] as React.ReactElement[]) : children;
      const draggingOverLayElement = overlayRender
        ? overlayRender(active)
        : listChildren.find(({ props: { id } }) => id === active.id);
      const defaultDragOverLay = (
        <div
          style={{
            cursor: 'grabbing',
          }}
          className="rounded-sm p-0 m-0"
        >
          <div className="pointer-events-none">{draggingOverLayElement}</div>
        </div>
      );

      return customerOverLay ? null : defaultDragOverLay;
    }
    return null;
  }, [active, children, customerOverLay, overlayRender]);

  return (
    <SortableContext {...rest}>
      {children}
      {mounted && !customerOverLay
        ? (createPortal(
            <DragOverlay>{dragOverRender}</DragOverlay>,
            document.body
          ) as unknown as React.ReactNode)
        : null}
    </SortableContext>
  );
};

const Draggable = (props: IDraggableContainerProps) => {
  const { id, disabled, children, style: injectStyle } = props;
  const sortProps = useSortable({
    id,
    disabled,
  });
  const { transform, transition } = sortProps;
  const customTransform = transform ? { ...transform, scaleX: 1, scaleY: 1 } : null;
  const style = {
    transition,
    transform: CSS.Transform.toString(customTransform),
    ...injectStyle,
  };

  const provided = {
    ...sortProps,
    style,
  };

  return <>{children(provided)}</>;
};

export { DndKitContext, Droppable, Draggable };

export * from '@dnd-kit/core';

export * from '@dnd-kit/sortable';

export * from '@dnd-kit/utilities';

export type { SyntheticListenerMap } from '@dnd-kit/core/dist/hooks/utilities';
