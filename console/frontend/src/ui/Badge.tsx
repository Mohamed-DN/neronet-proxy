import { cn } from './cn';

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  /** Mono face for identifiers, versions, protocol names. */
  mono?: boolean;
}

const TONES: Record<BadgeTone, string> = {
  neutral: 'bg-surface-sunken text-muted',
  accent: 'bg-accent-subtle text-accent',
  success: 'bg-success-subtle text-success',
  warning: 'bg-warning-subtle text-warning',
  danger: 'bg-danger-subtle text-danger',
  info: 'bg-info-subtle text-info'
};

/**
 * A label on a thing: a version, a protocol, a count. A badge is not a status -
 * use StatusBadge for that, which carries an icon and a word as well as colour.
 */
export function Badge({ tone = 'neutral', mono = false, className, children, ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-control px-2 py-1 text-micro font-semibold',
        TONES[tone],
        mono && 'font-mono',
        className
      )}
      {...props}
    >
      {children}
    </span>
  );
}
