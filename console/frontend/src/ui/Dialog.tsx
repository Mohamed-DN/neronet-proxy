import { useRef } from 'react';
import * as RadixDialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from './cn';
import { Hint } from './Hint';

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** What the dialog is for, behind the small "i" beside the title. Read out with the title. */
  hint?: string;
  /** What will happen, or what to watch for: read every time. Read out with the title. */
  description?: string;
  /** Footer actions, end-aligned. The primary action goes last. */
  footer?: React.ReactNode;
  size?: 'sm' | 'md' | 'lg';
  /** False while the dialog shows something that cannot be shown again: then only the buttons in the footer close it. */
  closable?: boolean;
  /** Where focus goes on closing, when what opened the dialog is gone by then. Null means back to the opener. */
  returnFocus?: () => HTMLElement | null | undefined;
  children?: React.ReactNode;
  className?: string;
}

const SIZES = {
  sm: 'max-w-sm',
  md: 'max-w-lg',
  lg: 'max-w-2xl'
} as const;

/**
 * Built on Radix Dialog: focus moves into the dialog when it opens, stays
 * inside it while it is open, Escape closes it, and focus returns to whatever
 * opened it. The console's own modals did none of that, which left a keyboard
 * operator tabbing through the page behind an open overlay.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  hint,
  description,
  footer,
  size = 'md',
  closable = true,
  returnFocus,
  children,
  className
}: DialogProps) {
  const { t } = useTranslation('ui');
  const close = useRef<HTMLButtonElement>(null);

  /*
   * Where focus came from, so it can be put back.
   *
   * Read during the render in which `open` turns true, because by the time an
   * effect of this component runs the dialog's own content has already mounted
   * and taken focus. Radix's automatic restore does not fire reliably here, and
   * an operator who opened a dialog from the keyboard must not be dropped back
   * onto the document body when it closes.
   */
  const openerRef = useRef<HTMLElement | null>(null);
  // False at first: most dialogs are drawn only once they are open, and theirs is that first render.
  const wasOpen = useRef(false);
  if (open && !wasOpen.current) {
    openerRef.current = document.activeElement as HTMLElement | null;
  }
  wasOpen.current = open;

  return (
    <RadixDialog.Root open={open} onOpenChange={(next) => (next || closable) && onOpenChange(next)}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-overlay bg-scrim/60" />
        <RadixDialog.Content
          onOpenAutoFocus={(event) => {
            // The "i" is the first thing in the dialog, and its bubble must not cover what somebody came for.
            if (!hint) return;
            event.preventDefault();
            (close.current ?? (event.currentTarget as HTMLElement)).focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (returnFocus?.() ?? openerRef.current)?.focus();
          }}
          className={cn(
            'fixed left-1/2 top-1/2 z-overlay w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2',
            'rounded-card bg-surface-raised shadow-overlay',
            'max-h-[calc(100vh-4rem)] overflow-y-auto',
            // A phone gets a full-screen sheet: the header and the actions stay
            // in reach while the body scrolls between them.
            'max-md:left-0 max-md:top-0 max-md:h-dvh max-md:max-h-none max-md:w-full max-md:max-w-none',
            'max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none max-md:border-0',
            'max-md:flex max-md:flex-col',
            SIZES[size],
            className
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-border-subtle p-5 max-md:sticky max-md:top-0 max-md:z-sticky max-md:bg-surface-raised">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <RadixDialog.Title className="min-w-0 text-title font-bold text-content">{title}</RadixDialog.Title>
                {hint && (
                  <Hint about={title} spoken>
                    {hint}
                  </Hint>
                )}
              </div>
              {description ? (
                <RadixDialog.Description className="mt-1 text-body text-muted">{description}</RadixDialog.Description>
              ) : (
                <RadixDialog.Description className="sr-only">{hint ?? title}</RadixDialog.Description>
              )}
            </div>
            {closable && (
              <RadixDialog.Close
                ref={close}
                aria-label={t('dialog.close')}
                className="inline-flex items-center justify-center rounded-control p-1 text-muted transition-colors hover:bg-surface-hover hover:text-content focus-visible:outline-focus max-xl:h-11 max-xl:w-11"
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </RadixDialog.Close>
            )}
          </div>

          {children && <div className="p-5 empty:p-0 max-md:flex-1">{children}</div>}

          {footer && (
            <div className="flex flex-wrap justify-end gap-2 border-t border-border-subtle p-5 max-md:sticky max-md:bottom-0 max-md:z-sticky max-md:bg-surface-raised max-md:pb-[calc(1rem+env(safe-area-inset-bottom))]">
              {footer}
            </div>
          )}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
