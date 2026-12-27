import { useId, useState } from 'react';
import type { TFunction } from 'i18next';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { KeyGenerationUnavailable, generateDeviceKeys } from '../../../devices/keys';
import { QrCode } from '../../../devices/QrCode';
import { formatDateTime } from '../../../i18n/format';
import { SCREEN_PORT, addressOf, pageOf } from '../../../portal/serviceAddress';
import { ApiError } from '../../../services/apiClient';
import { because } from '../../../services/because';
import {
  useMakePass,
  useMovePassEnd,
  usePasses,
  useTakeBackPass,
  type NewPass
} from '../../../services/queries/passes';
import { useServices } from '../../../services/queries/services';
import type { MeshNode } from '../../../services/types';
import {
  Button,
  Card,
  CardHeader,
  Checkbox,
  CodeText,
  ConfirmDialog,
  Dialog,
  ErrorState,
  FormField,
  Input,
  Select,
  Skeleton
} from '../../../ui';
import { endsOffered, minutesTo, passConfig, type EndChoice, type PassEnd } from './passModel';

const MOST_SERVICES = 20;
const FIRST: EndChoice = { end: 'hours', own: '' };
const REFUSALS = [
  'invalid_name',
  'invalid_minutes',
  'no_profile_gateway',
  'gateway_too_old',
  'service_closed',
  'too_many_passes',
  'signed_list',
  'no_such_service',
  'not_for_a_pass'
] as const;

function Refusal({ error }: { error: unknown }) {
  const { t } = useTranslation(['nodes', 'portal']);
  if (!error) return null;
  return (
    <p role="alert" className="text-body text-danger">
      {refusalText(t, error)}
    </p>
  );
}

function refusalText(t: TFunction<['nodes', 'portal']>, error: unknown): string {
  if (error instanceof KeyGenerationUnavailable) return t('add.error.noCrypto', { ns: 'portal' });
  const known = REFUSALS.find((code) => error instanceof ApiError && error.code === code);
  const { name } = ((error as ApiError).details as { service?: { name?: string } } | null)?.service ?? {};
  return known ? t(`pass.error.${known}`, { name }) : because(t('actionFailed'), error);
}

function EndFields({ value, onChange }: { value: EndChoice; onChange: (value: EndChoice) => void }) {
  const { t } = useTranslation('nodes');
  const late = value.own !== '' && !minutesTo(value);
  return (
    <>
      <FormField label={t('pass.length')} required>
        <Select
          value={value.end}
          onValueChange={(end) => end && onChange({ ...value, end: end as PassEnd })}
          options={endsOffered().map((end) => ({ value: end, label: t(`pass.end.${end}`) }))}
        />
      </FormField>
      {value.end === 'own' && (
        <FormField label={t('pass.date')} error={late ? t('pass.error.invalid_minutes') : null} required>
          <Input
            type="datetime-local"
            value={value.own}
            onChange={(event) => onChange({ ...value, own: event.target.value })}
          />
        </FormField>
      )}
    </>
  );
}

/** What the visitor does, with the two things only this browser has now: the profile, and where to go with it. */
function Handover({ made, config }: { made: NewPass; config: string }) {
  const { t, i18n } = useTranslation('nodes');
  const [failed, setFailed] = useState(false);
  return (
    <div className="space-y-5 text-body text-content">
      <p className="flex items-start gap-2 font-medium">
        <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        {t('pass.once')}
      </p>
      <ol className="list-decimal space-y-5 ps-5 marker:text-muted">
        <li>{t('pass.step.install')}</li>
        <li>
          {t('pass.step.scan')}
          <div className="mt-3 flex justify-center [&_img]:h-auto [&_img]:max-w-full">
            {failed ? (
              <p role="alert" className="text-danger">
                {t('pass.noCode')}
              </p>
            ) : (
              <QrCode
                value={config}
                label={t('pass.code', { name: made.pass.name })}
                size={320}
                onError={() => setFailed(true)}
              />
            )}
          </div>
        </li>
        <li>
          {t('pass.step.open')}
          <ul className="mt-3 divide-y divide-border-subtle">
            {made.open.map(({ service_id: id, name, kind, address, port }) => {
              const page = pageOf({ kind, host: address, port });
              return (
                <li key={id} className="flex items-center justify-between gap-4 py-4">
                  <div className="min-w-0 space-y-1">
                    <p className="break-words font-medium">{name}</p>
                    <CodeText copyable>{page ?? addressOf({ kind, host: address, port }, null)}</CodeText>
                  </div>
                  {page && <QrCode value={page} label={t('pass.code', { name })} size={116} />}
                </li>
              );
            })}
          </ul>
        </li>
      </ol>
      <p className="text-muted">{t('pass.endsAt', { when: formatDateTime(i18n.language, made.pass.ends_at) })}</p>
    </div>
  );
}

