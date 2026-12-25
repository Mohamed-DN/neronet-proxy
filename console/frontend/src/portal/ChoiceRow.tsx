import type { ReactNode } from 'react';
import { Check } from 'lucide-react';

import { cn } from '../ui/cn';

export interface ChoiceRowProps {
  /** The radio group's name, shared by its rows. */
  group: string;
  value: string;
  checked: boolean;
  onChoose: () => void;
  title: ReactNode;
  /** What it is for, read out with the title. On the screen it is under the "i" of the group (ChoicesHint). */
  body: string;
}

/** One answer of a radio group, as a full-width row. The chosen row also shows a check, so the choice never rests on colour. */
export function ChoiceRow({ group, value, checked, onChoose, title, body }: ChoiceRowProps) {
  return (
    <label className="relative block">
      <input type="radio" name={group} value={value} checked={checked} onChange={onChoose} className="peer sr-only" />
      <span
        className={cn(
          'flex cursor-pointer items-start justify-between gap-3 rounded-card border bg-surface-raised p-3 text-content',
          'hover:bg-surface-hover peer-focus-visible:outline-focus',
          checked ? 'border-2 border-content' : 'border border-border-strong'
        )}
      >
        <span className="block">
          <span className="block text-body font-medium">{title}</span>
          <span className="sr-only">{body}</span>
        </span>
        {checked && <Check aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0" />}
      </span>
    </label>
  );
}
