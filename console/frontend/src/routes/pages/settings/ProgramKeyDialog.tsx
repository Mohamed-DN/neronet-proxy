import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { ApiError } from '../../../services/apiClient';
import { changeFailed } from '../../../services/because';
import { useMakeConnectKey, type Ability } from '../../../services/queries/connectKeys';
import { useServices } from '../../../services/queries/services';
import { Button, Checkbox, CodeText, Dialog, FormField, Input, OwnPasswordField, Select } from '../../../ui';
import { ROUTES } from '../../paths';

const DAYS = [30, 90, 180, 365];
const REFUSALS = ['invalid_name', 'name_in_use', 'too_many_keys', 'cannot_be_woken', 'second_factor_setup'] as const;

/** A new key: what it is for, how long, and then the key itself, once. */
export function ProgramKeyDialog({ codes, onClose }: { codes: boolean; onClose: () => void }) {
  const { t } = useTranslation(['settings', 'ui', 'access']);
  const formId = useId();
  const make = useMakeConnectKey();
  const sleepers = (useServices(true, false).data ?? []).filter((s) => s.wake && s.wake !== 'off');
  const [name, setName] = useState('');
  const [can, setCan] = useState<readonly Ability[]>([]);
  const [days, setDays] = useState(90);
  const [wakes, setWakes] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');

  if (make.data) {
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
          {(['key', 'address'] as const).map((what) => (
            <div key={what}>
              <dt className="font-semibold">{t(`programs.${what}`)}</dt>
              <dd className="mt-1">
                <CodeText copyable>
                  {what === 'key' ? make.data.key : `${window.location.origin}/api/connect/v1`}
                </CodeText>
              </dd>
            </div>
          ))}
        </dl>
      </Dialog>
    );
  }

  const reason = make.error instanceof ApiError ? (make.error.code ?? '') : '';
  const aboutCode = /^second_factor_(required|invalid)$/.test(reason);
  const aboutPassword =
    /^(own_password_|sign_in_again)/.test(reason) || (make.error as ApiError | null)?.status === 429;
  const refusal = REFUSALS.find((one) => one === reason);
  const abilities: Ability[] = ['devices', 'services', 'alerts', ...(sleepers.length > 0 ? (['wake'] as const) : [])];
  const ready = name.trim() !== '' && can.length > 0 && (!can.includes('wake') || wakes !== '');

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready || make.isPending) return;
    make.mutate({
      name: name.trim(),
      can: [...can],
      days,
      ...(can.includes('wake') && { wake_service_id: wakes }),
      current_password: password,
      ...(code.trim() && { totp_code: code.replace(/\s+/g, '') })
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !make.isPending && onClose()}
      title={t('programs.makeTitle')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={make.isPending}>
            {t('ui:dialog.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={make.isPending} disabled={!ready}>
            {t('programs.make')}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4">
        <FormField label={t('programs.name')} required>
          <Input value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
        </FormField>
        <fieldset className="space-y-1">
          <legend className="text-label font-semibold text-content">{t('programs.may')}</legend>
          {abilities.map((one) => (
            <Checkbox
              key={one}
              checked={can.includes(one)}
              onChange={({ target }) =>
                setCan((was) => (target.checked ? [...was, one] : was.filter((other) => other !== one)))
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
        <FormField label={t('programs.days')}>
          <Select
            value={String(days)}
            onValueChange={(value) => setDays(Number(value))}
            options={DAYS.map((count) => ({ value: String(count), label: t('programs.dayCount', { count }) }))}
          />
        </FormField>
        <OwnPasswordField optional value={password} onChange={setPassword} error={make.error} />
        {(codes || aboutCode) && (
          <FormField label={t('access:member.code')} error={aboutCode ? t('access:app.wrongCode') : null} required>
            <Input
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </FormField>
        )}
        {make.isError && !aboutPassword && !aboutCode && (
          <p role="alert" className="text-body text-danger">
            {refusal ? t(`programs.errors.${refusal}`) : changeFailed(t('failed'), make.error)}{' '}
            {refusal === 'second_factor_setup' && (
              <Link to={ROUTES.account} className="underline underline-offset-4 focus-visible:outline-focus">
                {t('programs.toAccount')}
              </Link>
            )}
          </p>
        )}
      </form>
    </Dialog>
  );
}
