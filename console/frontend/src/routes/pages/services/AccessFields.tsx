import { useTranslation } from 'react-i18next';

import type { AccessToGive } from '../../../services/queries/services';
import { useGroups } from '../../../services/queries/groups';
import type { MeshNode } from '../../../services/types';
import type { Person } from '../../../services/queries/members';
import { FormField, Select } from '../../../ui';
import { deviceName, pickableDevices } from '../acl/ruleModel';
import { LENGTHS, LENGTH_KEYS, type Length } from './serviceModel';

const NOBODY = 'nobody';
const EVERYONE = 'everyone';
const ALWAYS = 'always';

/** The two choices as the form holds them: `who` is nobody, everyone, or a kind and an id. */
export interface AccessChoice {
  who: string;
  length: Length | typeof ALWAYS;
}

export const NO_ACCESS: AccessChoice = { who: NOBODY, length: ALWAYS };

export function accessOf({ who, length }: AccessChoice): AccessToGive | null {
  const minutes = length === ALWAYS ? null : LENGTHS[length];
  if (who === NOBODY || !who) return null;
  if (who === EVERYONE) return { subject: 'everyone', minutes };
  const separator = who.indexOf(':');
  return { subject: who.slice(0, separator) as 'user' | 'device' | 'group', id: who.slice(separator + 1), minutes };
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

/** Who gets in, and for how long. */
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
    </div>
  );
}
