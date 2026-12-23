import { useTranslation } from 'react-i18next';

import type { MeshNode } from '../../../services/types';
import { CodeText, STATION_TONE, StationSymbol, cn, type StationKind } from '../../../ui';

export interface DeviceSignProps {
  device: MeshNode;
  kind: StationKind;
  /** The status in words. */
  status: string;
  /** What the device is: "User device", "Gateway". */
  type: string;
  /** The actions that belong next to the name. */
  actions?: React.ReactNode;
}

/**
 * The name of a device as the sign on its platform: the line runs through the
 * station, and what the line does after it is the status. It goes on when the
 * device is in service, breaks up when the connection is interrupted or was
 * never measured, and stops at the station when the device is blocked. The word
 * beside the symbol says the same.
 */
export function DeviceSign({ device, kind, status, type, actions }: DeviceSignProps) {
  const { t } = useTranslation('nodes');
  const runs = kind === 'service' || kind === 'interchange' || kind === 'terminus';

  return (
    <div
      className="relative mb-6 overflow-hidden rounded-plate bg-plate px-5 pb-6 pt-20 md:px-8"
      data-testid="device-sign"
    >
      <span aria-hidden="true" className="absolute left-0 top-9 h-2 w-9 bg-ink md:w-12" />
      <span
        aria-hidden="true"
        data-line-after={runs ? 'runs' : kind === 'blocked' ? 'ends' : 'broken'}
        className={cn(
          'absolute left-14 right-0 top-9 md:left-[4.25rem]',
          runs && 'h-2 bg-ink',
          !runs && kind !== 'blocked' && 'border-t-8 border-dashed border-border-strong'
        )}
      />
      <StationSymbol kind={kind} size={44} className={cn('absolute left-4 top-[18px] md:left-7', STATION_TONE[kind])} />

      <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
        <div className="min-w-0">
          <p
            aria-hidden="true"
            className="break-words text-figure font-extrabold leading-none text-ink max-md:text-page"
          >
            {device.name || device.hostname || device.id}
          </p>
          <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-lead text-ink-muted">
            <span className="font-bold text-ink">{status}</span>
            <span>{type}</span>
            {device.overlay_ipv4 && (
              <span className="inline-flex items-center gap-1.5">
                <span className="sr-only">{t('detail.address')}: </span>
                <CodeText copyable>{device.overlay_ipv4}</CodeText>
              </span>
            )}
          </p>
        </div>
        {actions && <div className="flex flex-wrap items-center gap-3">{actions}</div>}
      </div>
    </div>
  );
}
