import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useDevicePerson, useSetDevicePerson } from '../../../services/queries/nodes';
import { ApiError } from '../../../services/apiClient';
import { because } from '../../../services/because';
import type { DevicePerson } from '../../../services/types';
import { Button, Card, CardHeader, ErrorState, FormField, Select } from '../../../ui';

/** Radix refuses an empty value for an option. */
const NOBODY = 'nobody';

/** Who the device stands for now, in a sentence. */
function Current({ person }: { person: DevicePerson }) {
  const { t } = useTranslation('nodes');
  const { assigned, declared, signed_in: signedIn, person_id: counts } = person;
  const name = [...(assigned ? [assigned] : []), ...signedIn].find((p) => p.id === counts)?.username;
  if (name) return <>{t(!assigned ? 'person.signedIn' : declared ? 'person.declared' : 'person.assigned', { name })}</>;
  if (assigned && signedIn.some((p) => p.id !== assigned.id)) {
    return <>{t('person.conflict', { name: assigned.username, other: signedIn.map((p) => p.username).join(', ') })}</>;
  }
  if (assigned) return <>{t('person.inactive', { name: assigned.username })}</>;
  if (signedIn.length > 1) return <>{t('person.shared', { names: signedIn.map((p) => p.username).join(', ') })}</>;
  return <>{t('person.none')}</>;
}

/** Whose device it is. Services on the network, such as NeroFS, decide by it whose files the device gets. */
export function DevicePersonCard({ id }: { id: string }) {
  const { t } = useTranslation('nodes');
  const { data: person, error, refetch } = useDevicePerson(id);
  const save = useSetDevicePerson(id);
  const [picked, setPicked] = useState<string | null>(null);
  // 404 is a server without the feature and 403 a role that may not choose: the card stays away. Any
  // other failure is said, or a device would look as if nobody could be chosen for it.
  const away = error instanceof ApiError && (error.status === 404 || error.status === 403);
  if (!person && error && !away) {
    return (
      <Card>
        <CardHeader as="h2" title={t('person.title')} />
        <ErrorState className="mt-3" error={error} onRetry={() => void refetch()} />
      </Card>
    );
  }
  if (!person?.members) return null;

  const saved = person.assigned?.id ?? NOBODY;
  const chosen = picked ?? saved;
  const options = [
    { value: NOBODY, label: t('person.nobody') },
    // Someone who left is still shown as chosen, and cannot be chosen again.
    ...(person.assigned && !person.members.some((m) => m.id === person.assigned?.id)
      ? [{ value: person.assigned.id, label: person.assigned.username, disabled: true }]
      : []),
    ...person.members.map((m) => ({ value: m.id, label: m.username }))
  ];
  return (
    <Card>
      <CardHeader as="h2" title={t('person.title')} />
      <div className="mt-3 space-y-3">
        <p className="text-body text-ink">
          <Current person={person} />
        </p>
        <form
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate(chosen === NOBODY ? null : chosen, { onSuccess: () => setPicked(null) });
          }}
        >
          <FormField
            className="flex-1"
            label={t('person.label')}
            hint={t('person.hint')}
            error={save.isError ? because(t('person.failed'), save.error) : null}
          >
            <Select
              value={chosen}
              options={options}
              onValueChange={(value) => {
                setPicked(value);
                save.reset();
              }}
            />
          </FormField>
          <Button type="submit" disabled={chosen === saved} loading={save.isPending}>
            {t('person.save')}
          </Button>
        </form>
        {save.isSuccess && (
          <p role="status" className="text-body font-medium text-success">
            {t('person.saved')}
          </p>
        )}
      </div>
    </Card>
  );
}
