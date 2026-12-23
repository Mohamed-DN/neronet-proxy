import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { KeyRound, Network, Settings, ShieldCheck, type LucideIcon } from 'lucide-react';

import { ROUTES } from '../routes/paths';
import type { NavGroupKey } from '../routes/navModel';
import { cn } from '../ui';
import type { SignBarProps } from './SignBar';
import { useShellNav } from './useShellNav';

const GROUP_ICON: Record<NavGroupKey, LucideIcon> = {
  network: Network,
  access: KeyRound,
  security: ShieldCheck
};

const TAB =
  'flex h-14 w-full flex-col items-center justify-center gap-0.5 px-1 text-caption font-medium text-ink-muted transition-colors focus-visible:outline-focus';
const HERE = 'bg-signal font-bold text-on-signal';

/**
 * The task groups under the thumb on a phone, icon and word each. A tab goes to
 * the first page of its group; the other pages are the stops in the yellow band
 * at the top, so nothing opens over the page. What a role sees comes from
 * `routes/navModel.ts`. The bar clears the home indicator with the safe-area inset.
 */
export function BottomTabBar({
  features,
  nodeCount = 0,
  quarantinedCount = 0,
  highRiskCount = 0
}: Pick<SignBarProps, 'features' | 'nodeCount' | 'quarantinedCount' | 'highRiskCount'>) {
  const { t } = useTranslation('chrome');
  const { groups, showSettings, here } = useShellNav({ features, nodeCount, quarantinedCount, highRiskCount });

  return (
    <nav
      aria-label={t('nav.landmark')}
      data-bottom-tabs=""
      className="ground-enamel fixed inset-x-0 bottom-0 z-sticky bg-enamel pb-[env(safe-area-inset-bottom)]"
    >
      {/* eslint-disable-next-line jsx-a11y/no-redundant-roles */}
      <ul role="list" className="flex">
        {groups.map((group) => {
          const Icon = GROUP_ICON[group.key];
          const active = here?.group === group.key;
          return (
            <li key={group.key} className="min-w-0 flex-1">
              <Link
                to={ROUTES[group.items[0]!.id]}
                aria-current={active ? 'true' : undefined}
                className={cn(TAB, active && HERE)}
              >
                <Icon aria-hidden="true" className="h-5 w-5" />
                <span className="max-w-full truncate">{t(`nav.groups.${group.key}`)}</span>
              </Link>
            </li>
          );
        })}

        {showSettings && (
          <li className="min-w-0 flex-1">
            <Link
              to={ROUTES.settings}
              aria-current={here?.id === 'settings' ? 'page' : undefined}
              className={cn(TAB, here?.id === 'settings' && HERE)}
            >
              <Settings aria-hidden="true" className="h-5 w-5" />
              <span className="max-w-full truncate">{t('nav.items.settings')}</span>
            </Link>
          </li>
        )}
      </ul>
    </nav>
  );
}
