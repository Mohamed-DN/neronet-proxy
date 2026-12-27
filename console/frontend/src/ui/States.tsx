import { AlertCircle, CircleOff, Construction, SearchX, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from './cn';
import { Button } from './Button';
import { Hint } from './Hint';
import { ApiError } from '../services/apiClient';
import { because, worthRetrying } from '../services/because';

/*
 * The four surfaces a page shows when it has no data to show. Their copy and
 * their colour are fixed here so that "nothing yet", "it broke", "never
 * measured" and "not built" cannot blur into one another page by page.
 */

export interface SkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Number of placeholder lines. */
  lines?: number;
}

/**
 * The shape of the content while it loads. Marked aria-hidden and paired with
 * a live region by the caller: a reader should hear "loading", not a count of
 * grey rectangles.
 */
export function Skeleton({ lines = 1, className, ...props }: SkeletonProps) {
  return (
    <div aria-hidden="true" className={cn('flex flex-col gap-2', className)} {...props}>
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="h-4 w-full animate-pulse-subtle rounded-control bg-surface-sunken" />
      ))}
    </div>
  );
}

/** A line that has been laid and has one stop, still open: there is nothing on it yet. */
function EmptyLine() {
  return (
    <svg
      width="96"
      height="20"
      viewBox="0 0 96 20"
      aria-hidden="true"
      focusable="false"
      className="mb-1 text-ink-muted"
    >
      <path d="M2 10h36M58 10h36" stroke="currentColor" strokeWidth="4" strokeLinecap="round" />
      <circle cx="48" cy="10" r="7.5" fill="none" stroke="currentColor" strokeWidth="4" />
    </svg>
  );
}

interface StateSurfaceProps {
  /** Left out for an empty state, which draws a line with no stops on it yet. */
  icon?: LucideIcon;
  title: string;
  body?: React.ReactNode;
  hint?: string;
  tone: 'muted' | 'danger' | 'info';
  action?: React.ReactNode;
  className?: string;
  role?: React.AriaRole;
}

const TONE_ICON = {
  muted: 'text-muted',
  danger: 'text-danger',
  info: 'text-info'
} as const;

function StateSurface({ icon: Icon, title, body, hint, tone, action, className, role }: StateSurfaceProps) {
  return (
    <div
      role={role}
      className={cn(
        'flex flex-col items-center justify-center gap-2 rounded-card bg-surface-sunken/60',
        'px-6 py-10 text-center',
        className
      )}
    >
      {Icon ? <Icon aria-hidden="true" className={cn('h-6 w-6', TONE_ICON[tone])} /> : <EmptyLine />}
      <p className="flex items-center gap-1 text-lead font-bold text-content">
        {title}
        {hint && <Hint about={title}>{hint}</Hint>}
      </p>
      {body && <div className="max-w-prose text-body text-muted">{body}</div>}
      {action && <div className="pt-2">{action}</div>}
    </div>
  );
}

export interface EmptyStateProps {
  title?: string;
  body?: React.ReactNode;
  /** Why there is nothing, behind the small "i", where nobody has to do anything about it. */
  hint?: string;
  action?: React.ReactNode;
  className?: string;
}

/** The query succeeded and there is nothing. Not an error, not a gap. */
export function EmptyState({ title, body, hint, action, className }: EmptyStateProps) {
  const { t } = useTranslation('ui');
  return (
    <StateSurface
      tone="muted"
      title={title ?? t('empty.title')}
      body={body}
      hint={hint}
      action={action}
      className={className}
    />
  );
}

export interface ErrorStateProps {
  title?: string;
  body?: React.ReactNode;
  /** More about it, verbatim. Not needed beside `error`. */
  detail?: string | null;
  onRetry?: () => void;
  /** The caught error: the state says why and what to do next, and offers no retry that cannot help. */
  error?: unknown;
  className?: string;
}

