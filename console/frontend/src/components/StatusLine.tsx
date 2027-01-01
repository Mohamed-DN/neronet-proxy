import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { ArrowDownLeft, ArrowUpRight } from 'lucide-react';

import { useAuth } from '../context/AuthContext';
import { formatNumber, mibToMb } from '../i18n/format';
import { ROUTES } from '../routes/paths';
import { useStatsOverview } from '../services/queries';
import { useDecoys } from '../services/queries/decoys';
import { useOpenRequests } from '../services/queries/openRequests';
import { useServices } from '../services/queries/services';
import { mayDecideAccess } from '../services/roles';
import { StationSymbol, cn } from '../ui';

export interface StatusLineProps {
  /** null while the list of devices has not arrived. */
  nodeCount: number | null;
  /** null while nobody can say. */
  reachableCount: number | null;
  quarantinedCount: number;
  /** Devices an administrator still has to let in. */
  waitingCount: number;
  highRiskCount: number;
  /** Whether this role may open the risk page; the link is left out when it may not. */
  canSeeRisk: boolean;
  /**
   * One sentence for a phone: how many devices are in service, and a link only
   * when something needs attention. The throughput readings and the "none
   * blocked" filler are left out.
   */
  condensed?: boolean;
}

function Throughput() {
  const { t, i18n } = useTranslation('chrome');
  // The rate is null until the collector has two samples to derive it from. The line then leaves the
  // readings out: the overview says what is not measured, and a warning on every page would be noise.
  const overview = useStatsOverview();
  const stats = overview.status === 'success' ? overview.data : null;
  const rx = stats?.total_bandwidth_rx_mb_s;
  const tx = stats?.total_bandwidth_tx_mb_s;
  if (typeof rx !== 'number' || typeof tx !== 'number') return null;
  const rate = (mib: number) => `${formatNumber(i18n.language, mibToMb(mib), { maximumFractionDigits: 2 })} MB/s`;

  return (
    <span aria-label={t('header.throughput')} role="group" className="hidden items-center gap-3 tabular-nums xl:flex">
      <span className="flex items-center gap-1">
        <ArrowDownLeft aria-hidden="true" className="h-3.5 w-3.5" />
        <span className="sr-only">{t('header.rx')}: </span>
        {rate(rx)}
      </span>
      <span className="flex items-center gap-1">
        <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5" />
        <span className="sr-only">{t('header.tx')}: </span>
        {rate(tx)}
      </span>
    </span>
  );
}

/** Somebody is waiting to be let into a service: shown to whoever can answer. */
function ServiceRequestsWaiting() {
  const { t } = useTranslation('chrome');
  const mayDecide = mayDecideAccess(useAuth().user);
  const { data = [] } = useServices(mayDecide);
  const { data: open = [] } = useOpenRequests(mayDecide);
  const count = mayDecide ? data.reduce((sum, service) => sum + service.requests.length, open.length) : 0;
  if (count === 0) return null;
  return (
    <Link
      to={ROUTES.services}
      className="rounded-control font-medium underline underline-offset-2 focus-visible:outline-focus max-xl:-my-1.5 max-xl:py-1.5"
    >
      {t('status.requests', { count })}
    </Link>
  );
}

/** Devices that tried to use a decoy and that nobody has looked at yet. */
function DecoysTouched() {
  const { t } = useTranslation('chrome');
  const mayDecide = mayDecideAccess(useAuth().user);
  const { data } = useDecoys(mayDecide);
  const open = mayDecide ? (data?.touches ?? []).filter((touch) => touch.spoke > 0 && !touch.reviewed_at) : [];
  const count = new Set(open.map((touch) => touch.source_node_id ?? touch.source_address)).size;
  if (count === 0) return null;
  return (
    <Link
      to={ROUTES.decoys}
      className="flex items-center gap-1.5 rounded-control font-medium underline underline-offset-2 focus-visible:outline-focus max-xl:-my-1.5 max-xl:py-1.5"
    >
      <StationSymbol kind="interrupted" size={14} />
      {t('status.decoys', { count })}
    </Link>
  );
}

/**
 * The line under the bars that says in words how the network is doing: the same
 * statuses the map draws as stations.
 */
export function StatusLine({
  nodeCount,
  reachableCount,
  quarantinedCount,
  waitingCount,
  highRiskCount,
  canSeeRisk,
  condensed = false
}: StatusLineProps) {
  const { t } = useTranslation('chrome');

  return (
    <div
      role="group"
      aria-label={t('status.label')}
      className={cn(
        'flex flex-wrap items-center gap-x-4 gap-y-1 max-xl:gap-y-3 text-caption font-medium text-ink',
        condensed ? 'min-h-9 py-2' : 'shrink-0 justify-end'
      )}
    >
      <span className="flex items-center gap-1.5 ">
        <StationSymbol kind="service" size={14} />
        {nodeCount === 0
          ? t('status.noDevices')
          : t('status.inService', {
              reachable: nodeCount === null ? '—' : (reachableCount ?? '—'),
              total: nodeCount ?? '—'
            })}
      </span>

      <DecoysTouched />
      <ServiceRequestsWaiting />

      {waitingCount > 0 && (
        <Link
          to={ROUTES.nodes}
          className="flex items-center gap-1.5 rounded-control font-medium underline underline-offset-2 focus-visible:outline-focus max-xl:-my-1.5 max-xl:py-1.5"
        >
          <StationSymbol kind="interrupted" size={14} />
          {t(condensed ? 'status.waitingShort' : 'status.waiting', { count: waitingCount })}
        </Link>
      )}

      {quarantinedCount > 0 ? (
        <Link
          to={ROUTES.nodes}
          className="flex items-center gap-1.5 rounded-control font-medium underline underline-offset-2 focus-visible:outline-focus max-xl:-my-1.5 max-xl:py-1.5"
        >
          <StationSymbol kind="blocked" size={14} />
          {t(condensed ? 'status.blockedShort' : 'status.blocked', { count: quarantinedCount })}
        </Link>
      ) : (
        !condensed && nodeCount !== null && <span className="hidden 2xl:inline">{t('status.noneBlocked')}</span>
      )}

      {highRiskCount > 0 && canSeeRisk && !(condensed && quarantinedCount + waitingCount > 0) && (
        <Link
          to={ROUTES.risk}
          className="rounded-control font-medium underline underline-offset-2 focus-visible:outline-focus max-xl:-my-1.5 max-xl:py-1.5"
        >
          {t('status.highRisk', { count: highRiskCount })}
        </Link>
      )}

      {!condensed && <Throughput />}
    </div>
  );
}
