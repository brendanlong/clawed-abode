'use client';

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { EFFORT_LEVELS, effortLevelSchema, type AppEffortLevel } from '@/lib/effort';

const INHERIT = 'inherit';

interface EffortSelectProps {
  id?: string;
  /** The saved level, or null to inherit. */
  value: AppEffortLevel | null;
  /** What null means here, e.g. "Model default". */
  inheritLabel: string;
  onChange: (level: AppEffortLevel | null) => void;
  disabled?: boolean;
}

export function EffortSelect({ id, value, inheritLabel, onChange, disabled }: EffortSelectProps) {
  return (
    <Select
      value={value ?? INHERIT}
      onValueChange={(selected) =>
        onChange(selected === INHERIT ? null : effortLevelSchema.parse(selected))
      }
      disabled={disabled}
    >
      <SelectTrigger id={id} aria-label="Effort" className="w-full sm:w-[260px]">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={INHERIT}>{inheritLabel}</SelectItem>
        {EFFORT_LEVELS.map((level) => (
          <SelectItem key={level} value={level}>
            {level}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
