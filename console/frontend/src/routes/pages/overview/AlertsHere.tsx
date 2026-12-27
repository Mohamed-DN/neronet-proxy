import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { QrCode } from '../../../devices/QrCode';
import { useAlerts, useTurnOnAlerts } from '../../../services/queries/alerts';
import { Button, Dialog, Hint, useLayoutSize } from '../../../ui';
import { settingsPath } from '../settings/cards';
import { whyNot } from '../AlertsCard';

/** Alerts turned on where one is told that they reach nobody: in this browser, or on the phone that is always at hand. */
export function AlertsHere() {
  const { t, i18n } = useTranslation(['overview', 'settings']);
  const { data } = useAlerts();
  const turnOn = useTurnOnAlerts();
  const size = useLayoutSize();
  const [phone, setPhone] = useState(false);
  if (!data?.public_key || !data.may_turn_on) return null;
  const { support, here } = data;
  const address = `${window.location.origin}${settingsPath('alerts')}`;
  return (
    <>
      <div className="mt-1.5 flex flex-wrap items-center gap-3">
        {!here && support === 'ready' && (
          <Button
            size="sm"
            loading={turnOn.isPending}
            onClick={() => turnOn.mutate({ publicKey: data.public_key, language: i18n.language })}
          >
            {t('settings:alerts.turnOn')}
          </Button>
        )}
        {!here && support !== 'ready' && (
          <span className="flex items-center gap-1">
            {t(`settings:alerts.short.${support}`)}
            <Hint about={t(`settings:alerts.short.${support}`)}>{t(`settings:alerts.${support}`)}</Hint>
          </span>
        )}
        {size !== 'phone' && (
          <Button size="sm" variant="secondary" onClick={() => setPhone(true)}>
            {t('care.onPhone')}
          </Button>
        )}
      </div>
      {turnOn.isError && (
        <p role="alert" className="mt-1.5 text-danger">
          {whyNot(t, turnOn.error)}
        </p>
      )}
      {phone && (
        <Dialog open onOpenChange={setPhone} title={t('care.phoneTitle')}>
          <div className="space-y-4 text-body text-content">
            <QrCode value={address} label={t('care.phoneCode', { address })} size={208} />
            <ol className="list-decimal space-y-1.5 pl-5">
              <li>{t('care.phoneScan')}</li>
              <li>{t('care.phoneApple')}</li>
              <li>{t('care.phoneTurnOn')}</li>
            </ol>
          </div>
        </Dialog>
      )}
    </>
  );
}
