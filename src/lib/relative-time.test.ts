import { describe, expect, it } from 'vitest';
import { formatRelativeTime } from './relative-time';

const now = new Date('2026-12-07T12:00:00Z').getTime();
const ago = (ms: number) => formatRelativeTime(new Date(now - ms), now);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('formatRelativeTime', () => {
  it('uses the coarsest unit that fits', () => {
    expect(ago(20_000)).toBe('just now');
    expect(ago(MINUTE)).toBe('1 minute ago');
    expect(ago(59 * MINUTE)).toBe('59 minutes ago');
    expect(ago(HOUR)).toBe('1 hour ago');
    expect(ago(23 * HOUR)).toBe('23 hours ago');
    expect(ago(24 * HOUR)).toBe('1 day ago');
    expect(ago(40 * 24 * HOUR)).toBe('40 days ago');
  });

  it('treats a time slightly in the future as now', () => {
    expect(ago(-5_000)).toBe('just now');
  });
});
