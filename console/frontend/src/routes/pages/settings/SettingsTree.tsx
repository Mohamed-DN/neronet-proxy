import { ArrowLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useAuth } from '../../../context/AuthContext';
import { effectiveRole } from '../../../services/roles';
import type { Organization } from '../../../services/types';
import { Card, Hint, StatusBadge, cn } from '../../../ui';
import { ROUTES } from '../../paths';
import { FOLDERS, mayHaveCard, SETTINGS_FOLDERS, settingsPath, type SettingsCard, type SettingsFolder } from './cards';
import { useStates } from './useStates';

function useFolders(): [SettingsFolder, SettingsCard[]][] {
  const role = effectiveRole(useAuth().user);
  return FOLDERS.map((folder) => [folder, SETTINGS_FOLDERS[folder].filter((card) => mayHaveCard(card, role))]);
}

/** Every folder with its entries, and how each one is set now. */
export function SettingsOverview({ organization }: { organization: Organization }) {
  const { t } = useTranslation(['settings', 'command']);
  const states = useStates(organization);
  return (
    <div className="-mb-6 gap-6 lg:columns-2">
      {useFolders().map(([folder, cards]) => (
        <Card key={folder} className="mb-6 break-inside-avoid pb-2 md:pb-3">
          <div className="flex items-center gap-1.5">
            <h2 id={`folder-${folder}`} className="text-title font-bold text-content">
              {t(`folders.${folder}.title`)}
            </h2>
            <Hint about={t(`folders.${folder}.title`)}>{t(`folders.${folder}.hint`)}</Hint>
          </div>
          <ul aria-labelledby={`folder-${folder}`} className="mt-2 divide-y divide-border">
            {cards.map((card) => {
              const state = states[card];
              return (
                <li key={card}>
                  <Link
                    to={settingsPath(card)}
                    className="-mx-2 flex min-h-14 items-center gap-3 rounded-control px-2 py-2.5 text-body hover:bg-surface-hover focus-visible:outline-focus"
                  >
                    <span className="min-w-0 flex-1 font-medium text-content">{t(`command:cards.${card}.title`)}</span>
                    {state &&
                      (state.warn ? (
                        <StatusBadge status="warning" label={state.text} />
                      ) : (
                        <span className="min-w-0 max-w-[50%] break-words text-end text-ink-muted">{state.text}</span>
                      ))}
                    <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-ink-muted" />
                  </Link>
                </li>
              );
            })}
          </ul>
        </Card>
      ))}
    </div>
  );
}

/** The way back to all the settings. */
export function AllSettings() {
  const { t } = useTranslation('settings');
  return (
    <Link
      to={ROUTES.settings}
      className="inline-flex min-h-9 items-center gap-2 rounded-control text-body font-medium text-ink hover:underline focus-visible:outline-focus max-xl:min-h-11"
    >
      <ArrowLeft aria-hidden="true" className="h-4 w-4" />
      {t('all')}
    </Link>
  );
}

/** The same folders beside an entry, as lines with a stop for each entry. */
export function SettingsTree({ here }: { here: SettingsCard }) {
  const { t } = useTranslation(['settings', 'command']);
  return (
    <nav aria-label={t('sections')} className="space-y-6">
      {useFolders().map(([folder, cards]) => (
        <div key={folder}>
          <p className="mb-2.5 text-caption font-semibold text-ink-muted">{t(`folders.${folder}.title`)}</p>
          <ol>
            {cards.map((card, index) => (
              <li key={card} className="relative pb-3.5 pl-8 last:pb-0">
                {index < cards.length - 1 && (
                  <span aria-hidden="true" className="absolute bottom-[-6px] left-[6px] top-2 w-1 bg-ink" />
                )}
                <span
                  aria-hidden="true"
                  className={cn(
                    'absolute left-0 top-[3px] h-4 w-4 rounded-pill border-[3.5px] border-ink',
                    card === here ? 'bg-signal' : 'bg-sheet'
                  )}
                />
                <Link
                  to={settingsPath(card)}
                  aria-current={card === here ? 'page' : undefined}
                  className={cn(
                    'block rounded-control text-body text-ink hover:underline focus-visible:outline-focus',
                    card === here ? 'font-bold' : 'font-medium'
                  )}
                >
                  {t(`command:cards.${card}.title`)}
                </Link>
              </li>
            ))}
          </ol>
        </div>
      ))}
    </nav>
  );
}
