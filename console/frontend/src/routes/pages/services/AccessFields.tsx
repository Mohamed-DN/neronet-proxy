import { useTranslation } from 'react-i18next';

import { HERE, type Hours } from '../../../i18n/hours';
import type { AccessToGive } from '../../../services/queries/services';
import { useGroups } from '../../../services/queries/groups';
import type { MeshNode } from '../../../services/types';
import type { Person } from '../../../services/queries/members';
import { FormField, Select } from '../../../ui';
import { deviceName, pickableDevices } from '../acl/ruleModel';
import { HoursFields } from './HoursFields';
import { LENGTHS, LENGTH_KEYS, type Length } from './serviceModel';

const NOBODY = 'nobody';
const EVERYONE = 'everyone';
const ALWAYS = 'always';

/** The choices as the form holds them: `who` is nobody, everyone, or a kind and an id. */
export interface AccessChoice {
  who: string;
  length: Length | typeof ALWAYS;
  hours?: Hours | null;
}

export const NO_ACCESS: AccessChoice = { who: NOBODY, length: ALWAYS };

/** The hours as the server takes them; without any it is told nothing. */
export const hoursOf = (hours: Hours | null | undefined) => (hours ? { hours, time_zone: HERE } : {});

export function accessOf({ who, length, hours }: AccessChoice): AccessToGive | null {
  const rest = { minutes: length === ALWAYS ? null : LENGTHS[length], ...hoursOf(hours) };
  if (who === NOBODY || !who) return null;
  if (who === EVERYONE) return { subject: 'everyone', ...rest };
  const separator = who.indexOf(':');
  return { subject: who.slice(0, separator) as 'user' | 'device' | 'group', id: who.slice(separator + 1), ...rest };
}

export interface AccessFieldsProps {
  value: AccessChoice;
  onChange: (value: AccessChoice) => void;
  people: readonly Person[];
  nodes: readonly MeshNode[];
  /** The device the service runs on: it needs no access to itself. */
  host: string;
  /** Offer "nobody for now": only while the service is being added. */
  allowNobody?: boolean;
}

/** Who gets in, for how long, and when. */
export function AccessFields({ value, onChange, people, nodes, host, allowNobody = false }: AccessFieldsProps) {
  const { t } = useTranslation('services');
  const { data: groups = [] } = useGroups();
  const byName = [...people].sort((a, b) => a.username.localeCompare(b.username));
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <FormField label={t('access.who')} hint={t('access.whoHint')} required>
        <Select
          value={value.who || undefined}
          // Radix reports an empty value when the list it holds changes under it: not a choice.
          onValueChange={(who) => who && onChange({ ...value, who })}
          placeholder={t('access.choose')}
          options={[
            ...(allowNobody ? [{ value: NOBODY, label: t('access.nobody') }] : []),
            { value: EVERYONE, label: t('access.everyone') },
            ...groups.map((g) => ({ value: `group:${g.id}`, label: t('access.group', { name: g.name }) })),
            ...byName.map((p) => ({ value: `user:${p.id}`, label: t('access.person', { name: p.username }) })),
            ...pickableDevices(nodes)
              .filter((n) => n.id !== host)
              .map((n) => ({ value: `device:${n.id}`, label: t('access.device', { name: deviceName(n) }) }))
          ]}
        />
      </FormField>
      {value.who !== NOBODY && (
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
      )}
      {value.who !== NOBODY && (
        <HoursFields value={value.hours ?? null} onChange={(hours) => onChange({ ...value, hours })} />
      )}
    </div>
  );
}
