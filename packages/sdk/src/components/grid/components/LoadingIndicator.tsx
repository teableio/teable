/* eslint-disable jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */
import { MagicAi, Square } from '@teable/icons';
import { useMemo } from 'react';
import type { IGridTheme } from '../configs';
import type { ICellItem, IColumnLoading, IScrollState } from '../interface';
import type { CoordinateManager } from '../managers';

export interface ILoadingIndicatorProps {
  cellLoadings: ICellItem[];
  columnLoadings: IColumnLoading[];
  coordInstance: CoordinateManager;
  theme: IGridTheme;
  scrollState: IScrollState;
  real2RowIndex: (index: number) => number;
}

export const LoadingIndicator = (props: ILoadingIndicatorProps) => {
  const { cellLoadings, columnLoadings, coordInstance, theme, scrollState, real2RowIndex } = props;

  // Deduplicate cellLoadings to prevent duplicate React keys
  // This can happen when backend returns duplicate {recordId, fieldId} entries
  const uniqueCellLoadings = useMemo(() => {
    const seen = new Set<string>();
    return cellLoadings.filter(([columnIndex, realRowIndex]) => {
      const key = `${columnIndex}-${realRowIndex}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [cellLoadings]);

  if (!uniqueCellLoadings.length && !columnLoadings.length) return null;

  const { scrollLeft, scrollTop } = scrollState;
  const { rowInitSize, freezeColumnCount, freezeRegionWidth, containerWidth, containerHeight } =
    coordInstance;

  return (
    <div className="pointer-events-none absolute start-0 top-0">
      {columnLoadings.map(({ index, progress, onCancel }) => {
        const columnWidth = coordInstance.getColumnWidth(index);
        const columnOffset = coordInstance.getColumnRelativeOffset(index, scrollLeft);
        const isFreeze = index < freezeColumnCount;

        const isColumnVisible =
          isFreeze ||
          (columnOffset + columnWidth - 24 >= freezeRegionWidth && columnOffset <= containerWidth);

        if (!isColumnVisible) return null;

        return (
          <div
            key={`loading-${index}`}
            className="absolute rounded-sm"
            style={{
              left: columnOffset,
              top: 0,
              width: columnWidth,
              height: 24,
            }}
          >
            {onCancel ? (
              <div
                className="pointer-events-auto absolute end-1 top-1 cursor-pointer rounded-full bg-background"
                onClick={onCancel}
              >
                <div
                  data-testid="grid-stop-field-generation"
                  className="absolute end-0 top-0 flex size-6 items-center justify-center rounded-full"
                  style={{
                    background: `conic-gradient(currentColor ${progress * 360}deg, rgba(0,0,0,0.1) 0deg)`,
                  }}
                >
                  <div className="absolute inset-1 animate-ping rounded-full bg-foreground/15" />
                  <div className="flex size-5 items-center justify-center rounded-full bg-background">
                    <Square className="size-3" />
                  </div>
                </div>
              </div>
            ) : (
              // nothing to stop: drawn like the field icon, over the menu arrow
              <svg viewBox="0 0 16 16" className="absolute end-1.5 top-2 size-4">
                <circle cx="8" cy="8" r="7" fill={theme.columnHeaderBg} />
                <g fill="none" stroke={theme.iconFgCommon} strokeWidth="1.5">
                  <circle cx="8" cy="8" r="6.25" opacity="0.3" />
                  <circle
                    cx="8"
                    cy="8"
                    r="6.25"
                    pathLength="1"
                    strokeDasharray={`${progress} 1`}
                    transform="rotate(-90 8 8)"
                  />
                </g>
              </svg>
            )}
          </div>
        );
      })}

      {uniqueCellLoadings.map(([columnIndex, realRowIndex]) => {
        if (realRowIndex >= coordInstance.pureRowCount) return null;
        const rowIndex = real2RowIndex(realRowIndex);
        if (rowIndex == null) return null;

        const rowHeight = coordInstance.getRowHeight(rowIndex);
        const rowOffset = coordInstance.getRowOffset(rowIndex);
        const columnWidth = coordInstance.getColumnWidth(columnIndex);
        const columnOffset = coordInstance.getColumnRelativeOffset(columnIndex, scrollLeft);

        const y = rowOffset - scrollTop;
        const isFreeze = columnIndex < freezeColumnCount;
        const isColumnVisible =
          isFreeze ||
          (columnOffset + columnWidth - 24 >= freezeRegionWidth && columnOffset <= containerWidth);
        const isRowVisible = y >= rowInitSize - 4 && y <= containerHeight - rowInitSize + 4;

        if (!isColumnVisible || !isRowVisible) return null;

        return (
          <div
            key={`loading-${columnIndex}-${realRowIndex}`}
            className="absolute rounded-sm"
            style={{
              left: columnOffset,
              top: rowOffset - scrollTop,
              width: columnWidth,
              height: rowHeight,
            }}
          >
            <div className="absolute end-1 top-1 rounded-full bg-background">
              <div className="absolute inset-1 animate-ping rounded-full bg-amber-500/30" />
              <div className="absolute inset-0 animate-[spin_1.2s_linear_infinite] rounded-full border-2 border-dotted border-transparent border-t-amber-500" />
              <div className="size-6 p-1">
                <MagicAi className="size-4 text-amber-500" />
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};
