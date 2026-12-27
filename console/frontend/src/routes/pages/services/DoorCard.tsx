import { useState } from 'react';
import { settingsPath } from '../settings/cards';
import { LockKeyhole } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useChooseDoor, useDoor } from '../../../services/queries/services';
import { Button, Card, CardHeader, FormField, OwnPasswordField, Select } from '../../../ui';
import { CertificatePart } from './CertificatePart';
import { Refusal, isAboutPassword } from './Refusal';
import { DOOR_CARD } from './linkModel';
import { Hint } from '../../../ui/Hint';

/** Which device opens the pages of the network over https (ADR 0064), and what has to be there before one can. */
export function DoorCard() {
  const { t } = useTranslation('services');
  const { data: door } = useDoor();
  const choose = useChooseDoor();
  const [chosen, setChosen] = useState('');
  const [password, setPassword] = useState('');
  // An older control plane has no door.
  if (!door?.ending) return null;
  const waits = !door.ending_public ? 'door.private' : door.devices.length === 0 && !door.node_id ? 'door.none' : null;

  return (
    <Card id={DOOR_CARD} tabIndex={-1} data-testid="door">
      <CardHeader as="h2" title={t('door.title')} hint={t('door.body')} />
      {door.node_id && (
        <p className="flex items-center gap-2 text-body text-content">
          <LockKeyhole aria-hidden="true" className="h-4 w-4 shrink-0" />
          {door.ready ? door.name : t('door.away', { device: door.name })}
        </p>
      )}
      {door.hidden && <p className="mb-4 text-body text-content">{t('door.hidden')}</p>}
      {waits && (
        <p className="text-body text-ink-muted">
          {t(waits, { ending: door.ending })}{' '}
          {!door.ending_public && <Hint about={door.ending}>{t('door.privateBody')}</Hint>}{' '}
          {!door.ending_public && (
            <Link className="underline" to={settingsPath('ending')}>
              {t('door.settings')}
            </Link>
          )}
        </p>
      )}
      {door.node_id && (
        <Button className="mt-3" loading={choose.isPending} onClick={() => choose.mutate({ node_id: null })}>
          {t('door.close')}
        </Button>
      )}
      {door.name && door.ending_public && <CertificatePart device={door.name} />}
      {!waits && !door.node_id && (
        <form
          className="max-w-md space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            choose.mutate({ node_id: chosen, current_password: password }, { onSuccess: () => setPassword('') });
          }}
        >
          <FormField label={t('door.device')} required>
            <Select
              value={chosen || undefined}
              onValueChange={(next) => next && setChosen(next)}
              placeholder={t('form.choose')}
              options={door.devices.map((d) => ({ value: d.id, label: `${d.name} (${d.owner ?? t('door.nobody')})` }))}
            />
          </FormField>
          <p className="rounded-control border border-warning/40 bg-warning-subtle p-3 text-body text-content">
            {t('door.warning')}
          </p>
          <OwnPasswordField optional value={password} onChange={setPassword} error={choose.error} />
          <Button type="submit" variant="primary" loading={choose.isPending} disabled={!chosen}>
            {t('door.choose')}
          </Button>
        </form>
      )}
      {!isAboutPassword(choose.error) && <Refusal error={choose.error} />}
    </Card>
  );
}
