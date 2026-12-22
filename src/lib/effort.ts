import { z } from 'zod';
import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';

/**
 * How hard the model works on each turn (doc/settings.md "Effort"). Null means
 * the model's own default.
 */
export const effortLevelSchema = z.enum([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly EffortLevel[]);

export type AppEffortLevel = z.infer<typeof effortLevelSchema>;

export const EFFORT_LEVELS = effortLevelSchema.options;

export const nullableEffortLevelSchema = effortLevelSchema.nullable();

/** How a per-session "inherit" option names what it inherits. */
export function globalEffortLabel(globalEffort: AppEffortLevel | null | undefined): string {
  return `Global default (${globalEffort ?? 'model default'})`;
}
