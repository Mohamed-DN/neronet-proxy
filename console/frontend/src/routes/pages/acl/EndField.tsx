import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { MeshNode } from '../../../services/types';
import { FormField, Input, Select } from '../../../ui';
import {
  ANY_CIDR,
  MESH_CIDR,
  deviceAt,
  deviceName,
  groupEnd,
  groupIdOf,
  pickableDevices,
  type NamedGroup
} from './ruleModel';

const OTHER = 'other';

export interface EndFieldProps {
  label: string;
  /** Empty until something is chosen. */
  value: string;
  onChange: (cidr: string) => void;
  nodes: readonly MeshNode[];
  groups?: readonly NamedGroup[];
  /** Offer "any address, the internet included": it makes sense only as a destination. */
  allowAny?: boolean;
  /** One address rather than a range: the ends of a packet, not of a rule. */
  single?: boolean;
}

/** One end of a rule: a device by its name, all of them, or an address typed by hand. */
export function EndField({
  label,
  value,
  onChange,
  nodes,
  groups = [],
  allowAny = false,
  single = false
}: EndFieldProps) {
  const { t } = useTranslation('acl');
  const devices = pickableDevices(nodes);
  // "Another address" stays chosen while it is being typed, also when it passes through a device's.
  const [typing, setTyping] = useState(false);
  const ranges = [
    ...(single ? [] : [{ value: MESH_CIDR, label: t('ends.allDevices') }]),
    ...(allowAny ? [{ value: ANY_CIDR, label: t('ends.anywhere') }] : []),
    ...groups.map((g) => ({ value: groupEnd(g.id), label: t('ends.group', { name: g.name }) }))
  ];
  const named = ranges.find((r) => r.value === value)?.value ?? deviceAt(value, devices)?.id;
  const choice = typing ? OTHER : (named ?? (value ? OTHER : ''));

  const choose = (next: string) => {
    // Radix reports an empty value when the list it holds changes under it: not a choice.
    if (!next) return;
    setTyping(next === OTHER);
    if (next === OTHER) return;
    const device = devices.find((n) => n.id === next);
    onChange(device ? `${device.overlay_ipv4}${single ? '' : '/32'}` : next);
  };

  return (
    <div className="space-y-2">
      <FormField label={label} required>
        <Select
          value={choice}
          onValueChange={choose}
          placeholder={t('ends.choose')}
          options={[
            ...ranges,
            ...devices.map((n) => ({ value: n.id, label: deviceName(n) })),
            { value: OTHER, label: t('ends.other') }
          ]}
        />
      </FormField>
      {choice === OTHER && (
        <FormField
          label={t('ends.address', { end: label })}
          hint={single ? t('ends.addressHintSingle') : t('ends.addressHint')}
          required
        >
          <Input
            mono
            value={groupIdOf(value) ? '' : value}
            onChange={(e) => {
              setTyping(true);
              onChange(e.target.value);
            }}
            placeholder={single ? '100.64.1.5' : '100.64.1.5/32'}
            required
          />
        </FormField>
      )}
    </div>
  );
}
