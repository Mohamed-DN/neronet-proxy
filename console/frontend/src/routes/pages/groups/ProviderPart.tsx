import { useId, useState } from 'react';
import { KeyRound, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { formatDateTime } from '../../../i18n/format';
import { useTieGroup, type AccessGroup } from '../../../services/queries/groups';
import { Button, ConfirmDialog, Dialog, FormField, Input, OwnPasswordField } from '../../../ui';
import { isAboutPassword } from '../../../ui/OwnPasswordField';
import { GroupRefusal } from './GroupRefusal';

/** What NeroID puts in front of the name of every group that may open something here. */
const PREFIX = 'nero_neronet_open_';

/** Which group of NeroID fills this one, and what is wrong with that now. */
export function ProviderState({ provider }: { provider: NonNullable<AccessGroup['provider']> }) {
  const { t, i18n } = useTranslation('groups');
  return (
    <div className="space-y-1 text-body">
      <p className="flex items-center gap-2 text-content">
        <KeyRound aria-hidden="true" className="h-4 w-4 shrink-0 text-ink-muted" />
        <span className="min-w-0 break-words">{t('provider.from', { name: provider.name })}</span>
      </p>
      {provider.state !== 'fine' && (
        <p className="flex items-center gap-2 text-warning">
          <TriangleAlert aria-hidden="true" className="h-4 w-4 shrink-0" />
          {t(`provider.${provider.state}`, {
            when: provider.answered_at ? formatDateTime(i18n.language, provider.answered_at) : ''
          })}
        </p>
      )}
    </div>
  );
}

/** Lets NeroID fill a group, or no longer. */
export function ProviderDialog({ group, onClose }: { group: AccessGroup; onClose: () => void }) {
  const { t } = useTranslation(['groups', 'ui']);
  const formId = useId();
  const tie = useTieGroup();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const busy = tie.isPending;
  const refusal = isAboutPassword(tie.error) ? null : <GroupRefusal error={tie.error} />;
  const send = (to: string | null, current_password: string) =>
    tie.mutate({ id: group.id, name: to, current_password }, { onSuccess: onClose });

  if (group.provider) {
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => !open && !busy && onClose()}
        title={t('provider.endTitle', { name: group.name })}
        description={t('provider.endBody')}
        confirmLabel={t('provider.endConfirm')}
        tone="danger"
        askPassword
        passwordError={tie.error}
        busy={busy}
        onConfirm={(typed) => send(null, typed)}
      >
        {refusal}
      </ConfirmDialog>
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={t('provider.title', { name: group.name })}
      description={t('provider.body')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('ui:dialog.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={busy} disabled={name === ''}>
            {t('provider.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && name) send(name, password);
        }}
      >
        <FormField
          label={t('provider.name')}
          hint={t('provider.nameHint', { full: `${PREFIX}${name || '…'}` })}
          required
        >
          <Input
            value={name}
            maxLength={40}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            // Pasted whole, as NeroID shows it, it is the same group.
            onChange={(e) => setName(e.target.value.trim().toLowerCase().replace(PREFIX, '').split('@')[0] ?? '')}
          />
        </FormField>
        <OwnPasswordField optional value={password} onChange={setPassword} error={tie.error} />
        {refusal}
      </form>
    </Dialog>
  );
}
