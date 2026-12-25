import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { ROUTES } from '../routes/paths';
import type { NavGroupKey } from '../routes/navModel';
import type { Features } from '../services/types';
import { cn, useLayoutSize } from '../ui';
import { Logo } from '../ui/Logo';
import Header, { AccountMenu } from './Header';
import { ErasureStrip } from './ErasureStrip';
import { StatusLine } from './StatusLine';
import { StopLine } from './StopLine';
import { useShellNav } from './useShellNav';

export interface SignBarProps {
  features: Features;
  /** null while the list of devices has not arrived. */
  nodeCount?: number | null;
  reachableCount?: number;
  quarantinedCount?: number;
  waitingCount?: number;
  highRiskCount?: number;
  nukeArmed?: boolean;
  nukeScheduledAt?: string | null;
  onExecuteWipe?: () => void;
  onOpenEnrollModal?: () => void;
}

// The group you are in is a yellow plate that runs into the band below it: one sign, two parts.
const GROUP =
  'inline-flex h-full items-center px-3 text-body font-semibold text-ink transition-colors hover:bg-surface-hover focus-visible:outline-focus lg:px-4';
const HERE = 'bg-signal text-on-signal hover:bg-signal';

/**
 * The top of every console page, built like the sign over a platform: a
 * near-black enamel bar with the wordmark, the task groups, search and the
 * account, and under it a solid yellow band where the pages of the current group
 * are stops on a line and the page you are on is the filled one.
 *
 * It is one component for the three sizes. A phone keeps the groups in the bar
 * at the bottom (BottomTabBar.tsx) and scrolls the stops sideways. Only the enamel
 * bar sticks, with the reminder of an armed erasure; the band scrolls away with the page. What each role sees comes from
 * `routes/navModel.ts`; the server still refuses what it must.
 */
export default function SignBar({
  features,
  nodeCount = 0,
  reachableCount = 0,
  quarantinedCount = 0,
  waitingCount = 0,
  highRiskCount = 0,
  nukeArmed = false,
  nukeScheduledAt = null,
  onExecuteWipe,
  onOpenEnrollModal
}: SignBarProps) {
  const { t } = useTranslation('chrome');
  const size = useLayoutSize();
  const phone = size === 'phone';
  const { groups, showSettings, canSeeRisk, here, stops, counts, alerts } = useShellNav({
    features,
    nodeCount,
    quarantinedCount,
    highRiskCount
  });

  const status = (
    <StatusLine
      condensed={size !== 'desktop'}
      nodeCount={nodeCount}
      reachableCount={reachableCount}
      quarantinedCount={quarantinedCount}
      waitingCount={waitingCount}
      highRiskCount={highRiskCount}
      canSeeRisk={canSeeRisk}
    />
  );

  return (
    // `contents`, so that the enamel bar sticks to the page and not to this short element.
    <header className="contents" data-shell-size={size}>
      <div data-shell-topbar="" className="ground-enamel sticky top-0 z-sticky bg-enamel text-ink">
        <div
          className={cn(
            'mx-auto flex w-full max-w-[1360px] items-stretch',
            phone ? 'h-12 gap-3 px-4' : 'h-14 gap-3 px-5 lg:gap-8 lg:px-6'
          )}
        >
          <Link
            to={ROUTES.overview}
            aria-label={t('nav.home')}
            className="flex shrink-0 items-center rounded-control focus-visible:outline-focus"
          >
            <Logo wordmark size="md" ground="enamel" decorative />
          </Link>

          {!phone && (
            <nav aria-label={t('nav.landmark')} className="flex items-stretch">
              {groups.map((group) => (
                <Link
                  key={group.key}
                  to={ROUTES[group.items[0]!.id]}
                  aria-current={here?.group === group.key ? 'true' : undefined}
                  className={cn(GROUP, here?.group === group.key && HERE)}
                >
                  {t(`nav.groups.${group.key as NavGroupKey}`)}
                </Link>
              ))}
              {showSettings && (
                <Link
                  to={ROUTES.settings}
                  aria-current={here?.id === 'settings' ? 'page' : undefined}
                  className={cn(GROUP, here?.id === 'settings' && HERE)}
                >
                  {t('nav.items.settings')}
                </Link>
              )}
            </nav>
          )}

          <div className="ml-auto flex min-w-0 items-center">
            {phone ? <AccountMenu /> : <Header onOpenEnrollModal={onOpenEnrollModal} />}
          </div>
        </div>
        <ErasureStrip armed={nukeArmed} scheduledAt={nukeScheduledAt} onExecuteWipe={onExecuteWipe} />
      </div>

      <div className="ground-signal bg-signal text-ink">
        <div
          className={cn(
            'mx-auto flex w-full max-w-[1360px] items-center justify-between gap-6',
            phone ? 'px-4' : 'px-5 lg:px-6'
          )}
        >
          <StopLine stops={stops} hereId={here?.id ?? null} label={t('nav.stops')} counts={counts} alerts={alerts} />
          {!phone && status}
        </div>
      </div>
      {phone && <div className="border-b border-rule bg-plate px-4">{status}</div>}
    </header>
  );
}
