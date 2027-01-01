import { useTranslation } from 'react-i18next';

import { formatRelativeTime } from '../../../i18n/format';

export interface RequestRowProps {
  /** What is asked for, in a word: the same place in every row. */
  kind: React.ReactNode;
  words: string;
  when?: string;
  reason?: string | null;
  note?: React.ReactNode;
  actions?: React.ReactNode;
  /** Under the row, as wide as its words: what has to be filled in before the answer. */
  children?: React.ReactNode;
}

/** One request on one row. */
export function RequestRow({ kind, words, when, reason, note, actions, children }: RequestRowProps) {
  const { i18n } = useTranslation();
  return (
    <li className="grid min-h-14 items-center gap-x-6 gap-y-2 py-2 max-lg:py-4 lg:grid-cols-[9rem_minmax(0,1fr)_auto]">
      <p className="flex items-center gap-1 text-caption text-ink-muted">{kind}</p>
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-x-3 text-caption text-ink-muted">
          <span className="min-w-0 break-words text-body text-content">{words}</span>
          {when && <span>{formatRelativeTime(i18n.language, when)}</span>}
          {note}
        </p>
        {reason && (
          <p className="break-words text-body text-ink-muted">
            «<bdi>{reason}</bdi>»
          </p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 lg:justify-end">{actions}</div>}
      {children && <div className="pb-2 lg:col-span-2 lg:col-start-2">{children}</div>}
    </li>
  );
}
