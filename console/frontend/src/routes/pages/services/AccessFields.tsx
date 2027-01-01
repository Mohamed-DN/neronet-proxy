import { useTranslation } from 'react-i18next';

import { HERE, type Hours } from '../../../i18n/hours';
import type { AccessToGive } from '../../../services/queries/services';
import { FormField, Select } from '../../../ui';
import { HoursFields } from './HoursFields';
import { EVERYONE, WhoFields, type WhoFieldsProps } from './WhoFields';
import { LENGTHS, LENGTH_KEYS, type Length } from './serviceModel';

const ALWAYS = 'always';

/** The choices as the form holds them: everyone, or any number of a kind and an id. Nobody is an empty list. */
export interface AccessChoice {
  who: string[];
  length: Length | typeof ALWAYS;
  hours?: Hours | null;
}

export const NO_ACCESS: AccessChoice = { who: [], length: ALWAYS };

/** The hours as the server takes them; without any it is told nothing. */
export const hoursOf = (hours: Hours | null | undefined) => (hours ? { hours, time_zone: HERE } : {});

/** One access for each who was chosen, all with the same end and hours. */
export function accessOf({ who, length, hours }: AccessChoice): AccessToGive[] {
  const rest = { minutes: length === ALWAYS ? null : LENGTHS[length], ...hoursOf(hours) };
  return who.map((one) => {
    if (one === EVERYONE) return { subject: 'everyone', ...rest };
    const separator = one.indexOf(':');
    return { subject: one.slice(0, separator) as 'user' | 'device' | 'group', id: one.slice(separator + 1), ...rest };
  });
}

export interface AccessFieldsProps extends Omit<WhoFieldsProps, 'value' | 'onChange'> {
  value: AccessChoice;
  onChange: (value: AccessChoice) => void;
}

/** Who gets in, for how long, and when. */
export function AccessFields({ value, onChange, ...who }: AccessFieldsProps) {
  const { t } = useTranslation('services');
  return (
    <div className="space-y-4">
      <WhoFields {...who} value={value.who} onChange={(next) => onChange({ ...value, who: next })} />
      {value.who.length > 0 && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField label={t('access.howLong')} hint={t('access.howLongHint')} required>
            <Select
              value={value.length}
              onValueChange={(length) => length && onChange({ ...value, length: length as AccessChoice['length'] })}
              options={[
                ...LENGTH_KEYS.map((key) => ({ value: key, label: t(`length.${key}`) })),
                { value: ALWAYS, label: t('length.always') }
              ]}
            />
          </FormField>
          <HoursFields value={value.hours ?? null} onChange={(hours) => onChange({ ...value, hours })} />
        </div>
      )}
    </div>
  );
}
