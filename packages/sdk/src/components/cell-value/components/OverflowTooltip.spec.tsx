import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverflowTooltip } from './OverflowTooltip';

const LINE = 20;
const CHAR = 10;

let width = 0;
const observed = new Map<Element, () => void>();

class ManualResizeObserver implements ResizeObserver {
  private readonly targets = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    this.targets.add(target);
    observed.set(target, () => this.callback([], this));
  }
  unobserve(target: Element) {
    this.targets.delete(target);
    observed.delete(target);
  }
  disconnect() {
    this.targets.forEach((target) => observed.delete(target));
  }
}

const resize = (value: number) => {
  width = value;
  act(() => [...observed.values()].forEach((notify) => notify()));
};

// happy-dom has no layout: text wraps by its length, unless it is held on one line
const scrollHeight = function (this: HTMLElement) {
  if (this.style.whiteSpace === 'nowrap') return LINE;
  const lines = (this.textContent ?? '').split('\n');
  return lines.reduce((sum, line) => sum + Math.ceil((line.length * CHAR) / width) * LINE, 0);
};

describe('OverflowTooltip', () => {
  beforeEach(() => {
    observed.clear();
    vi.stubGlobal('ResizeObserver', ManualResizeObserver);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(scrollHeight);
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      lineHeight: `${LINE}px`,
    } as CSSStyleDeclaration);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const setup = (text: string, initialWidth: number) => {
    width = initialWidth;
    const { container, rerender } = render(<OverflowTooltip text={text} ellipsis />);
    return {
      hasTooltip: () => container.querySelector('button') != null,
      setText: (value: string) => rerender(<OverflowTooltip text={value} ellipsis />),
    };
  };

  it('follows its width in both directions', () => {
    const { hasTooltip } = setup('a'.repeat(30), 200);
    expect(hasTooltip()).toBe(true);

    resize(390);
    expect(hasTooltip()).toBe(false);

    resize(200);
    expect(hasTooltip()).toBe(true);
  });

  it('follows its text in both directions', () => {
    const { hasTooltip, setText } = setup('a'.repeat(30), 200);
    expect(hasTooltip()).toBe(true);

    setText('short');
    expect(hasTooltip()).toBe(false);

    setText('b'.repeat(30));
    expect(hasTooltip()).toBe(true);
  });

  it('keeps the tooltip for text of several lines at any width', () => {
    const { hasTooltip } = setup('first\nsecond', 200);
    expect(hasTooltip()).toBe(true);

    resize(1000);
    expect(hasTooltip()).toBe(true);
  });
});
