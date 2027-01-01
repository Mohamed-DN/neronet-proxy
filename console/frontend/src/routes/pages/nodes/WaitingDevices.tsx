import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import type { MeshNode } from '../../../services/types';
import { Card, CardHeader, CodeText } from '../../../ui';
import { Hint } from '../../../ui/Hint';
import { nodePath } from '../../paths';
import { holdOf, waitingDevices } from '../../../services/admission';
import { useAnswers } from './AdmissionActions';

function Waiting({ device, mayDecide }: { device: MeshNode; mayDecide: boolean }) {
  const { t } = useTranslation('nodes');
  const { approve, reject, refusal } = useAnswers(device, true);
  const hold = holdOf(device);
  return (
    <li className="grid min-h-[52px] items-center gap-x-6 gap-y-2 py-2 max-md:py-4 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_auto]">
      <div>
        <Link to={nodePath(device.id)} className="break-words text-lead font-bold text-ink hover:underline">
          {device.name || device.id}
        </Link>
        {hold !== 'pending_approval' && (
          <p className="text-caption text-ink-muted">{t(`admission.hold.${hold as 'key_expired'}`)}</p>
        )}
      </div>
      <div className="min-w-0">
        {device.key_fingerprint && <CodeText copyable>{device.key_fingerprint}</CodeText>}
        {/* Its app shows no fingerprint: there is something else to look at. */}
        {mayDecide && device.device_kind === 'profile' && (
          <p className="flex items-center gap-1 text-caption text-ink-muted">
            {t('admission.checkApp')}
            <Hint about={t('admission.fingerprintTitle')}>{t('admission.fingerprintApp')}</Hint>
          </p>
        )}
      </div>
      {mayDecide && (
        <div className="flex gap-2">
          {reject}
          {approve}
        </div>
      )}
      {refusal && <div className="md:col-span-full">{refusal}</div>}
    </li>
  );
}

/** Above the list, while a device is waiting for somebody to let it in. */
export function WaitingDevices({ nodes, mayDecide }: { nodes: readonly MeshNode[]; mayDecide: boolean }) {
  const { t } = useTranslation('nodes');
  const waiting = waitingDevices(nodes);
  if (waiting.length === 0) return null;
  const shows = waiting.some((device) => device.device_kind !== 'profile' && device.key_fingerprint);
  return (
    <Card className="pb-3 md:pb-3" data-testid="waiting-devices">
      <CardHeader
        className="flex-wrap items-baseline pb-2"
        as="h2"
        title={t('admission.waitingTitle', { count: waiting.length })}
        hint={
          <>
            {t('admission.waitingBody')}
            {shows && ` ${t('admission.fingerprint')}`}
          </>
        }
        actions={
          (shows || !mayDecide) && (
            <p className="text-caption text-ink-muted">{t(mayDecide ? 'admission.checkAll' : 'admission.askAdmin')}</p>
          )
        }
      />
      <ul className="divide-y divide-border-subtle">
        {waiting.map((device) => (
          <Waiting key={device.id} device={device} mayDecide={mayDecide} />
        ))}
      </ul>
    </Card>
  );
}
