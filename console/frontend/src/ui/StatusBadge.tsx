import { TriangleAlert, CircleHelp, CircleOff, Clock, CircleCheck, AlertCircle, type SymbolIcon } from './icons';
import { useTranslation } from 'react-i18next';

import { cn } from './cn';

/**
 * `unknown` and `not-measured` are different facts and must not be merged.
 *
 *   unknown       a value arrived and the console cannot classify it
 *   not-measured  no value has ever arrived
 *   waiting       asked, and the answer is on its way
 *
 * A node whose posture was never reported is not a node with unknown posture:
 * the first is a gap in the product, the second is a finding about the node.
 */
export type Status = 'ok' | 'warning' | 'critical' | 'unknown' | 'not-measured' | 'waiting';

export interface StatusBadgeProps {
  status: Status;
  /** Overrides the standard word. The word is never dropped. */
  label?: string;
  /** Hides the word, leaving icon plus colour with the word as a tooltip. */
  compact?: boolean;
  className?: string;
}

const ICONS: Record<Status, SymbolIcon> = {
  ok: CircleCheck,
  warning: TriangleAlert,
  critical: AlertCircle,
  unknown: CircleHelp,
  'not-measured': CircleOff,
  waiting: Clock
};

const TONES: Record<Status, string> = {
  ok: 'bg-success-subtle text-success border-success/30',
  warning: 'bg-warning-subtle text-warning border-warning/30',
  critical: 'bg-danger-subtle text-danger border-danger/30',
  unknown: 'bg-surface-sunken text-muted border-border',
  'not-measured': 'bg-surface-sunken text-muted',
  waiting: 'bg-surface-sunken text-muted border-border'
};

const LABEL_KEYS: Record<Status, string> = {
  ok: 'status.ok',
  warning: 'status.warning',
  critical: 'status.critical',
  unknown: 'status.unknown',
  'not-measured': 'status.notMeasured',
  waiting: 'status.waiting'
};

/**
 * Status is a colour, an icon and a word together, never colour alone: an
 * operator who cannot separate the green from the red still reads the state,
 * and so does a screen reader.
 */
export function StatusBadge({ status, label, compact = false, className }: StatusBadgeProps) {
  const { t } = useTranslation('ui');
  const Icon = ICONS[status];
  const text = label ?? t(LABEL_KEYS[status]);

  return (
    <span
      data-status={status}
      title={compact ? text : undefined}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-control border px-2 py-1 text-micro font-medium',
        TONES[status],
        className
      )}
    >
      <Icon />
      <span className={cn(compact && 'sr-only')}>{text}</span>
    </span>
  );
}
