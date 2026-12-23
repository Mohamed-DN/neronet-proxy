import { forwardRef } from 'react';
import { Loader2, type LucideIcon } from 'lucide-react';

import { cn } from './cn';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Icon drawn before the label. Decorative: the label carries the meaning. */
  icon?: LucideIcon;
  /**
   * Shows a spinner and refuses activation. The button is aria-disabled, not
   * disabled, so a keyboard user who pressed it keeps focus on it and hears the
   * busy state instead of losing their place.
   */
  loading?: boolean;
  /** Announced while `loading`, for a reader that cannot see the spinner. */
  loadingLabel?: string;
  fullWidth?: boolean;
}

const VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-accent-contrast hover:bg-accent-strong border border-transparent',
  secondary: 'bg-surface-raised text-content border border-border-strong hover:bg-surface-hover',
  ghost: 'bg-transparent text-content border border-transparent hover:bg-surface-hover',
  // A solid light red on a dark plate shouts louder than anything on the page: there it is the tint.
  danger:
    'bg-danger text-danger-contrast hover:bg-danger-strong border border-transparent dark:border-danger dark:bg-danger-subtle dark:text-danger dark:hover:bg-danger dark:hover:text-danger-contrast'
};

const SIZES: Record<ButtonSize, string> = {
  // Under 1280 px every size is a 44 px touch target.
  sm: 'h-8 px-3 text-caption gap-1.5 max-xl:h-11 max-xl:px-3.5',
  md: 'h-10 px-4 text-body gap-2 max-xl:h-11',
  // 44 px: the touch target on /me and /me/add.
  lg: 'h-12 px-5 text-lead gap-2'
};

/**
 * The one button in the console. Everything that submits, opens or navigates
 * uses it, so the focus ring, the disabled treatment and the busy state are
 * decided once.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'secondary',
    size = 'md',
    icon: Icon,
    loading = false,
    loadingLabel,
    fullWidth = false,
    className,
    children,
    disabled,
    type = 'button',
    onClick,
    ...props
  },
  ref
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled}
      aria-disabled={loading || undefined}
      aria-busy={loading || undefined}
      onClick={(event) => {
        // A busy button swallows the click, and with it a form submission.
        if (loading) {
          event.preventDefault();
          return;
        }
        onClick?.(event);
      }}
      className={cn(
        'inline-flex items-center justify-center rounded-control font-semibold',
        'transition-colors focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50',
        'aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
        VARIANTS[variant],
        SIZES[size],
        fullWidth && 'w-full',
        className
      )}
      {...props}
    >
      {loading ? (
        <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" />
      ) : (
        Icon && <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
      )}
      {/* A flex row of its own: a caller that puts its own icon in the children
          (an svg is display:block) still sits on one line with the label. */}
      <span className="inline-flex items-center gap-[inherit] whitespace-nowrap">{children}</span>
      {loading && loadingLabel && (
        <span role="status" className="sr-only">
          {loadingLabel}
        </span>
      )}
    </button>
  );
});
