import { useId } from 'react';

import { Hint } from '../../../ui/Hint';

/** One question of a long form under its own title. */
export function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-4 border-t border-border-subtle pt-4 first:border-t-0 first:pt-0">
      <h3 className="flex items-center gap-1 text-lead font-bold text-content">
        <span id={id}>{title}</span>
        {hint && <Hint about={title}>{hint}</Hint>}
      </h3>
      {children}
    </section>
  );
}
