import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { formatDateTime } from '../../i18n/format';
import { useAlertsLog, type LoggedAlert } from '../../services/queries/alertsLog';
import { usePrivacy } from '../../services/queries/privacy';
import { EmptyState, ErrorState, Hint, PageHeader, Row, RowList, Skeleton } from '../../ui';
import { ALERTS_WHERE_PATH, nodePath, ROUTES } from '../paths';
import { settingsPath } from './settings/cards';

type Help = 'look' | 'answer' | 'decide';

const ERASE = `${ROUTES.nuke}?tab=countdown`;
/** Where each kind is dealt with, and what one does there. A device goes to its own page. Without an entry: nothing to do. */
const HELP: Record<string, [string, Help]> = {
  decoy: [ROUTES.decoys, 'look'],
  device: [ROUTES.nodes, 'decide'],
  request: [ROUTES.services, 'answer'],
  space: [ROUTES.services, 'answer'],
  'space-command': [ROUTES.services, 'look'],
  trouble: [ROUTES.services, 'look'],
  silent: [ROUTES.nodes, 'look'],
  storage: [ROUTES.overview, 'look'],
  'silent-storage': [ROUTES.overview, 'look'],
  'silent-files': [ROUTES.overview, 'look'],
  'server-disk': [ROUTES.overview, 'look'],
  'erase-soon': [ERASE, 'look'],
  'erase-set': [ERASE, 'look'],
  'erase-off': [ERASE, 'look'],
  certificate: [ROUTES.services, 'look'],
  page: [ROUTES.services, 'look'],
  'certificate-found': [ROUTES.services, 'look'],
  'lists-silent': [ROUTES.services, 'look'],
  'link-used': [ROUTES.services, 'look'],
  'key-ends': [settingsPath('programs'), 'look'],
  'key-needed': [settingsPath('programs'), 'look'],
  'plan-waits': [ROUTES.overview, 'look'],
  'keys-silent': [settingsPath('connection'), 'look'],
  'role-tests': [ROUTES.audit, 'look'],
  administrator: [ROUTES.users, 'look'],
  password: [ROUTES.account, 'look'],
  connected: [ROUTES.account, 'look'],
  passkey: [ROUTES.account, 'look'],
  commands: [ALERTS_WHERE_PATH, 'look'],
  confirm: [ROUTES.account, 'look'],
  'own-device': [ROUTES.me, 'look']
};

/** "25 Dec, 15:18 – 17:18": the day once when it is the same. */
function span(from: string | null, to: string | null) {
  const day = from?.replace(/[^ ]*$/, '');
  return `${from} – ${day && to?.startsWith(day) ? to.slice(day.length) : to}`;
}

function Alert({ alert }: { alert: LoggedAlert }) {
  const { t, i18n } = useTranslation('alerts');
  const at = (when?: string) => (when ? formatDateTime(i18n.language, when) : null);
  const kind = i18n.exists(`alerts:kinds.${alert.kind}`) ? alert.kind : 'other';
  const what = [t(`kinds.${kind}`), alert.name].filter(Boolean).join(': ');
  const title = (alert.count ?? 1) > 1 ? `${what} (${alert.count})` : what;
  const [place, help] = HELP[alert.kind] ?? [null, 'look'];
  const to = place && alert.target?.type === 'device' ? nodePath(alert.target.id) : place;
  return (
    <Row
      title={<span className="whitespace-normal">{title}</span>}
      meta={
        alert.ended_at
          ? span(at(alert.since), at(alert.ended_at))
          : alert.since && t('since', { date: at(alert.since) })
      }
      actions={
        to &&
        !alert.ended_at && (
          <Link
            to={to}
            aria-label={`${t(`help.${help}`)}: ${title}`}
            className="inline-flex min-h-9 items-center rounded-control border border-border-strong bg-surface-raised px-3 text-body font-medium text-content hover:bg-surface-hover focus-visible:outline-focus max-xl:min-h-11"
          >
            {t(`help.${help}`)}
          </Link>
        )
      }
    />
  );
}

/** What needs somebody now, with the one place where it is dealt with, and what did in the last days. */
export default function AlertsRoute() {
  const { t } = useTranslation(['alerts', 'settings']);
  const log = useAlertsLog(true, true);
  const pastOff = usePrivacy().data?.show_past === false;
  const id = useId();

  const list = (part: 'now' | 'past', alerts: LoggedAlert[]) => (
    <section aria-labelledby={`${id}-${part}`} className="space-y-3">
      <h2 id={`${id}-${part}`} className="flex items-center gap-1.5 text-heading font-bold text-content">
        {t(part)}
        {part === 'past' && pastOff && <Hint about={t(part)}>{t('pastOff')}</Hint>}
      </h2>
      {alerts.length === 0 ? (
        <p className="text-body text-muted">{t(`none.${part}`)}</p>
      ) : (
        <RowList label={t(part)}>
          {alerts.map((alert) => (
            <Alert key={`${alert.kind} ${alert.since} ${alert.target?.id ?? ''}`} alert={alert} />
          ))}
        </RowList>
      )}
    </section>
  );

  return (
    <div className="max-w-[56rem] space-y-8">
      <PageHeader
        title={t('title')}
        actions={
          <Link to={ALERTS_WHERE_PATH} className="text-body text-ink underline focus-visible:outline-focus">
            {t('where')}
          </Link>
        }
      />
      {log.data ? (
        <>
          {list('now', log.data.now)}
          {list('past', log.data.past)}
        </>
      ) : log.error?.status === 403 ? (
        <EmptyState title={t('none.here')} hint={t('settings:alerts.notMember')} />
      ) : log.error ? (
        <ErrorState title={t('failed')} error={log.error} onRetry={() => void log.refetch()} />
      ) : (
        <Skeleton lines={5} />
      )}
    </div>
  );
}
