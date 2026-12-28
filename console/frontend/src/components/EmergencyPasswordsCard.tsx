import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { changeFailed } from '../services/because';
import { useForgetHidden } from '../services/queries/compartments';
import { useModuleOn, useSetHiddenPasswords } from '../services/queries/users';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { ConfirmDialog, PhraseField } from '../ui/ConfirmDialog';
import { Dialog } from '../ui/Dialog';
import { FormField } from '../ui/FormField';
import { WithHint } from '../ui/Hint';
import { Input } from '../ui/Input';
import { isAboutPassword, OwnPasswordField } from '../ui/OwnPasswordField';
import { useToast } from '../ui/Toast';

type Field = 'pwd_root' | 'pwd_stealth' | 'pwd_nuclear';

/*
 * Every password can always be set and removed, and the server answers alike whatever it holds: nothing drawn here may
 * depend on which of them is set.
 */
export default function EmergencyPasswordsCard({ className }: { className?: string }) {
  const { t } = useTranslation('access');
  const { user } = useAuth();
  const on = useModuleOn(user?.organization_id, 'deniability');
  const [setting, setSetting] = useState<Field | null>(null);
  const [removing, setRemoving] = useState<Field | null>(null);
  if (!user || !on) return null;

  // As the server reads it: only owners and administrators of the organisation can destroy its hidden segments.
  const runs = ['owner', 'admin'].includes(user.org_role ?? (user.role === 'super-admin' ? 'owner' : ''));
  const fields: Field[] = runs ? ['pwd_root', 'pwd_stealth', 'pwd_nuclear'] : ['pwd_root', 'pwd_nuclear'];

  return (
    <Card className={className}>
      <CardHeader as="h2" title={t('emergency.title')} />
      {fields.map((field) => {
        const name = t(`emergency.${field}.name`);
        return (
          <div
            key={field}
            className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle py-4"
          >
            <WithHint about={name} hint={t(`emergency.${field}.hint`)}>
              <h3 className="text-body font-bold text-ink">{name}</h3>
            </WithHint>
            <div className="flex gap-2">
              <Button aria-label={`${t('emergency.set')}: ${name}`} onClick={() => setSetting(field)}>
                {t('emergency.set')}
              </Button>
              <Button aria-label={`${t('emergency.remove')}: ${name}`} onClick={() => setRemoving(field)}>
                {t('emergency.remove')}
              </Button>
            </div>
          </div>
        );
      })}
      {setting && <SetPassword field={setting} onClose={() => setSetting(null)} />}
      {removing && <RemovePassword field={removing} onClose={() => setRemoving(null)} />}
    </Card>
  );
}

/** What follows a change: one line whatever happened, and for the unlock password an ordinary session again. */
function useSaved(field: Field, onClose: () => void) {
  const { t } = useTranslation('access');
  const { noteAccess } = useAuth();
  const { notify } = useToast();
  const forget = useForgetHidden();
  return () => {
    onClose();
    notify(t('emergency.saved'), { tone: 'success' });
    if (field !== 'pwd_root') return;
    noteAccess?.('standard');
    forget();
  };
}

function Failed({ error }: { error: Error | null }) {
  const { t } = useTranslation('access');
  if (!error || isAboutPassword(error)) return null;
  return (
    <p role="alert" className="text-body text-danger">
      {error.message === 'Each password must be different'
        ? t('emergency.different')
        : changeFailed(t('app.failed'), error)}
    </p>
  );
}

function SetPassword({ field, onClose }: { field: Field; onClose: () => void }) {
  const { t } = useTranslation(['access', 'ui', 'nuke', 'invitations']);
  const save = useSetHiddenPasswords();
  const saved = useSaved(field, onClose);
  const [chosen, setChosen] = useState('');
  const [again, setAgain] = useState('');
  const [own, setOwn] = useState('');
  const [typed, setTyped] = useState('');
  const destroys = field !== 'pwd_root';
  const phrase = t('nuke:dualAuth.requestModal.phrase');
  const ready = [...chosen].length >= 8 && again === chosen && own !== '' && (!destroys || typed === phrase);
  const form = 'set-emergency-password';

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready && !save.isPending) save.mutate({ current_password: own, [field]: chosen }, { onSuccess: saved });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t(`emergency.${field}.name`)}
      hint={destroys ? undefined : t(`emergency.${field}.hint`)}
      description={destroys ? `${t(`emergency.${field}.hint`)} ${t('emergency.final')}` : undefined}
      footer={
        <>
          <Button onClick={onClose}>{t('ui:dialog.cancel')}</Button>
          <Button
            type="submit"
            form={form}
            variant={destroys ? 'danger' : 'primary'}
            loading={save.isPending}
            disabled={!ready}
          >
            {t('emergency.set')}
          </Button>
        </>
      }
    >
      <form id={form} className="flex flex-col gap-4" onSubmit={submit}>
        <FormField label={t('ui:passwordNote.chosen')} note={t('ui:passwordNote.hint')} required>
          <Input
            type="password"
            autoComplete="new-password"
            value={chosen}
            onChange={(e) => setChosen(e.target.value)}
          />
        </FormField>
        <FormField
          label={t('invitations:accept.repeat')}
          error={again && again !== chosen ? t('invitations:accept.errors.mismatch') : null}
          required
        >
          <Input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        </FormField>
        <OwnPasswordField label={t('ui:passwordNote.now')} value={own} onChange={setOwn} error={save.error} />
        {destroys && <PhraseField phrase={phrase} value={typed} onChange={setTyped} />}
        <Failed error={save.error} />
      </form>
    </Dialog>
  );
}

function RemovePassword({ field, onClose }: { field: Field; onClose: () => void }) {
  const { t } = useTranslation('access');
  const save = useSetHiddenPasswords();
  const saved = useSaved(field, onClose);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('emergency.removeTitle', { name: t(`emergency.${field}.name`) })}
      description={t(field === 'pwd_root' ? 'emergency.removeRoot' : 'emergency.removeBody')}
      confirmLabel={t('emergency.remove')}
      tone="danger"
      askPassword
      passwordError={save.error}
      busy={save.isPending}
      onConfirm={(password) => save.mutate({ current_password: password, remove: [field] }, { onSuccess: saved })}
    >
      <Failed error={save.error} />
    </ConfirmDialog>
  );
}
