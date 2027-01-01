import { useState } from 'react';
import { settingsPath } from '../settings/cards';
import { Lock } from '../../../ui/icons';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useChooseDoor, useDoor } from '../../../services/queries/services';
import { Button, FormField, OwnPasswordField, Select } from '../../../ui';
import { CertificatePart } from './CertificatePart';
import { Refusal, isAboutPassword } from './Refusal';
import { SettingRow } from './SettingRow';
import { DOOR_CARD } from './linkModel';
import { Hint } from '../../../ui/Hint';

/** Which device opens the pages of the network over https (ADR 0064), and what has to be there before one can. */
export function DoorCard() {
  const { t } = useTranslation('services');
  const { data: door } = useDoor();
  const choose = useChooseDoor();
  const [chosen, setChosen] = useState('');
  const [password, setPassword] = useState('');
  const [filling, setFilling] = useState(false);
  // An older control plane has no door.
  if (!door?.ending) return null;
  const waits = !door.ending_public ? 'door.private' : door.devices.length === 0 && !door.node_id ? 'door.none' : null;

  const form = !waits && !door.node_id;
  const certificate = Boolean(door.name && door.ending_public);

  return (
    <SettingRow
      id={DOOR_CARD}
      data-testid="door"
      title={t('door.title')}
      hint={t('door.body')}
      state={
        door.node_id ? (
          <span className="flex items-center gap-2 text-content">
            <Lock aria-hidden="true" />
            {door.ready ? door.name : t('door.away', { device: door.name })}
          </span>
        ) : waits ? (
          <>
            {t(waits, { ending: door.ending })}{' '}
            {!door.ending_public && <Hint about={door.ending}>{t('door.privateBody')}</Hint>}
          </>
        ) : (
          t('door.off')
        )
      }
      action={
        door.node_id ? (
          <Button size="sm" loading={choose.isPending} onClick={() => choose.mutate({ node_id: null })}>
            {t('door.close')}
          </Button>
        ) : form ? (
          <Button size="sm" aria-expanded={filling} onClick={() => setFilling(!filling)}>
            {t('door.setUp')}
            <span className="sr-only">: {t('door.title')}</span>
          </Button>
        ) : (
          !door.ending_public && (
            <Link className="text-body text-ink underline underline-offset-4" to={settingsPath('ending')}>
              {t('door.settings')}
            </Link>
          )
        )
      }
    >
      {(door.hidden || (door.node_id && waits) || certificate || (form && filling) || choose.error) && (
        <div className="space-y-4">
          {door.node_id && waits && (
            <p className="text-body text-ink-muted">
              {t(waits, { ending: door.ending })}{' '}
              <Link className="underline" to={settingsPath('ending')}>
                {t('door.settings')}
              </Link>
            </p>
          )}
          {door.hidden && <p className="text-body text-content">{t('door.hidden')}</p>}
          {certificate && <CertificatePart device={door.name as string} />}
          {form && filling && (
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
                  options={door.devices.map((d) => ({
                    value: d.id,
                    label: `${d.name} (${d.owner ?? t('door.nobody')})`
                  }))}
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
        </div>
      )}
    </SettingRow>
  );
}
