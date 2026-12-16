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

export const OverflowTooltip = (props: IOverflowTooltipProps) => {
  const { text = '', content, ellipsis = false, className, tooltipClassName, onClick } = props;
  const contentDir = useContentDir();
  const [isOverflow, setOverflow] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  const checkOverflow = useCallback(() => {
    if (contentRef.current && ellipsis) {
      const element = contentRef.current;
      const lineHeight = Number.parseInt(window.getComputedStyle(element).lineHeight);
      const isOverflow = element.scrollHeight > lineHeight;
      setOverflow(isOverflow);
    }
  }, [ellipsis]);

  useEffect(() => {
    const observer = new ResizeObserver(checkOverflow);

    if (contentRef.current) {
      observer.observe(contentRef.current);
    }

    return () => {
      if (contentRef.current) {
        // eslint-disable-next-line react-hooks/exhaustive-deps
        observer.unobserve(contentRef.current);
      }
    };
  }, [checkOverflow]);

  useEffect(() => {
    checkOverflow();
  }, [text, checkOverflow]);

  const Content = (
    <div
      ref={contentRef}
      dir={contentDir}
      className={cn(
        'overflow-hidden whitespace-pre-wrap break-words line-clamp-6 [overflow-wrap:anywhere]',
        className
      )}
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
            dir={contentDir}
            className={cn(className, 'overflow-hidden')}
            style={{
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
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
