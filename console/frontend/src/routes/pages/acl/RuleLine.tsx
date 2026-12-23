import { cn } from '../../../ui';

export interface RuleLineProps {
  /** Whether the traffic gets through. */
  open: boolean;
  /** The decision in words, over the line. */
  word: string;
  /** A rule that is switched off draws a dashed line: it is written down and does nothing. */
  off?: boolean;
  className?: string;
}

/**
 * What a rule does, drawn between its two ends: a line that arrives when the
 * traffic is allowed and one that stops at a barrier when it is blocked. The word
 * over it says the same, so the drawing is hidden from assistive technology.
 */
export function RuleLine({ open, word, off = false, className }: RuleLineProps) {
  const tone = off ? 'text-border-strong' : open ? 'text-success' : 'text-danger';
  return (
    <span className={cn('block min-w-[8.5rem]', className)}>
      <span className={cn('block text-caption font-bold', off ? 'text-ink-muted' : tone)}>{word}</span>
      <span
        aria-hidden="true"
        data-line={off ? 'off' : open ? 'open' : 'closed'}
        className={cn('mt-1 flex items-center', tone)}
      >
        <span className="h-3 w-3 shrink-0 rounded-pill border-[3px] border-current" />
        <span className={cn('flex-1', off ? 'border-t-4 border-dotted border-current' : 'h-1 bg-current')} />
        {open ? (
          <svg width="12" height="16" viewBox="0 0 12 16" className="-ml-px shrink-0" focusable="false">
            <path
              d="M1 2l8 6-8 6"
              fill="none"
              stroke="currentColor"
              strokeWidth="4"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          </svg>
        ) : (
          <>
            <span className="h-4 w-1 shrink-0 bg-current" />
            <span className="w-1/4 shrink-0" />
          </>
        )}
      </span>
    </span>
  );
}
