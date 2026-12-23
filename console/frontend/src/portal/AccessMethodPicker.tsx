import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import type { AccessMethod } from '../devices/wgConfig';
import { ChoiceRow } from './ChoiceRow';

/** The protocol name, shown muted beside the plain words: the person chooses by situation. */
const PROTOCOL: Record<AccessMethod, string> = {
  wireguard: 'WireGuard',
  'wireguard-wss': 'WireGuard + WebSocket',
  amneziawg: 'AmneziaWG',
  'vless-reality': 'VLESS + REALITY'
};

export interface AccessMethodPickerProps {
  methods: AccessMethod[];
  value: AccessMethod;
  onChange: (method: AccessMethod) => void;
}

/**
 * How the device reaches the network, in words about the situation. A radio group like the
 * platform tiles. The caller shows it only when there is more than one way to choose from.
 */
export function AccessMethodPicker({ methods, value, onChange }: AccessMethodPickerProps) {
  const { t } = useTranslation('portal');
  const name = useId();
  return (
    <div className="space-y-3">
      {methods.map((method) => (
        <ChoiceRow
          key={method}
          group={name}
          value={method}
          checked={value === method}
          onChoose={() => onChange(method)}
          title={
            <>
              {t(`add.method.${method}.title`)}
              <span className="ms-2 text-caption font-normal text-muted">{PROTOCOL[method]}</span>
            </>
          }
          body={t(`add.method.${method}.body`)}
        />
      ))}
    </div>
  );
}
