import {
  Tooltip,
  TooltipTrigger,
  TooltipPortal,
  TooltipContent,
  TooltipProvider,
  cn,
} from '@teable/ui-lib';
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { useContentDir } from '../../../hooks/use-content-dir';

interface IOverflowTooltipProps {
  text?: string;
  // Rendered in place of text inline; the tooltip itself always shows text
  content?: React.ReactNode;
  ellipsis?: boolean;
  className?: string;
  tooltipClassName?: string;
  style?: React.CSSProperties;
  onClick?: () => void;
}

// Keeps the text on one line, cut with an ellipsis, over the wrapping classes
const singleLineStyle = { display: 'block', whiteSpace: 'nowrap', textOverflow: 'ellipsis' };

// Whether the text takes more than one line when it may wrap. An element already cut to one line
// is let wrap for the measurement, so both forms give the same answer at the same width.
const isTextOverflowing = (element: HTMLElement) => {
  const { display, whiteSpace } = element.style;
  element.style.display = '';
  element.style.whiteSpace = '';
  const lineHeight = Number.parseInt(window.getComputedStyle(element).lineHeight);
  const isOverflow = element.scrollHeight > lineHeight;
  element.style.display = display;
  element.style.whiteSpace = whiteSpace;
  return isOverflow;
};

export const OverflowTooltip = (props: IOverflowTooltipProps) => {
  const { text = '', content, ellipsis = false, className, tooltipClassName, onClick } = props;
  const contentDir = useContentDir();
  const [isOverflow, setOverflow] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  const checkOverflow = useCallback(() => {
    if (contentRef.current && ellipsis) {
      setOverflow(isTextOverflowing(contentRef.current));
    }
  }, [ellipsis]);

  useEffect(() => {
    const observer = new ResizeObserver(checkOverflow);

    if (contentRef.current) {
      observer.observe(contentRef.current);
    }

    return () => observer.disconnect();
    // The tooltip form renders another element, which has to be watched in turn
  }, [checkOverflow, isOverflow]);

  useEffect(() => {
    checkOverflow();
  }, [text, checkOverflow]);

  const contentClassName = cn(
    'overflow-hidden whitespace-pre-wrap break-words line-clamp-6 [overflow-wrap:anywhere]',
    className
  );

  const Content = (
    <div
      ref={contentRef}
      dir={contentDir}
      className={contentClassName}
      onClick={(e) => {
        if (onClick) {
          e.stopPropagation();
          onClick();
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          onClick?.();
        }
      }}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      title={text}
    >
      {content ?? text}
    </div>
  );

  if (!ellipsis || !isOverflow) {
    return Content;
  }

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          onClick={(e) => {
            if (onClick) {
              e.stopPropagation();
              onClick();
            }
          }}
          className="w-full text-start"
        >
          <div
            ref={contentRef}
            dir={contentDir}
            className={contentClassName}
            style={singleLineStyle}
          >
            {content ?? text}
          </div>
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent
            className={cn('max-w-60 break-words [overflow-wrap:anywhere]', tooltipClassName)}
          >
            <p dir={contentDir}>{text}</p>
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </TooltipProvider>
  );
};
