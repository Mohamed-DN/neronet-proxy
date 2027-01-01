import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatRelativeTime } from '../../../i18n/format';
import { useAssignDevice } from '../../../services/queries/openRequests';
import type { MeshNode } from '../../../services/types';
import { Button, CodeText, ConfirmDialog } from '../../../ui';
import { Refusal } from './Refusal';

export interface AssignDeviceProps {
  device: { id: string; name: string };
  /** The same device in the list of devices, which knows more of it. */
  node?: MeshNode;
  person: { id: string; username: string };
}

/** That an account added a device does not prove whose it is: what tells it apart is shown before it is assigned. */
export function AssignDevice({ device, node, person }: AssignDeviceProps) {
  const { t, i18n } = useTranslation(['services', 'nodes']);
  const assign = useAssignDevice();
  const [asking, setAsking] = useState(false);
  const isProfile = node?.device_kind === 'profile';
  const heard = isProfile ? node.last_handshake_at : node?.last_heartbeat;
  const about = { device: device.name, who: person.username };

  return (
    <>
      <Button size="sm" className="mr-2" onClick={() => setAsking(true)}>
        {t('grant.assign', about)}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={(open) => {
          setAsking(open);
          assign.reset();
        }}
        title={t('grant.assignTitle', about)}
        description={t('grant.assignBody', about)}
        confirmLabel={t('grant.assignConfirm')}
        cancelLabel={t('grant.cancel')}
        tone="primary"
        busy={assign.isPending}
        disabled={!node}
        onConfirm={() => assign.mutate({ device: device.id, person: person.id }, { onSuccess: () => setAsking(false) })}
      >
        {!node && (
          <p role="alert" className="text-body text-danger">
            {t('grant.deviceUnread')}
          </p>
        )}
        <dl hidden={!node} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-body text-content">
          <dt className="text-ink-muted">{t('grant.deviceKind')}</dt>
          <dd>{isProfile ? t('kind.profile', { ns: 'nodes' }) : t('kind.mesh', { ns: 'nodes' })}</dd>
          <dt className="text-ink-muted">{t('grant.deviceHeard')}</dt>
          <dd>{heard ? formatRelativeTime(i18n.language, heard) : t('grant.deviceNever')}</dd>
          {node?.key_fingerprint && (
            <>
              <dt className="text-ink-muted">{t('admission.fingerprintTitle', { ns: 'nodes' })}</dt>
              <dd className="min-w-0">
                <CodeText copyable>{node.key_fingerprint}</CodeText>
              </dd>
            </>
          )}
        </dl>
        <Refusal error={assign.error} />
      </ConfirmDialog>
    </>
  );
}
