import { Info, TriangleAlert } from './icons';

import { cn } from './cn';

const TONES = { danger: 'text-danger', warning: 'text-warning', info: 'text-muted' } as const;

export interface NoticeProps extends React.HTMLAttributes<HTMLDivElement> {
  /** `info` is for what is only good to know. */
  tone?: keyof typeof TONES;
  /** What can be done about it, at the end of the line. */
  action?: React.ReactNode;
}

/** Something that is so now and has to be read: a symbol in its colour and the words in ink. */
export function Notice({ tone = 'warning', action, className, children, ...props }: NoticeProps) {
  const Icon = tone === 'info' ? Info : TriangleAlert;
  return (
    <div className={cn('flex flex-wrap items-center gap-x-6 gap-y-2 text-body text-content', className)} {...props}>
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Icon aria-hidden="true" className={cn('symbol-line', TONES[tone])} />
        <div className="min-w-0">{children}</div>
      </div>
      {action}
    </div>
  );
}
