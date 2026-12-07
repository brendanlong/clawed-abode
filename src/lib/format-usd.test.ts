import { describe, expect, it } from 'vitest';
import { formatUsd } from './format-usd';

describe('formatUsd', () => {
  it('rounds to the cent', () => {
    expect(formatUsd(1.84)).toBe('$1.84');
    expect(formatUsd(3.1249)).toBe('$3.12');
    expect(formatUsd(12)).toBe('$12.00');
  });

  it('does not show a non-zero amount under a cent as zero', () => {
    expect(formatUsd(0.004)).toBe('<$0.01');
    expect(formatUsd(0)).toBe('$0.00');
  });
});
