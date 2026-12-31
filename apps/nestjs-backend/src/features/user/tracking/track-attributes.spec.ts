/* eslint-disable @typescript-eslint/naming-convention */
import { describe, expect, it } from 'vitest';
import { trackAttributes } from './track-attributes';

describe('trackAttributes', () => {
  it('keeps the scalar properties, whatever they are called', () => {
    expect(
      trackAttributes({
        event: 'app.page_view',
        properties: { page: '/orders', loadTime: 812, custom: true, nested: { a: 1 }, none: null },
      })
    ).toEqual({
      'teable.track.event': 'app.page_view',
      'teable.track.page': '/orders',
      'teable.track.loadTime': 812,
      'teable.track.custom': true,
    });
    expect(trackAttributes({ event: 'view.open' })).toEqual({ 'teable.track.event': 'view.open' });
  });

  it('keeps the name of the event when a property is called event', () => {
    expect(
      trackAttributes({ event: 'app.page_view', properties: { event: 'other', page: '/orders' } })
    ).toEqual({ 'teable.track.event': 'app.page_view', 'teable.track.page': '/orders' });
  });

  it('bounds how many properties an event adds, and how long they are', () => {
    const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(trackAttributes({ event: 'app.page_view', properties: many }))).toHaveLength(
      33
    );

    const attributes = trackAttributes({
      event: 'app.page_view',
      properties: { page: 'x'.repeat(5000), ['k'.repeat(65)]: 'dropped', lang: 'en' },
    });
    expect(attributes['teable.track.page']).toHaveLength(1024);
    expect(Object.keys(attributes)).toEqual([
      'teable.track.event',
      'teable.track.page',
      'teable.track.lang',
    ]);
  });
});
