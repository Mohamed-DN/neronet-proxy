import { useId } from 'react';

import { Hint } from '../../../ui/Hint';

export interface SettingRowProps {
  title: string;
  hint?: string;
  /** How it stands, in a few words. */
  state?: React.ReactNode;
  action?: React.ReactNode;
  /** What belongs under it while there is something to see or to fill in. */
  children?: React.ReactNode;
  id?: string;
  'data-testid'?: string;
}

/** A setting of the whole network, on one row while there is nothing more to say. */
export function SettingRow({ title, hint, state, action, children, ...props }: SettingRowProps) {
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      // A dialog above can send somebody here.
      tabIndex={props.id ? -1 : undefined}
      className="grid min-h-12 items-center gap-x-6 gap-y-2 py-2 max-lg:py-4 lg:grid-cols-[13rem_minmax(0,1fr)_auto]"
      {...props}
    >
      <div className="flex items-center gap-1">
        <h2 id={titleId} className="text-body font-bold text-content">
          {title}
        </h2>
        {hint && <Hint about={title}>{hint}</Hint>}
      </div>
      <div className="min-w-0 text-body text-ink-muted">{state}</div>
      {action}
      {children && <div className="pb-3 lg:col-span-2 lg:col-start-2">{children}</div>}
    </section>
  );
}
