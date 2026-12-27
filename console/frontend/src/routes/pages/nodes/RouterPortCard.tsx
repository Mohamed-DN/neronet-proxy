import { useTranslation } from 'react-i18next';

import { because } from '../../../services/because';
import { useSetRouterPort } from '../../../services/queries/nodes';
import type { MeshNode } from '../../../services/types';
import { Card, CardHeader, FormField, Switch } from '../../../ui';
import { Hint } from '../../../ui/Hint';

/** Whether the device asks its home router to open its WireGuard port, and what the router said (ADR 0083). */
export function RouterPortCard({ device, mayChange }: { device: MeshNode; mayChange: boolean }) {
  const { t } = useTranslation('nodes');
  const save = useSetRouterPort();
  const port = device.router_port;

  // A device that does not ask its router, and an older control plane.
  if (!port) return null;
  return (
    <Card>
      <CardHeader
        as="h2"
        title={t('router.title')}
        actions={<Hint about={t('router.title')}>{t('router.hint')}</Hint>}
      />
      <div className="mt-3 space-y-3 text-body">
        {mayChange && (
          <FormField label={t('router.label')}>
            <Switch
              checked={port.on}
              disabled={save.isPending}
              onCheckedChange={(on) => save.mutate({ id: device.id, on })}
            />
          </FormField>
        )}
        <p role="status">
          {!port.on
            ? t('router.off')
            : t(`router.${port.state ?? 'silent'}`, { port: port.port, with: port.with, code: port.code })}
        </p>
        {save.isError && (
          <p role="alert" className="text-danger">
            {because(t('actionFailed'), save.error)}
          </p>
        )}
      </div>
    </Card>
  );
}
