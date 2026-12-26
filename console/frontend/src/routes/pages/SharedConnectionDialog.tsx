import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import {
  lookAt,
  useChangeConnection,
  type ConnectionChange,
  type SharedConnection,
  type SharedLook
} from '../../services/queries/sharedSignIn';
import { sharedProblem } from '../../services/sharedProblem';
import { SHARED_RETURN_PATH } from '../../services/sharedSignIn';
import { Button, Checkbox, CodeText, Dialog, FormField, Input, OwnPasswordField, useToast } from '../../ui';

/** Prints the fingerprint on the server of NeroID. */
const PRINT_KEY = 'neroid-product show neronet';

export type ConnectionStep = 'setup' | 'keys' | 'secret' | 'on' | 'off' | 'allow' | 'forbid' | 'remove';

interface Props {
  step: ConnectionStep | null;
  connection: SharedConnection;
  orgId: string;
  orgName: string;
  onClose: () => void;
  returnFocus: () => HTMLElement | null;
}

/** What each step changes about the connection. The steps that trust a key show it first, to be compared. */
export function SharedConnectionDialog({ step, onClose, returnFocus, ...rest }: Props) {
  const { t } = useTranslation(['signin', 'ui']);
  // Its words stay while it closes.
  const [shown, setShown] = useState<ConnectionStep>('setup');
  useEffect(() => {
    if (step) setShown(step);
  }, [step]);
  const now = step ?? shown;
  return (
    <Dialog
      open={step !== null}
      onOpenChange={(open) => !open && onClose()}
      returnFocus={returnFocus}
      title={t(`step.${now}.title`)}
      hint={t(`step.${now}.body`, { org: rest.orgName })}
    >
      {step && <StepForm key={step} step={step} onClose={onClose} {...rest} />}
    </Dialog>
  );
}

