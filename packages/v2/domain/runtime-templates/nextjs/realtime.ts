'use client';

import { useEffect, useRef } from 'react';

export function useDomainEvent(channel: string, onEvent: (payload: unknown) => void): void;
export function useDomainEvent<TPayload>(
  channel: string,
  onEvent: (payload: TPayload) => void,
  decode: (raw: unknown) => TPayload
): void;
export function useDomainEvent<TPayload = unknown>(
  ...args:
    | readonly [channel: string, onEvent: (payload: unknown) => void]
    | readonly [
        channel: string,
        onEvent: (payload: TPayload) => void,
        decode: (raw: unknown) => TPayload,
      ]
): void {
  const channel = args[0];
  const dispatch = (raw: unknown): void => {
    if (args.length === 3) {
      args[1](args[2](raw));
    } else {
      args[1](raw);
    }
  };
  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const source = new EventSource(`/api/domain/events/${encodeURIComponent(channel)}`);
    const listener = (msg: MessageEvent) => {
      try {
        const parsed: unknown = JSON.parse(String(msg.data ?? '{}'));
        dispatchRef.current(parsed);
      } catch {
        // Ignore malformed SSE event payload
      }
    };
    source.addEventListener(channel, listener);
    return () => {
      source.removeEventListener(channel, listener);
      source.close();
    };
  }, [channel]);
}
