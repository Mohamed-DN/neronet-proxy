import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import type { MeshNode } from '../../../services/types';
import { Card, CardHeader } from '../../../ui';
import { nodePath } from '../../paths';
import { holdOf, waitingDevices } from '../../../services/admission';
import { AdmissionActions } from './AdmissionActions';

/** Above the list, while a device is waiting for somebody to let it in. */
export function WaitingDevices({ nodes, mayDecide }: { nodes: readonly MeshNode[]; mayDecide: boolean }) {
  const { t } = useTranslation('nodes');
  const waiting = waitingDevices(nodes);
  if (waiting.length === 0) return null;
  return (
    <Card className="border-warning/40 p-4" data-testid="waiting-devices">
      <CardHeader
        as="h2"
        title={t('admission.waitingTitle', { count: waiting.length })}
        description={t('admission.waitingBody')}
      />
      <ul className="mt-2 divide-y divide-border-subtle">
        {waiting.map((device) => (
          <li key={device.id} className="grid gap-3 py-3 md:grid-cols-2">
            <div>
              <Link to={nodePath(device.id)} className="text-body font-medium text-ink underline underline-offset-4">
                {device.name || device.id}
              </Link>
              <p className="text-caption text-ink-muted">{t(`admission.hold.${holdOf(device)}`)}</p>
            </div>
            <AdmissionActions device={device} mayDecide={mayDecide} />
          </li>
        ))}
      </ul>
    </Card>
  );
}
