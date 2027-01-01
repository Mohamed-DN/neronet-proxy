import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { formatDate } from '../../i18n/format';
import { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import {
  useAlerts,
  useTryAlert,
  useTurnOffAlerts,
  useTurnOnAlerts,
  type AlertBrowser
} from '../../services/queries/alerts';
import { Button, Card, CardHeader } from '../../ui';
import { Hint } from '../../ui/Hint';

/** Why alerts could not be turned on, in the words of the settings. */
export const whyNot = (t: TFunction<['settings'] | ['overview', 'settings']>, error: Error) => {
  if (error.name === 'NotAllowedError') return t('settings:alerts.refused');
  if (error instanceof ApiError && error.code === 'not_a_member') return t('settings:alerts.notMember');
  return because(t('settings:alerts.turnOnFailed'), error);
};

/**
 * Told on this phone or computer, also when the console is closed (ADR 0056). Everybody has their own list. With
 * `leftOver` it is there only for somebody who may hear nothing more and has a browser to remove.
 */
export function AlertsCard({ leftOver = false }: { leftOver?: boolean }) {
  const { t, i18n } = useTranslation(['settings']);
  const { data } = useAlerts();
  const turnOn = useTurnOnAlerts();
  const turnOff = useTurnOffAlerts();
  const trial = useTryAlert();
  // An older control plane has none.
  if (!data?.public_key) return null;
  const { here, others, support, may_turn_on: mayTurnOn } = data;
  if (mayTurnOn === leftOver || (leftOver && !here && others.length === 0)) return null;

  const off = (browser: AlertBrowser) => (
    <Button
      variant="secondary"
      size="sm"
      aria-label={t(browser === here ? 'alerts.offFor' : 'alerts.removeFor', { name: browser.label })}
      loading={turnOff.isPending && turnOff.variables.id === browser.id}
      onClick={() => turnOff.mutate({ id: browser.id, here: browser === here })}
    >
      {t(browser === here ? 'alerts.off' : 'alerts.remove')}
    </Button>
  );
  const refusal =
    (turnOn.isError && whyNot(t, turnOn.error)) ||
    (turnOff.isError && because(t('alerts.failed'), turnOff.error)) ||
    ((trial.isError || (trial.data && trial.data.outcome !== 'sent')) && t('alerts.trialFailed'));

  return (
    <Card>
      <CardHeader
        as="h2"
        title={t('alerts.title')}
        hint={
          <>
            <span className="block">{t('alerts.description')}</span>
            <span className="mt-1.5 block">{t('alerts.privacy')}</span>
          </>
        }
        description={leftOver ? t('alerts.leftOver') : undefined}
      />
      <div className="space-y-4 text-body">
        {here ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="mr-auto text-content">{t('alerts.on')}</p>
            {!leftOver && (
              <Button
                variant="secondary"
                size="sm"
                loading={trial.isPending}
                onClick={() => {
                  turnOff.reset();
                  trial.mutate(here.id);
                }}
              >
                {t('alerts.trial')}
              </Button>
            )}
            {off(here)}
          </div>
        ) : leftOver ? null : support === 'ready' ? (
          <Button
            variant="primary"
            loading={turnOn.isPending}
            onClick={() => {
              trial.reset();
              turnOn.mutate({ publicKey: data.public_key, language: i18n.language });
            }}
          >
            {t('alerts.turnOn')}
          </Button>
        ) : (
          <p className="flex items-center gap-1 text-content">
            {t(`alerts.short.${support}`)}
            <Hint about={t(`alerts.short.${support}`)}>{t(`alerts.${support}`)}</Hint>
          </p>
        )}
        {refusal ? (
          <p role="alert" className="text-danger">
            {refusal}
          </p>
        ) : (
          trial.data && (
            <p role="status" className="text-content">
              {t('alerts.trialSent')}
            </p>
          )
        )}
        {others.length > 0 && (
          <div>
            <p className="font-medium text-content">{t('alerts.others')}</p>
            <ul>
              {others.map((browser) => (
                <li key={browser.id} className="flex items-center gap-3 py-2">
                  <div className="mr-auto min-w-0">
                    <p className="text-content">{browser.label}</p>
                    <p className="text-caption text-ink-muted">
                      {browser.failed_at
                        ? t('alerts.lastFailed')
                        : t('alerts.since', { date: formatDate(i18n.language, browser.created_at) })}
                    </p>
                  </div>
                  {off(browser)}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Card>
  );
}
