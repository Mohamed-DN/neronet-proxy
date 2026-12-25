import { cn } from './cn';
import { Hint } from './Hint';
import { StickyActionBar } from './StickyActionBar';
import { useLayoutSize } from './useLayoutSize';

export interface PageHeaderProps {
  title: string;
  /** One sentence on what the page shows and where the numbers come from, behind the small "i". */
  hint?: string;
  /** A sentence that is read every time, because it says how things are now. */
  description?: React.ReactNode;
  /** Secondary page actions, end-aligned before the primary action. */
  actions?: React.ReactNode;
  /** The one action this page offers as its signal. At most one per page. */
  primaryAction?: React.ReactNode;
  /** Status of the page as a whole: a StatusBadge, a data-source note. */
  meta?: React.ReactNode;
  className?: string;
}

/** The h1 of a page. One per view, so the document has one heading level 1. */
export function PageHeader({ title, hint, description, actions, primaryAction, meta, className }: PageHeaderProps) {
  // On a phone the page's one primary action leaves the header for a bar above the tab bar.
  const phone = useLayoutSize() === 'phone';

  return (
    <>
      <header className={cn('mb-2 flex flex-wrap items-end justify-between gap-x-8 gap-y-4', className)}>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-balance break-words text-display font-extrabold text-content">{title}</h1>
            {hint && <Hint about={title}>{hint}</Hint>}
            {meta}
          </div>
          {description && <p className="mt-2 max-w-[65ch] text-lead text-muted">{description}</p>}
        </div>
        {(actions || (primaryAction && !phone)) && (
          <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:w-full">
            {actions}
            {!phone && primaryAction}
          </div>
        )}
      </header>
      {phone && primaryAction && <StickyActionBar>{primaryAction}</StickyActionBar>}
    </>
  );
}
