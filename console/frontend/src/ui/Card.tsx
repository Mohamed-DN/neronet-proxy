import { cn } from './cn';
import { Hint } from './Hint';

export interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Removes the body padding, for a card whose child is a full-bleed table. */
  flush?: boolean;
}

/**
 * The container for everything. Separated from the page by a border, not a
 * shadow: on a dense screen a dozen drop shadows read as noise, and a border
 * survives both themes without tuning.
 */
export function Card({ flush = false, className, children, ...props }: CardProps) {
  return (
    <div className={cn('rounded-card bg-surface-raised', !flush && 'p-5 md:p-6', className)} {...props}>
      {children}
    </div>
  );
}

export interface CardHeaderProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  title: React.ReactNode;
  /** What the card is for, behind the small "i". */
  hint?: React.ReactNode;
  /** What is so now, or has to be done: read every time. */
  description?: React.ReactNode;
  /** Actions for this card, aligned to the end of the header row. */
  actions?: React.ReactNode;
  /** Heading level. A card inside a section is usually an h3. */
  as?: 'h2' | 'h3' | 'h4';
}

export function CardHeader({
  title,
  hint,
  description,
  actions,
  as: Heading = 'h3',
  className,
  ...props
}: CardHeaderProps) {
  return (
    <div className={cn('flex items-start justify-between gap-4 pb-4 max-md:flex-wrap', className)} {...props}>
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <Heading className="min-w-0 text-title font-bold text-content">{title}</Heading>
          {hint && <Hint about={typeof title === 'string' ? title : undefined}>{hint}</Hint>}
        </div>
        {description && <p className="mt-1 max-w-[70ch] text-body text-muted">{description}</p>}
      </div>
      {actions && <div className="flex max-w-full shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}
