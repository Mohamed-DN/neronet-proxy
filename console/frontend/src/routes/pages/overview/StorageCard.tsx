import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { formatRelativeTime } from '../../../i18n/format';
import { useStorageServers, type StorageProblem } from '../../../services/queries/storage';
import { Card, CardHeader, StatusBadge, type Status } from '../../../ui';
import { nodePath, ROUTES } from '../../paths';

const STATUS: Record<string, Status> = { urgent: 'critical', warning: 'warning', notice: 'unknown' };
const STATE = { silent: 'critical', stopped: 'unknown', unheard: 'not-measured' } as const;
/** A severity of a newer storage server counts as a warning, as it does for the alerts. */
const severityOf = (problem: StorageProblem) =>
  Object.hasOwn(STATUS, problem.severity) ? problem.severity : 'warning';
const ORDER = Object.keys(STATUS);

/** One line for each kind of problem: the same one on three datasets is said once, with how many and since when. */
function byKind(open: readonly StorageProblem[]) {
  const kinds = new Map<string, StorageProblem & { count: number }>();
  for (const problem of open) {
    const known = kinds.get(problem.code);
    kinds.set(problem.code, {
      ...problem,
      severity: severityOf(problem),
      since: Math.min(problem.since, known?.since ?? Infinity),
      count: (known?.count ?? 0) + 1
    });
  }
  return [...kinds.values()].sort(
    (a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity) || a.since - b.since || a.code.localeCompare(b.code)
  );
}

/** How the storage servers of the network are (ADR 0059). Absent until one has said something. */
export function StorageCard() {
  const { t, i18n } = useTranslation('overview');
  const { data: servers } = useStorageServers();
  if (!servers?.length) return null;

  const ago = (time: string | number) =>
    formatRelativeTime(i18n.language, typeof time === 'number' ? time * 1000 : time) ?? '';

  return (
    <Card role="region" aria-labelledby="overview-storage-title">
      <CardHeader as="h2" id="overview-storage-title" title={t('storage.title')} />
      <ul className="space-y-5">
        {servers.map((server) => (
          <li key={`${server.node_id ?? server.provider_id}/${server.server}`}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body">
              <Link
                to={server.node_id ? nodePath(server.node_id) : ROUTES.services}
                className="font-medium text-ink underline underline-offset-4 focus-visible:outline-focus"
              >
                {server.device_name}
              </Link>
              {server.state !== 'heard' ? (
                <StatusBadge status={STATE[server.state]} label={t(`storage.${server.state}`)} />
              ) : (
                server.open.length === 0 && <StatusBadge status="ok" label={t('storage.fine')} />
              )}
            </div>
            {server.state !== 'heard' && (
              <p className="mt-1 max-w-[70ch] text-body text-ink">
                {t(`storage.${server.state}Body`, { ago: ago(server.heard_at) })}
              </p>
            )}
            {server.open.length > 0 && (
              <ul className="mt-2 space-y-3">
                {byKind(server.open).map((problem) => (
                  <li key={problem.code} className="text-body">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <StatusBadge
                        status={STATUS[problem.severity]!}
                        label={t(`storage.severity.${problem.severity}`)}
                      />
                      <span className="font-medium text-ink">
                        {t([`storage.codes.${problem.code}.title`, 'storage.codes.other.title'])}
                        {problem.count > 1 && ` (${problem.count})`}
                      </span>
                      <span className="text-caption text-ink-muted">{ago(problem.since)}</span>
                    </div>
                    <p className="mt-1 max-w-[70ch] text-ink-muted">
                      {t([`storage.codes.${problem.code}.body`, 'storage.codes.other.body'], { code: problem.code })}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}