export function ErrorState({ title, body, detail, onRetry, error, className }: ErrorStateProps) {
  const { t } = useTranslation('ui');
  // The server is the authority: a refused request is not a failure to retry.
  const forbidden = error instanceof ApiError && error.status === 403;
  // Whoever runs the server needs its own words when the fault is there.
  const said = detail ?? (error instanceof ApiError && error.status >= 500 ? error.message : null);
  return (
    <StateSurface
      icon={AlertCircle}
      tone="danger"
      role="alert"
      title={title ?? (forbidden ? t('error.forbiddenTitle') : t('error.title'))}
      body={
        <>
          {body && <p>{body}</p>}
          {error !== undefined && <p>{because('', error)}</p>}
          {said && <p className="mt-2 break-words font-mono text-micro text-muted">{said}</p>}
        </>
      }
      action={
        onRetry &&
        (error === undefined || worthRetrying(error)) && <Button onClick={onRetry}>{t('error.retry')}</Button>
      }
      className={className}
    />
  );
}

export interface ReloadFailedProps {
  title: string;
  error: unknown;
  onRetry: () => void;
}

/**
 * A later read failed while there is something on screen. Said beside it and never in its place: swapping the
 * page for an error throws away what is being typed, and what is shown only once.
 */
export function ReloadFailed({ title, error, onRetry }: ReloadFailedProps) {
  const { t } = useTranslation('ui');
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 border-l-2 border-danger pl-3 text-body text-content"
    >
      <div className="min-w-0">
        <p className="font-medium">{title}</p>
        <p className="text-caption text-muted">{because('', error)}</p>
      </div>
      {worthRetrying(error) && (
        <Button size="sm" onClick={onRetry}>
          {t('error.retry')}
        </Button>
      )}
    </div>
  );
}

export interface FilteredEmptyStateProps {
  title?: string;
  body?: React.ReactNode;
  /** Clears the filters that hide the rows. */
  onReset: () => void;
  resetLabel?: string;
  className?: string;
}

/** The query succeeded and the filters hide every row. Not the same as empty. */
export function FilteredEmptyState({ title, body, onReset, resetLabel, className }: FilteredEmptyStateProps) {
  const { t } = useTranslation('ui');
  return (
    <StateSurface
      icon={SearchX}
      tone="muted"
      title={title ?? t('filteredEmpty.title')}
      body={body ?? t('filteredEmpty.body')}
      action={<Button onClick={onReset}>{resetLabel ?? t('filteredEmpty.reset')}</Button>}
      className={className}
    />
  );
}

export interface NotImplementedStateProps {
  title?: string;
  body?: React.ReactNode;
  /** Names the flag that would turn the feature on, when there is one. */
  flag?: string;
  className?: string;
}

/**
 * The feature is absent or its flag is off. Distinct from empty: there is no
 * data because nothing produces any, and no amount of waiting will change that.
 */
export function NotImplementedState({ title, body, flag, className }: NotImplementedStateProps) {
  const { t } = useTranslation('ui');
  return (
    <StateSurface
      icon={Construction}
      tone="muted"
      title={title ?? t('notImplemented.title')}
      body={
        <>
          <p>{body ?? t('notImplemented.body')}</p>
          {flag && <p className="mt-2 font-mono text-micro text-muted">{flag}</p>}
        </>
      }
      className={className}
    />
  );
}

export interface NotMeasuredProps {
  /** Inline variant for a table cell or a sentence. */
  inline?: boolean;
  className?: string;
}

/** The value exists in the system and has never been reported. */
export function NotMeasured({ inline = true, className }: NotMeasuredProps) {
  const { t } = useTranslation('ui');
  if (!inline) {
    return (
      <StateSurface
        icon={CircleOff}
        tone="info"
        title={t('state.notMeasured')}
        body={t('notMeasured.explain')}
        className={className}
      />
    );
  }
  return (
    <span
      data-state="not-measured"
      title={t('notMeasured.explain')}
      className={cn('inline-flex items-center gap-1 text-caption text-muted', className)}
    >
      <CircleOff aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      {t('state.notMeasured')}
    </span>
  );
}
