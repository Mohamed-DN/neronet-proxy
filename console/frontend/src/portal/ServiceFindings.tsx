import { Check, CircleHelp, LoaderCircle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { formatRelativeTime } from '../i18n/format';
import type { Findings } from '../services/queries/serviceCheck';

const ICONS = {
  good: { icon: Check, tone: 'text-success' },
  bad: { icon: X, tone: 'text-danger' },
  unknown: { icon: CircleHelp, tone: 'text-muted' },
  busy: { icon: LoaderCircle, tone: 'text-muted animate-spin motion-reduce:animate-none' }
};
type State = keyof typeof ICONS;

const DEVICE: Record<Findings['device'], State> = { connected: 'good', away: 'bad', unknown: 'unknown' };
const PROGRAM: Record<Findings['program'], State> = {
  asked: 'busy',
  answers: 'good',
  silent: 'bad',
  unknown: 'unknown'
};

/** What was found, one line each, in the words of whoever could not open it or, with `who`, of who helps them. */
export function ServiceFindings({ found, who }: { found: Findings; who?: string }) {
  const { t, i18n } = useTranslation('services');
  const { name, on, since, held } = found.computer;
  const person = who ? { context: 'theirs', who } : {};
  const lines: Array<[string, State, string]> = [
    ['device', DEVICE[found.device], t(`check.device.${found.device}`, person)],
    ['allowed', found.allowed ? 'good' : 'bad', t(found.allowed ? 'check.allowed' : 'check.closed', person)],
    [
      'computer',
      on ? 'good' : 'bad',
      on
        ? t('check.on', { name })
        : held
          ? t('check.held', { name })
          : since
            ? t('check.offSince', { name, ago: formatRelativeTime(i18n.language, since) })
            : t('check.off', { name })
    ],
    // Of a computer that is off nothing more is to be said.
    ...(on
      ? [['program', PROGRAM[found.program], t(`check.program.${found.program}`, { name })] as [string, State, string]]
      : [])
  ];
  return (
    <ul className="space-y-2">
      {lines.map(([key, state, text]) => {
        const { icon: Icon, tone } = ICONS[state];
        return (
          <li key={key} className="flex items-start gap-2 text-body text-content">
            <Icon aria-hidden="true" className={`mt-0.5 h-5 w-5 shrink-0 ${tone}`} />
            <span className="min-w-0 break-words">{text}</span>
          </li>
        );
      })}
    </ul>
  );
}

export const allWell = (f: Findings) =>
  f.device === 'connected' && f.allowed && f.computer.on && f.program === 'answers';
