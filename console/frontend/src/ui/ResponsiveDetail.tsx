import { useEffect, useRef } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from './Button';
import { cn } from './cn';
import { Dialog, type DialogProps } from './Dialog';
import { Hint } from './Hint';
import { IconButton } from './IconButton';
import { StickyActionBar } from './StickyActionBar';
import { useLayoutSize } from './useLayoutSize';

export interface ResponsiveDetailProps {
  /** Whether an item is selected. The page owns this, normally from the address. */
  open: boolean;
  /** Called by the dialog's close, the panel's close and the phone's back button. */
  onClose: () => void;
  /** The selected item's name. */
  title: string;
  /** What the detail is for, behind the small "i" beside its title. */
  hint?: string;
  /** The list or table. It stays on screen on a desktop and a tablet. */
  list: React.ReactNode;
  /** Above the list (counts, filters): hidden on a phone while a detail is open. */
  lead?: React.ReactNode;
  /** Actions of the detail. A bar above the tab bar on a phone, the dialog footer on a desktop. */
  footer?: React.ReactNode;
  /** Shown in the tablet's detail column while nothing is selected. */
  placeholder?: React.ReactNode;
  dialogSize?: DialogProps['size'];
  /**
   * How a desktop opens the item: a dialog over the list, or a page of its own
   * for an item that has more to it than a dialog holds.
   */
  desktop?: 'dialog' | 'page';
  /** The item's name, drawn as a sign. It takes the place of the plain title where the item has a screen of its own. */
  sign?: React.ReactNode;
  /** The words of the way back to the list, on a desktop page. */
  backLabel?: string;
  testId?: string;
  /** The detail itself. */
  children: React.ReactNode;
}

/**
 * One list, three ways to open an item from it (docs/design/DIRECTION-2026-12.md).
 *
 *  - desktop: the list, and the item in a dialog over it or on a page of its own.
 *  - tablet: master-detail. The list on the left (about 40%), the item on the
 *    right in the same view, no modal.
 *  - phone: the list; choosing a row replaces it with the item full-screen and a
 *    back button.
 *
 * It does not own the selection. The page decides what is open (a route such as
 * /nodes/:id, so the address stays the source of truth and the browser's back
 * button works) and passes `open` and `onClose`.
 */
export function ResponsiveDetail({
  open,
  onClose,
  title,
  hint,
  list,
  lead,
  footer,
  placeholder,
  dialogSize = 'lg',
  desktop = 'dialog',
  sign,
  backLabel,
  testId,
  children
}: ResponsiveDetailProps) {
  const { t } = useTranslation('ui');
  const size = useLayoutSize();
  const heading = useRef<HTMLHeadingElement>(null);

  // When an item opens beside or over the list, a reader and a keyboard follow
  // it: focus goes to its heading. Not on a desktop, where the dialog does that.
  useEffect(() => {
    if (!open || (size === 'desktop' && desktop === 'dialog')) return;
    // After the page's own focus move (PageFrame runs after this effect, on a route change).
    const frame = requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [open, size, desktop]);

  if (size === 'desktop' && desktop === 'dialog') {
    return (
      <>
        {lead}
        {list}
        <Dialog
          open={open}
          onOpenChange={(next) => {
            if (!next) onClose();
          }}
          title={title}
          hint={hint}
          size={dialogSize}
          footer={footer}
        >
          {children}
        </Dialog>
      </>
    );
  }

  // The list and its h1 are gone while an item has the whole screen, so the item is the h1 then.
  const Heading = size === 'tablet' ? 'h2' : 'h1';
  const header = (
    <>
      <Heading
        ref={heading}
        tabIndex={-1}
        className="min-w-0 flex-1 truncate text-title font-bold text-ink outline-none focus-visible:shadow-none"
      >
        {title}
      </Heading>
      {hint && <Hint about={title}>{hint}</Hint>}
    </>
  );

  if (size === 'tablet') {
    return (
      <>
        {lead}
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-start gap-4">
          <div className="min-w-0">{list}</div>
          <aside
            data-detail-pane=""
            aria-label={open ? title : undefined}
            className="sticky top-[calc(var(--top-bar-height,5rem)+1rem)] max-h-[calc(100dvh-var(--top-bar-height,5rem)-2rem)] min-w-0 overflow-y-auto rounded-card bg-plate"
          >
            {open ? (
              <>
                <div className="sticky top-0 z-sticky flex items-center gap-2 border-b border-border-subtle bg-plate py-2 pl-4 pr-2">
                  {header}
                  <IconButton icon={X} label={t('dialog.close')} onClick={onClose} />
                </div>
                <div className="p-4">
                  {sign}
                  {children}
                </div>
                {footer && <div className="flex justify-end gap-2 border-t border-border-subtle p-4">{footer}</div>}
              </>
            ) : (
              <div className="p-6 text-center text-body text-ink-muted">{placeholder}</div>
            )}
          </aside>
        </div>
      </>
    );
  }

  // A phone, and a desktop whose items have a page of their own.
  if (!open) {
    return (
      <>
        {lead}
        {list}
      </>
    );
  }

  if (size === 'desktop') {
    return (
      <section aria-label={title} data-detail-screen="" data-testid={testId}>
        <Button variant="ghost" icon={ArrowLeft} onClick={onClose} className="-ml-4 mb-3">
          {backLabel ?? t('detail.back')}
        </Button>
        <h1 ref={heading} tabIndex={-1} className={cn(sign ? 'sr-only' : 'mb-6 text-display font-extrabold')}>
          {title}
        </h1>
        {sign}
        {children}
        {footer && <div className="mt-6 flex justify-end gap-2">{footer}</div>}
      </section>
    );
  }

  return (
    <section aria-label={title} data-detail-screen="" data-testid={testId}>
      <div
        className={cn(
          'sticky top-[var(--top-bar-height,0px)] z-sticky -mx-4 mb-4 flex items-center gap-1 bg-sheet px-2 py-1'
        )}
      >
        <IconButton icon={ArrowLeft} label={t('detail.back')} onClick={onClose} />
        {header}
      </div>
      {sign}
      {children}
      {footer && <StickyActionBar>{footer}</StickyActionBar>}
    </section>
  );
}
