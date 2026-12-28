import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { because } from '../../../services/because';
import { FormField, isAboutPassword, Select } from '../../../ui';
import { ALERTS_WHERE_PATH } from '../../paths';

/* What the dead man's switch of the server and a person's own have in common. */

export const DAY = 86_400;
const DAYS = [7, 14, 30, 90, 180, 365];

export const daysOf = (seconds?: number) => String(DAYS.find((count) => count * DAY === seconds) ?? 30);

export function EveryField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useTranslation('nuke');
  return (
    <FormField label={t('switch.every')}>
      <Select
        value={value}
        onValueChange={onChange}
        options={DAYS.map((count) => ({ value: String(count), label: t('switch.days', { count }) }))}
      />
    </FormField>
  );
}

export function Refused({ error }: { error: unknown }) {
  const { t } = useTranslation('nuke');
  if (!error || isAboutPassword(error)) return null;
  return (
    <p role="alert" className="text-body text-danger">
      {because(t('switch.failed'), error)}
    </p>
  );
}

/** That no warning will come before the deadline; `link` for those who may open the notification channels. */
export function Unheard({ link, children }: { link: boolean; children: string }) {
  const { t } = useTranslation('nuke');
  return (
    <p className="border-l-2 border-warning pl-3">
      {children}{' '}
      {link && (
        <Link to={ALERTS_WHERE_PATH} className="underline underline-offset-4 focus-visible:outline-focus">
          {t('switch.unheardAction')}
        </Link>
      )}
    </p>
  );
}
