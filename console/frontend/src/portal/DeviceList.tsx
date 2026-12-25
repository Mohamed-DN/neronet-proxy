import { RefreshCw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { formatRelativeTime } from '../i18n/format';
import type { MeshNode } from '../services/types';
import { Button } from '../ui/Button';
import { CodeText } from '../ui/CodeText';
import { RowList } from '../ui/RowList';
import { StationStatus, type StationKind } from '../ui/StationSymbol';
import { Switch } from '../ui/Switch';
import { deviceStatus, seenAt, type DeviceStatus } from './deviceStatus';
import { Hint } from '../ui/Hint';

export interface DeviceListProps {
  /** Only the signed-in person's own devices. The caller filters; this list never looks at anyone else's. */
  devices: MeshNode[];
  /** The clock used for the status sentences, passed in so the page and its tests agree. */
  now: number;
  /** Asks to remove one device. The page owns the confirmation. */
  onRemove?: (node: MeshNode) => void;
  /** Asks to make a new access for a phone or computer that uses the WireGuard app. */
  onRebuild?: (node: MeshNode) => void;
  /** Says whether only the person uses one device. */
  onOnlyMe?: (node: MeshNode, onlyMe: boolean) => void;
  /** The device whose answer is being saved. */
  savingId?: string | null;
}

/** The station symbol that goes with each status; the word beside it says the same thing. */
const STATION: Record<DeviceStatus, StationKind> = {
  blocked: 'blocked',
  waiting: 'interrupted',
  expired: 'interrupted',
  connected: 'service',
  lastSeen: 'interrupted',
  profile: 'unmeasured',
  never: 'unmeasured'
};

/** What the risk engine writes when it blocks by itself (backend utils/quarantine.js). */
const AUTO_BLOCK = 'Behavioral Risk Score > 75 (Impossible travel / network anomaly)';

/** The states whose two words leave a question open. */
const EXPLAINED = new Set<string>(['blocked', 'waiting', 'expired']);

/**
 * The person's devices as hairline rows: a station symbol and one word for how
 * the device is doing, its name, and the name the network gives it.
 */
export function DeviceList({ devices, now, onRemove, onRebuild, onOnlyMe, savingId }: DeviceListProps) {
  const { t, i18n } = useTranslation('portal');

  return (
    <RowList label={t('me.listLabel')}>
      {devices.map((node) => {
        const name = node.name ?? node.hostname ?? t('me.unnamed');
        const status = deviceStatus(node, now);
        const when = status === 'lastSeen' ? formatRelativeTime(i18n.language, seenAt(node), new Date(now)) : null;
        // Never for a blocked or waiting device: setting it up again would replace the blocked one with
        // a new, unblocked device and undo the administrator's decision in one click.
        const canRebuild = onRebuild && node.device_kind === 'profile' && status !== 'blocked' && status !== 'waiting';
        return (
          <li key={node.id} className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="break-words text-lead font-bold text-content">{name}</p>
              <p className="mt-1 flex items-center gap-1">
                <StationStatus kind={STATION[status]}>{t(`me.status.${status}`, { when: when ?? '' })}</StationStatus>
                {EXPLAINED.has(status) && (
                  <Hint about={t(`me.status.${status}`, { when: when ?? '' })}>
                    {t(
                      node.quarantine_reason === AUTO_BLOCK && status === 'blocked'
                        ? 'me.why.byItself'
                        : `me.why.${status}`
                    )}
                  </Hint>
                )}
              </p>
              {node.dns_name && (
                <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 text-caption text-muted">
                  <span>{t('me.row.reachableAs')}</span>
                  <CodeText>{node.dns_name}</CodeText>
                </p>
              )}
              {onOnlyMe && typeof node.only_me === 'boolean' && (
                <div className="mt-3 flex items-start gap-3">
                  <Switch
                    checked={node.only_me}
                    disabled={savingId === node.id}
                    onCheckedChange={(on) => onOnlyMe(node, on)}
                    label={t('me.onlyMe.label', { name })}
                    className="mt-0.5"
                  />
                  <span className="flex items-center gap-1 text-body text-content">
                    {t('me.onlyMe.short')}
                    <Hint about={t('me.onlyMe.label', { name })}>
                      {t(node.only_me ? 'me.onlyMe.yes' : 'me.onlyMe.no')}
                    </Hint>
                  </span>
                </div>
              )}
            </div>
            {(canRebuild || onRemove) && (
              <div className="-ml-4 flex shrink-0 flex-wrap items-center gap-2 sm:ml-0">
                {canRebuild && (
                  <Button
                    variant="secondary"
                    size="md"
                    icon={RefreshCw}
                    aria-label={t('me.row.rebuildLabel', { name })}
                    onClick={() => onRebuild(node)}
                  >
                    {t('me.row.rebuild')}
                  </Button>
                )}
                {onRemove && (
                  <Button
                    variant="ghost"
                    size="md"
                    icon={Trash2}
                    aria-label={t('me.row.removeLabel', { name })}
                    onClick={() => onRemove(node)}
                  >
                    {t('me.row.remove')}
                  </Button>
                )}
              </div>
            )}
          </li>
        );
      })}
    </RowList>
  );
}