export function NewPassDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('nodes');
  const formId = useId();
  const passes = usePasses();
  const services = useServices(true, false);
  const make = useMakePass();
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [until, setUntil] = useState(FIRST);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // The private key is in here and nowhere else: it goes with the dialog.
  const [result, setResult] = useState<{ made: NewPass; config: string } | null>(null);

  // A whole network has no port, and a visitor never gets one. Nor the screen of a computer, whose owner is told who asks.
  const offered =
    services.data?.filter(
      (service) =>
        service.port !== null &&
        service.kind !== 'network' &&
        !(service.kind === 'desktop' && service.port === SCREEN_PORT && !service.lan_host)
    ) ?? [];
  const failed = [passes, services].find((query) => query.isError);
  const ready = passes.data?.can_make && services.data;
  const minutes = minutesTo(until);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !minutes || chosen.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const keys = await generateDeviceKeys();
      const made = await make.mutateAsync({
        name: name.trim(),
        public_key: keys.publicKey,
        preshared_key: keys.presharedKey,
        service_ids: chosen,
        minutes
      });
      setResult({ made, config: passConfig(keys, made) });
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={result ? t('pass.for', { name: result.made.pass.name }) : t('pass.new')}
      hint={result ? undefined : t('pass.hint')}
      closable={!result}
      footer={
        result ? (
          <Button variant="primary" onClick={onClose}>
            {t('pass.done')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t(ready && offered.length > 0 ? 'pass.cancel' : 'detail.close')}
            </Button>
            {ready && offered.length > 0 && (
              <Button
                type="submit"
                form={formId}
                variant="primary"
                loading={busy}
                disabled={!name.trim() || chosen.length === 0 || !minutes}
              >
                {t('pass.make')}
              </Button>
            )}
          </>
        )
      }
    >
      {result ? (
        <Handover {...result} />
      ) : failed ? (
        <ErrorState error={failed.error} onRetry={() => void failed.refetch()} />
      ) : !passes.data || !services.data ? (
        <Skeleton lines={4} />
      ) : !ready || offered.length === 0 ? (
        <p className="text-body text-content">
          {t(
            ready
              ? 'pass.noServices'
              : passes.data.reason === 'signed_list' || passes.data.reason === 'gateway_too_old'
                ? `pass.error.${passes.data.reason}`
                : 'pass.error.no_profile_gateway'
          )}
        </p>
      ) : (
        <form id={formId} className="space-y-4" onSubmit={(event) => void submit(event)}>
          <FormField label={t('pass.name')} required>
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t('pass.nameExample')}
              maxLength={64}
              autoComplete="off"
            />
          </FormField>
          <fieldset>
            <legend className="mb-1.5 text-label font-semibold text-content">{t('pass.services')}</legend>
            <ul className="space-y-1">
              {offered.map(({ id, name: label }) => (
                <li key={id}>
                  <Checkbox
                    label={label}
                    checked={chosen.includes(id)}
                    disabled={chosen.length >= MOST_SERVICES && !chosen.includes(id)}
                    onChange={({ target }) =>
                      setChosen((was) => (target.checked ? [...was, id] : was.filter((one) => one !== id)))
                    }
                  />
                </li>
              ))}
            </ul>
          </fieldset>
          <EndFields value={until} onChange={setUntil} />
          <Refusal error={error} />
        </form>
      )}
    </Dialog>
  );
}

/** All that can be done with a pass: another end, or take it back. */
export function PassCard({ device, mayChange, onGone }: { device: MeshNode; mayChange: boolean; onGone: () => void }) {
  const { t, i18n } = useTranslation('nodes');
  const formId = useId();
  const passes = usePasses(mayChange);
  const move = useMovePassEnd();
  const takeBack = useTakeBackPass();
  const [open, setOpen] = useState<'end' | 'back' | null>(null);
  const [until, setUntil] = useState(FIRST);
  const pass = passes.data?.passes.find(({ id }) => id === device.id);
  // Whoever came in is removed; a code that nobody used is taken back.
  const end = pass?.last_seen_at ? 'remove' : 'takeBack';
  const minutes = minutesTo(until);
  const close = () => setOpen(null);

  return (
    <Card>
      <CardHeader as="h2" title={t('pass.badge')} hint={t('pass.hint')} />
      <dl className="mt-3 space-y-3 text-body [&_dd]:font-medium [&_dt]:text-caption [&_dt]:text-muted">
        <div>
          <dt>{t('pass.until')}</dt>
          <dd>{formatDateTime(i18n.language, pass?.ends_at ?? device.pass_ends_at)}</dd>
        </div>
        {pass && (
          <div>
            <dt>{t('pass.services')}</dt>
            <dd>{pass.services.map((service) => service.name).join(', ') || t('pass.nothing')}</dd>
          </div>
        )}
        {pass?.created_by && (
          <div>
            <dt>{t('pass.by')}</dt>
            <dd>{pass.created_by.name}</dd>
          </div>
        )}
      </dl>
      {mayChange && (
        <div className="mt-4 flex flex-wrap gap-3">
          <Button
            onClick={() => {
              move.reset();
              setOpen('end');
            }}
          >
            {t('pass.move')}
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              takeBack.reset();
              setOpen('back');
            }}
          >
            {t(`pass.${end}`)}
          </Button>
        </div>
      )}
      {open === 'end' && (
        <Dialog
          open
          onOpenChange={(next) => !next && !move.isPending && close()}
          title={t('pass.move')}
          footer={
            <>
              <Button variant="ghost" onClick={close} disabled={move.isPending}>
                {t('pass.cancel')}
              </Button>
              <Button type="submit" form={formId} variant="primary" loading={move.isPending} disabled={!minutes}>
                {t('name.save')}
              </Button>
            </>
          }
        >
          <form
            id={formId}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (minutes && !move.isPending) move.mutate({ id: device.id, minutes }, { onSuccess: close });
            }}
          >
            <EndFields value={until} onChange={setUntil} />
            <Refusal error={move.error} />
          </form>
        </Dialog>
      )}
      <ConfirmDialog
        open={open === 'back'}
        onOpenChange={(next) => !next && close()}
        title={t(`pass.${end}Title`, { name: device.name })}
        description={t(`pass.${end}Body`)}
        confirmLabel={t(`pass.${end}`)}
        tone="danger"
        busy={takeBack.isPending}
        onConfirm={() => takeBack.mutate(device.id, { onSuccess: onGone })}
      >
        <Refusal error={takeBack.error} />
      </ConfirmDialog>
    </Card>
  );
}
