import { useId, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  useChangeCarrier,
  useCreateService,
  useUpdateService,
  type NetworkService
} from '../../../services/queries/services';
import type { MeshNode } from '../../../services/types';
import type { Person } from '../../../services/queries/members';
import { Button, Checkbox, Dialog, FormField, IconButton, Input, Select } from '../../../ui';
import { deviceName } from '../acl/ruleModel';
import { AccessFields, NO_ACCESS, accessOf } from './AccessFields';
import { Refusal } from './Refusal';
import { alikeHomes, lookLikeOnePlace, writtenNames, type Home, type Offer } from './homeModel';
import { Hint } from '../../../ui/Hint';

const ANOTHER = 'another';

export type NetworkDialogProps = {
  people: readonly Person[];
  nodes: readonly MeshNode[];
  services: readonly NetworkService[];
  onClose: () => void;
  onSaved: (name: string) => void;
} & ({ offer: Offer; home?: undefined } | { home: Home; offer?: undefined });

/** Opens the whole network a device is in, or changes one that is open (ADR 0061). Mounted while it is open. */
export function NetworkDialog({ offer, home, people, nodes, services, onClose, onSaved }: NetworkDialogProps) {
  const { t } = useTranslation(['services', 'ui']);
  const formId = useId();
  const create = useCreateService();
  const update = useUpdateService();
  const join = useChangeCarrier();
  const saving = create.isPending || update.isPending || join.isPending;

  const network = home?.lan_network ?? offer!.network;
  const device = home?.device_name ?? deviceName(offer!.node);
  // Most routers hand out the same addresses, so an equal network says nothing yet. The address the Internet sees does.
  const alike = offer ? alikeHomes(network, services) : [];
  const near = alike.find((h) =>
    lookLikeOnePlace(
      offer!.node,
      nodes.filter((n) => h.carriers?.some((c) => c.node_id === n.id))
    )
  );
  const [place, setPlace] = useState(near?.id ?? ANOTHER);
  const joined = alike.find((h) => h.id === place);

  const [name, setName] = useState(home?.name ?? '');
  const [description, setDescription] = useState(home?.description ?? '');
  const [things, setThings] = useState(home?.lan_names ?? []);
  const [requestable, setRequestable] = useState(home?.requestable ?? false);
  const [access, setAccess] = useState(NO_ACCESS);

  const changeThing = (index: number, part: { name?: string; host?: string }) =>
    setThings(things.map((thing, i) => (i === index ? { ...thing, ...part } : thing)));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const fields = {
      name: name.trim(),
      description: description.trim(),
      requestable,
      lan_names: writtenNames(things)
    };
    try {
      if (joined) await join.mutateAsync({ service: joined.id, node: offer!.node.id, add: true });
      else if (home) await update.mutateAsync({ id: home.id, ...fields });
      else {
        const first = accessOf(access);
        await create.mutateAsync({
          ...fields,
          node_id: offer!.node.id,
          kind: 'network',
          lan_network: network,
          access: first ? [first] : []
        });
      }
    } catch {
      return; // The dialog stays open and says why.
    }
    onSaved(joined?.name ?? fields.name);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !saving && onClose()}
      title={home ? t('form.editTitle', { name: home.name }) : t('home.addTitle', { device })}
      description={home ? undefined : t('home.addBody', { network })}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {t('form.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={saving}
            loadingLabel={t('form.saving')}
            disabled={!joined && !name.trim()}
          >
            {t(home ? 'form.save' : joined ? 'home.join' : 'home.open')}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} className="space-y-4">
        {alike.length > 0 && (
          <FormField label={t('home.place')} hint={t(near ? 'home.placeNear' : 'home.placeHint')} required>
            <Select
              value={place}
              onValueChange={(next) => next && setPlace(next)}
              options={[
                { value: ANOTHER, label: t('home.another') },
                ...alike.map((h) => ({ value: h.id, label: t('home.same', { name: h.name }) }))
              ]}
            />
          </FormField>
        )}
        {joined ? (
          <p className="text-body text-ink-muted">
            {t('home.joinBody', { device, name: joined.name, carrier: joined.device_name })}
          </p>
        ) : (
          <>
            <FormField label={t('home.name')} hint={t('home.nameHint')} required>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('home.namePlaceholder')}
                maxLength={64}
              />
            </FormField>
            {home && (
              <FormField label={t('form.description')}>
                <Input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} />
              </FormField>
            )}
            {offer && (
              <AccessFields
                value={access}
                onChange={setAccess}
                people={people}
                nodes={nodes}
                host={offer.node.id}
                allowNobody
              />
            )}
            <fieldset className="space-y-2">
              <legend className="flex items-center gap-1 text-label font-medium text-content">
                {t('home.things')}
                <Hint about={t('home.things')}>{t('home.thingsHint')}</Hint>
              </legend>
              {things.map((thing, index) => (
                // The lines have nothing of their own to tell them apart, and are only added at the end.
                <div key={index} className="flex items-center gap-2">
                  <Input
                    aria-label={t('home.thingName', { number: index + 1 })}
                    placeholder="nas"
                    value={thing.name}
                    onChange={(e) => changeThing(index, { name: e.target.value })}
                    maxLength={64}
                  />
                  <Input
                    aria-label={t('home.thingAddress', { number: index + 1 })}
                    placeholder={network.replace(/\.\d+\/\d+$/, '.50')}
                    value={thing.host}
                    onChange={(e) => changeThing(index, { host: e.target.value })}
                    maxLength={15}
                    autoComplete="off"
                  />
                  <IconButton
                    icon={X}
                    label={t('home.dropThing', { name: thing.name || String(index + 1) })}
                    onClick={() => setThings(things.filter((_, i) => i !== index))}
                  />
                </div>
              ))}
              <Button size="sm" icon={Plus} onClick={() => setThings([...things, { name: '', host: '' }])}>
                {t('home.addThing')}
              </Button>
            </fieldset>
            <Checkbox
              label={t('form.requestable')}
              checked={requestable}
              onChange={(e) => setRequestable(e.target.checked)}
            />
            {offer && (
              <div className="space-y-2 rounded-control border border-warning/40 bg-warning-subtle p-3 text-body text-content">
                <p>{t('home.opens')}</p>
                <p>{t('home.keeps', { device })}</p>
              </div>
            )}
          </>
        )}
        <Refusal error={create.error ?? update.error ?? join.error} />
      </form>
    </Dialog>
  );
}
