import { useTranslation } from 'react-i18next';

import { formatRelativeTime } from '../../../i18n/format';
import type { MeshNode } from '../../../services/types';
import { Card, CardHeader, StationStatus } from '../../../ui';
import { AdmissionActions } from './AdmissionActions';
import { holdOf } from '../../../services/admission';
import { STEPS, connectionReason, lastContactOf } from './connectionState';

/** First on a device's page: is it connected, since when, and if not, why and what to try. */
export function DeviceConnectionCard({
  device,
  nodes,
  now,
  mayDecide
}: {
  device: MeshNode;
  nodes: readonly MeshNode[];
  now: number;
  /** May let a waiting device in. */
  mayDecide: boolean;
}) {
  const { t, i18n } = useTranslation('nodes');
  const reason = connectionReason(device, nodes, now);
  const hold = holdOf(device);
  const when = formatRelativeTime(i18n.language, lastContactOf(device), new Date(now));
  const kind = reason === 'connected' ? 'service' : reason === 'blocked' ? 'blocked' : 'interrupted';
  const steps = Array.from({ length: STEPS[reason] }, (_, i) => t(`connection.try.${reason}.${i + 1}`));

  return (
    <Card data-testid="device-connection">
      <CardHeader
        as="h2"
        title={t('connection.title')}
        actions={<StationStatus kind={kind}>{t(hold ? 'admission.state' : `connection.state.${kind}`)}</StationStatus>}
      />
      <div className="mt-3 space-y-3 text-body">
        {reason !== 'connected' && <p>{t(`connection.reason.${reason}`)}</p>}
        {when && <p className="text-ink-muted">{t('connection.lastContact', { when })}</p>}
        {hold && <AdmissionActions device={device} mayDecide={mayDecide} />}
        {steps.length > 0 && (
          <div>
            <h3 className="font-medium text-ink">{t('connection.whatToTry')}</h3>
            <ol className="mt-1 list-decimal space-y-1 pl-5">
              {steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        )}
      </div>
    </Card>
  );
}