function StepForm({
  step,
  connection,
  orgId,
  onClose
}: Omit<Props, 'step' | 'returnFocus'> & { step: ConnectionStep }) {
  const { t } = useTranslation(['signin', 'ui']);
  const { notify } = useToast();
  const change = useChangeConnection();
  const known = connection.configured ? connection : null;
  const [issuer, setIssuer] = useState(known?.issuer_url ?? '');
  const [clientId, setClientId] = useState(known?.client_id ?? 'neronet');
  const [secret, setSecret] = useState('');
  const [look, setLook] = useState<SharedLook | null>(null);
  const [looking, setLooking] = useState(false);
  const [lookError, setLookError] = useState<unknown>(null);
  const [same, setSame] = useState(false);
  const [mayUsePassword, setMayUsePassword] = useState(known?.linked_use_password ?? false);
  const [leavePeople, setLeavePeople] = useState(false);
  const [password, setPassword] = useState('');
  const keysTitle = useRef<HTMLHeadingElement>(null);

  const trusts = step === 'setup' || step === 'keys' || step === 'secret';
  const givesSecret = step === 'setup' || step === 'secret';
  const stranded = step === 'remove' ? (known?.people_without_password ?? 0) : 0;

  const lookNow = async (address: string) => {
    setLooking(true);
    setLookError(null);
    setSame(false);
    try {
      setLook(await lookAt(address));
    } catch (error) {
      setLook(null);
      setLookError(error);
    } finally {
      setLooking(false);
    }
  };

  // The address is known: only a new connection has to be given one.
  const stored = trusts ? known?.issuer_url : undefined;
  useEffect(() => {
    if (stored) void lookNow(stored);
  }, [stored]);
  useEffect(() => {
    if (look) keysTitle.current?.focus();
  }, [look]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (trusts && !look) return void lookNow(issuer.trim());
    const keys = look?.keys.map((key) => key.thumbprint) ?? [];
    let what: ConnectionChange;
    if (givesSecret) {
      what = {
        do: 'set',
        body: {
          issuer_url: issuer.trim(),
          client_id: clientId.trim(),
          client_secret: secret,
          redirect_uri: known?.redirect_uri ?? `${window.location.origin}${SHARED_RETURN_PATH}`,
          organization_id: known?.organization_id ?? orgId,
          keys,
          linked_use_password: mayUsePassword,
          current_password: password
        }
      };
    } else if (step === 'keys') what = { do: 'keys', body: { keys, current_password: password } };
    else if (step === 'remove') {
      what = { do: 'remove', body: { ...(leavePeople ? { leave_people: true } : {}), current_password: password } };
    } else {
      const value =
        step === 'on' || step === 'off' ? { enabled: step === 'on' } : { linked_use_password: step === 'allow' };
      what = { do: 'change', body: { ...value, current_password: password } };
    }
    try {
      await change.mutateAsync(what);
      notify(t(`step.${step}.done`), { tone: 'success' });
      onClose();
    } catch (error) {
      // What is published now is not what was compared.
      if ((error as { code?: string }).code === 'keys_changed') setLook(null);
    }
  };

  const failed = change.error;
  const passwordFailed = failed && (/^own_password_/.test(failed.code ?? '') || failed.status === 429);
  const ready =
    Boolean(password) &&
    (!trusts || same) &&
    (!givesSecret || Boolean(secret && clientId.trim())) &&
    (!stranded || leavePeople);

  return (
    <form onSubmit={(event) => void submit(event)} className="space-y-5">
      {step === 'setup' && (
        <FormField label={t('step.issuer')} note={t('step.issuerHint')} required>
          <Input
            type="url"
            value={issuer}
            placeholder="https://iam.example.com/oauth2/openid/neronet"
            onChange={(event) => {
              setIssuer(event.target.value);
              setLook(null);
            }}
            autoComplete="off"
            spellCheck={false}
          />
        </FormField>
      )}

      {looking && !look && known && (
        <p role="status" className="text-body text-muted">
          {t('step.looking')}
        </p>
      )}
      {lookError !== null && (
        <p role="alert" className="text-body text-danger">
          {sharedProblem(lookError, t('step.lookFailed'), t)}
        </p>
      )}

      {trusts && look && (
        <div className="space-y-3 rounded-control bg-surface-sunken p-4">
          <h3
            ref={keysTitle}
            tabIndex={-1}
            className="text-body font-bold text-content focus-visible:shadow-none focus-visible:outline-none"
          >
            {t('step.compare', { count: look.keys.length })}
          </h3>
          <p className="text-body text-content">{t('step.compareHow')}</p>
          <CodeText copyable>{PRINT_KEY}</CodeText>
          <ul className="space-y-2">
            {look.keys.map((key) => (
              <li key={key.thumbprint} className="break-all font-mono text-body text-content">
                {key.thumbprint}
              </li>
            ))}
          </ul>
          <Checkbox label={t('step.same')} checked={same} onChange={(event) => setSame(event.target.checked)} />
        </div>
      )}

      {givesSecret && look && (
        <>
          {step === 'setup' && (
            <FormField label={t('step.clientId')} required>
              <Input
                value={clientId}
                onChange={(event) => setClientId(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </FormField>
          )}
          <FormField label={t('step.clientSecret')} note={t('step.clientSecretHint')} required>
            <Input
              type="password"
              autoComplete="off"
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
            />
          </FormField>
          {step === 'setup' && (
            <div className="space-y-1">
              <Checkbox
                label={t('step.mayUsePassword')}
                checked={mayUsePassword}
                onChange={(event) => setMayUsePassword(event.target.checked)}
              />
              <p className="text-caption text-muted">{t('step.mayUsePasswordHint')}</p>
            </div>
          )}
        </>
      )}

      {step === 'off' && Boolean(known?.people_without_password) && (
        <p className="text-body text-warning">{t('step.strandedOff', { count: known?.people_without_password })}</p>
      )}
      {step === 'remove' && Boolean(known?.people_refused) && (
        <p className="text-body text-warning">{t('step.refused', { count: known?.people_refused })}</p>
      )}
      {stranded > 0 && (
        <Checkbox
          label={t('step.stranded', { count: stranded })}
          checked={leavePeople}
          onChange={(event) => setLeavePeople(event.target.checked)}
        />
      )}

      {(!trusts || look) && (
        <OwnPasswordField label={t('account.password')} value={password} onChange={setPassword} error={failed} />
      )}
      {failed && !passwordFailed && (
        <p role="alert" className="text-body text-danger">
          {sharedProblem(failed, t('step.failed'), t)}
        </p>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose}>{t('ui:dialog.cancel')}</Button>
        {trusts && !look ? (
          <Button type="submit" variant="primary" loading={looking} disabled={!issuer.trim()}>
            {t('step.look')}
          </Button>
        ) : (
          <Button
            type="submit"
            variant={step === 'remove' || step === 'off' ? 'danger' : 'primary'}
            loading={change.isPending}
            disabled={!ready}
          >
            {t(`step.${step}.go`)}
          </Button>
        )}
      </div>
    </form>
  );
}
