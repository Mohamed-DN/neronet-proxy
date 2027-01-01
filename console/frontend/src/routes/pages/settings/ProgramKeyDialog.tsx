import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { ApiError } from '../../../services/apiClient';
import { changeFailed } from '../../../services/because';
import { useProgramBots } from '../../../services/queries/alerts';
import { useMakeConnectKey, type Ability } from '../../../services/queries/connectKeys';
import { useServices } from '../../../services/queries/services';
import { Button, Checkbox, CodeText, Dialog, FormField, Input, Segmented, Select, WithHint } from '../../../ui';
import { ALERTS_WHERE_PATH, ROUTES } from '../../paths';
import { FormDialog, Refusal, useProof } from '../FormDialog';
import { useManagementKeyForm } from './ManagementKeyForm';

const DAYS = [30, 90, 180, 365];
const REFUSALS = ['invalid_name', 'name_in_use', 'too_many_keys', 'cannot_be_woken', 'second_factor_setup'] as const;

/** A new key: what it is for, how long, and then the key itself, once. */
export function ProgramKeyDialog({
  codes,
  manages,
  onClose
}: {
  codes: boolean;
  /** Whether the server knows keys that manage the network (ADR 0108), so that there is a kind to choose. */
  manages: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation(['settings', 'alerts', 'manage']);
  const [kind, setKind] = useState<'read' | 'manage'>('read');
  const management = useManagementKeyForm(codes, onClose);
  const make = useMakeConnectKey();
  const sleepers = (useServices(true, false).data ?? []).filter((s) => s.wake && s.wake !== 'off');
  const [name, setName] = useState('');
  const [can, setCan] = useState<readonly Ability[]>([]);
  const [days, setDays] = useState(90);
  const [wakes, setWakes] = useState('');
  const [chosen, setChosen] = useState('');
  // Undefined with an older server, which has no key that sends.
  const bots = useProgramBots().data?.bots;
  const proof = useProof(make.error, codes);
  const tells = can.includes('tell');
  const bot = chosen || (bots?.length === 1 && bots[0]?.id) || '';

  if (make.data) {
    const address = `${window.location.origin}/api/connect/v1${tells ? '/tell' : ''}`;
    const example = `curl -H "Authorization: Bearer ${make.data.key}" -H "Content-Type: application/json" -d '{"text":"Test"}' ${address}`;
    return (
      <Dialog
        open
        closable={false}
        onOpenChange={() => {}}
        title={t('programs.madeTitle', { name: make.data.name })}
        description={t('programs.madeBody')}
        footer={<Button onClick={onClose}>{t('programs.copied')}</Button>}
      >
        <dl className="space-y-4 text-body text-content">
          {(tells ? (['key', 'address', 'example'] as const) : (['key', 'address'] as const)).map((what) => (
            <div key={what}>
              <dt className="font-semibold">{t(`programs.${what}`)}</dt>
              <dd className="mt-1">
                <CodeText copyable>{what === 'key' ? make.data.key : what === 'address' ? address : example}</CodeText>
              </dd>
            </div>
          ))}
        </dl>
        {tells && <p className="mt-4 text-body text-content">{t('programs.webhook')}</p>}
      </Dialog>
    );
  }

  const reason = make.error instanceof ApiError ? (make.error.code ?? '') : '';
  const refusal = REFUSALS.find((one) => one === reason);
  const abilities: Ability[] = [
    'devices',
    'services',
    'alerts',
    ...(sleepers.length > 0 ? (['wake'] as const) : []),
    ...(bots ? (['tell'] as const) : [])
  ];
  const ready =
    name.trim() !== '' && can.length > 0 && (!can.includes('wake') || wakes !== '') && (!tells || bot !== '');

  const submit = () =>
    make.mutate({
      name: name.trim(),
      can: [...can],
      days,
      ...(can.includes('wake') && { wake_service_id: wakes }),
      ...(tells && { bot_id: bot }),
      ...proof.sent
    });

  const kinds = manages && (
    <div className="space-y-1">
      <div className="text-label font-semibold text-content">
        <WithHint about={t('manage:kind')} hint={t('manage:kindHint')}>
          {t('manage:kind')}
        </WithHint>
      </div>
      <Segmented
        label={t('manage:kind')}
        value={kind}
        onChange={setKind}
        options={(['read', 'manage'] as const).map((value) => ({ value, label: t(`manage:kinds.${value}`) }))}
      />
    </div>
  );
  const dialog = { title: t('programs.makeTitle'), action: t('programs.make'), onClose };
  if (kind === 'manage') {
    const { fields, ...form } = management;
    return (
      <FormDialog {...dialog} {...form}>
        {kinds}
        {fields}
      </FormDialog>
    );
  }

  return (
    <FormDialog {...dialog} busy={make.isPending} ready={ready} onSubmit={submit}>
      {kinds}
      <FormField label={t('programs.name')} required>
        <Input value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
      </FormField>
      <fieldset className="space-y-1">
        <legend className="text-label font-semibold text-content">{t('programs.may')}</legend>
        {abilities.map((one) => (
          <Checkbox
            key={one}
            checked={can.includes(one)}
            // A key that sends does nothing else.
            onChange={({ target }) =>
              setCan((was) =>
                !target.checked
                  ? was.filter((other) => other !== one)
                  : one === 'tell'
                    ? [one]
                    : [...was.filter((other) => other !== 'tell'), one]
              )
            }
            label={t(`programs.can.${one}`)}
            hint={one === 'services' ? undefined : t(`programs.canHint.${one}`)}
          />
        ))}
      </fieldset>
      {can.includes('wake') && (
        <FormField label={t('programs.which')} required>
          <Select
            value={wakes || undefined}
            onValueChange={setWakes}
            options={sleepers.map((s) => ({ value: s.id, label: s.name }))}
          />
        </FormField>
      )}
      {tells && bots && bots.length > 1 && (
        <FormField label={t('programs.bot')} required>
          <Select
            value={chosen || undefined}
            onValueChange={setChosen}
            options={bots.map((b) => ({ value: b.id, label: b.name }))}
          />
        </FormField>
      )}
      {tells && bots?.length === 0 && (
        <p>
          {t('programs.noBot')}{' '}
          <Link to={ALERTS_WHERE_PATH} className="underline underline-offset-4 focus-visible:outline-focus">
            {t('alerts:whereTitle')}
          </Link>
        </p>
      )}
      <FormField label={t('programs.days')}>
        <Select
          value={String(days)}
          onValueChange={(value) => setDays(Number(value))}
          options={DAYS.map((count) => ({ value: String(count), label: t('programs.dayCount', { count }) }))}
        />
      </FormField>
      {proof.fields}
      {make.isError && !proof.told && (
        <Refusal>
          {tells && reason === 'invalid_name'
            ? t('programs.errors.tell_name')
            : refusal
              ? t(`programs.errors.${refusal}`)
              : changeFailed(t('failed'), make.error)}{' '}
          {refusal === 'second_factor_setup' && (
            <Link to={ROUTES.account} className="underline underline-offset-4 focus-visible:outline-focus">
              {t('programs.toAccount')}
            </Link>
          )}
        </Refusal>
      )}
    </FormDialog>
  );
}
