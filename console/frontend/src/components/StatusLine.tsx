import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { ArrowDownLeft, ArrowUpRight, Skull } from 'lucide-react';

import { useAuth } from '../context/AuthContext';
import { ROUTES } from '../routes/paths';
import { useStatsOverview } from '../services/queries';
import { useDecoys } from '../services/queries/decoys';
import { useServices } from '../services/queries/services';
import { mayDecideAccess } from '../services/roles';
import { StationSymbol, cn } from '../ui';

function useCountdown(armed: boolean, scheduledAt: string | null): string {
  const { t } = useTranslation('chrome');
  const [remaining, setRemaining] = useState('');

  useEffect(() => {
    if (!armed && !scheduledAt) return;

    const update = () => {
      if (scheduledAt) {
        const diff = new Date(scheduledAt).getTime() - Date.now();
        if (diff <= 0) {
          setRemaining(t('status.triggered'));
        } else {
          const hours = Math.floor(diff / (1000 * 60 * 60));
          const mins = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
          const secs = Math.floor((diff % (1000 * 60)) / 1000);
          setRemaining(
            `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
          );
        }
      } else if (armed) {
        setRemaining(t('status.erasureArmedInstant'));
      }
    };

    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [armed, scheduledAt, t]);

  return remaining;
}

export interface StatusLineProps {
  nodeCount: number;
  reachableCount: number;
  quarantinedCount: number;
  /** Devices an administrator still has to let in. */
  waitingCount: number;
  highRiskCount: number;
  /** Whether this role may open the risk page; the link is left out when it may not. */
  canSeeRisk: boolean;
  nukeArmed: boolean;
  nukeScheduledAt: string | null;
  onExecuteWipe?: () => void;
  /**
   * One sentence for a phone: how many devices are in service, and a link only
   * when something needs attention. The throughput readings and the "none
   * blocked" filler are left out.
   */
  condensed?: boolean;
}

function Throughput() {
  const { t } = useTranslation('chrome');
  // The rate is null until the collector has two samples to derive it from. The line then leaves the
  // readings out: the overview says what is not measured, and a warning on every page would be noise.
  const overview = useStatsOverview();
  const stats = overview.status === 'success' ? overview.data : null;
  const rx = stats?.total_bandwidth_rx_mb_s;
  const tx = stats?.total_bandwidth_tx_mb_s;
  if (typeof rx !== 'number' || typeof tx !== 'number') return null;

  return (
    <span aria-label={t('header.throughput')} role="group" className="hidden items-center gap-3 tabular-nums xl:flex">
      <span className="flex items-center gap-1">
        <ArrowDownLeft aria-hidden="true" className="h-3.5 w-3.5" />
        <span className="sr-only">{t('header.rx')}: </span>
        {rx} MiB/s
      </span>
      <span className="flex items-center gap-1">
        <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5" />
        <span className="sr-only">{t('header.tx')}: </span>
        {tx} MiB/s
      </span>
    </span>
  );
}

/** Somebody is waiting to be let into a service: shown to whoever can answer. */
function ServiceRequestsWaiting() {
  const { t } = useTranslation('chrome');
  const mayDecide = mayDecideAccess(useAuth().user);
  const { data = [] } = useServices(mayDecide);
  const count = mayDecide ? data.reduce((sum, service) => sum + service.requests.length, 0) : 0;
  if (count === 0) return null;
  return (
    <Link
      to={ROUTES.services}
      className="rounded-control font-medium underline underline-offset-2 focus-visible:outline-focus max-xl:-my-3.5 max-xl:py-3.5"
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
      className="flex items-center gap-1.5 rounded-control font-medium underline underline-offset-2 focus-visible:outline-focus max-xl:-my-3.5 max-xl:py-3.5"
    >
      <StationSymbol kind="interrupted" size={14} />
      {t('status.decoys', { count })}
    </Link>
  );
}

/**
 * The line under the bars that says in words how the network is doing: the same
 * statuses the map draws as stations. The armed-erasure reminder lives here so it
 * is on every page at every size.
 */
export function StatusLine({
  nodeCount,
  reachableCount,
  quarantinedCount,
  waitingCount,
  highRiskCount,
  canSeeRisk,
  nukeArmed,
  nukeScheduledAt,
  onExecuteWipe,
  condensed = false
}: StatusLineProps) {
  const { t } = useTranslation('chrome');
  const remaining = useCountdown(nukeArmed, nukeScheduledAt);
  const armed = nukeArmed || Boolean(nukeScheduledAt);

  return (
    <div
      role="group"
      aria-label={t('status.label')}
      className={cn(
        'flex flex-wrap items-center gap-x-4 gap-y-1 text-caption font-medium text-ink',
        condensed ? 'min-h-9 py-1' : 'shrink-0 justify-end'
      )}
    >
      {armed && (
        <span className="flex items-center gap-2 rounded-control border border-danger bg-danger/10 py-0.5 pl-2 pr-0.5 text-danger">
          <Skull aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          <span className="font-semibold">{t('status.erasureArmed')}</span>
          <span className="tabular-nums">{remaining}</span>
          <button
            type="button"
            onClick={onExecuteWipe}
            className="rounded-control bg-danger px-2 py-0.5 font-semibold text-danger-contrast transition-colors hover:bg-danger-strong focus-visible:outline-focus max-xl:min-h-11"
          >
            {t('status.eraseNow')}
          </button>
        </span>
      )}

      <span className="flex items-center gap-1.5 ">
        <StationSymbol kind="service" size={14} />
        {nodeCount === 0
          ? t('status.noDevices')
          : t('status.inService', { reachable: reachableCount, total: nodeCount })}
      </span>

      <DecoysTouched />
      <ServiceRequestsWaiting />

      {waitingCount > 0 && (
        <Link
          to={ROUTES.nodes}
          className="flex items-center gap-1.5 rounded-control font-medium underline underline-offset-2 focus-visible:outline-focus max-xl:-my-3.5 max-xl:py-3.5"
        >
          <StationSymbol kind="interrupted" size={14} />
          {t(condensed ? 'status.waitingShort' : 'status.waiting', { count: waitingCount })}
        </Link>
      )}

      {quarantinedCount > 0 ? (
        <Link
          to={ROUTES.nodes}
          className="flex items-center gap-1.5 rounded-control font-medium underline underline-offset-2 focus-visible:outline-focus max-xl:-my-3.5 max-xl:py-3.5"
        >
          <StationSymbol kind="blocked" size={14} />
          {t(condensed ? 'status.blockedShort' : 'status.blocked', { count: quarantinedCount })}
        </Link>
      ) : (
        !condensed && <span className="hidden 2xl:inline">{t('status.noneBlocked')}</span>
      )}

      {highRiskCount > 0 && canSeeRisk && !(condensed && quarantinedCount + waitingCount > 0) && (
        <Link
          to={ROUTES.risk}
          className="rounded-control font-medium underline underline-offset-2 focus-visible:outline-focus max-xl:-my-3.5 max-xl:py-3.5"
        >
          {t('status.highRisk', { count: highRiskCount })}
        </Link>
      )}

      {!condensed && <Throughput />}
    </div>
  );
}
