import { useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';

import AuthContext from '../../../context/AuthContext';
import { changeFailed } from '../../../services/because';
import { useShareSegment, useUnshareSegment, useUpdateCompartment } from '../../../services/queries/compartments';
import { useMembers } from '../../../services/queries/members';
import { effectiveRole, mayDecideAccess } from '../../../services/roles';
import type { Compartment } from '../../../services/types';
import { Button } from '../../../ui/Button';
import { ConfirmDialog } from '../../../ui/ConfirmDialog';
import { Dialog } from '../../../ui/Dialog';
import { FormField } from '../../../ui/FormField';
import { Select } from '../../../ui/Select';
import { useToast } from '../../../ui/Toast';

/** What can be done to hide a segment or to pass it on. Drawn only while the session has the hidden ones open. */
export default function HiddenActions({ segment }: { segment: Compartment }) {
  const { t } = useTranslation('subnets');
  const user = useContext(AuthContext)?.user ?? null;
  const { notify } = useToast();
  const update = useUpdateCompartment();
  const unshare = useUnshareSegment();
  const [asking, setAsking] = useState<'toggle' | 'share' | 'unshare' | null>(null);
  if (effectiveRole(user) === 'auditor') return null;

  const { id, name, is_hidden: hidden } = segment;
  const mayShare = hidden && mayDecideAccess(user);
  const toggle = hidden ? 'show' : 'hide';
  const close = () => {
    setAsking(null);
    update.reset();
    unshare.reset();
  };
  const saved = () => {
    close();
    notify(t('done.saved'), { tone: 'success' });
  };
  const button = (label: string, opens: 'toggle' | 'share' | 'unshare') => (
    <Button variant="ghost" size="sm" onClick={() => setAsking(opens)}>
      {label}
    </Button>
  );
  const failure = (error: unknown) =>
    error ? (
      <p role="alert" className="text-body text-danger">
        {changeFailed(t('failed'), error)}
      </p>
    ) : null;

  return (
    <>
      {button(t(`hidden.${toggle}`), 'toggle')}
      {mayShare && button(t('hidden.share'), 'share')}
      {mayShare && button(t('hidden.unshare'), 'unshare')}
      <ConfirmDialog
        open={asking === 'toggle'}
        onOpenChange={(open) => !open && close()}
        title={t(`hidden.${toggle}Title`, { name })}
        description={t(`hidden.${toggle}Body`)}
        confirmLabel={t(`hidden.${toggle}`)}
        busy={update.isPending}
        onConfirm={() => update.mutate({ id, is_hidden: !hidden }, { onSuccess: saved })}
      >
        {failure(update.error)}
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === 'unshare'}
        onOpenChange={(open) => !open && close()}
        title={t('hidden.unshareTitle', { name })}
        description={t('hidden.unshareBody')}
        confirmLabel={t('hidden.unshare')}
        busy={unshare.isPending}
        onConfirm={() => unshare.mutate(id, { onSuccess: saved })}
      >
        {failure(unshare.error)}
      </ConfirmDialog>
      {asking === 'share' && <Share segment={segment} onClose={close} />}
    </>
  );
}

function Share({ segment, onClose }: { segment: Compartment; onClose: () => void }) {
  const { t } = useTranslation(['subnets', 'ui']);
  const user = useContext(AuthContext)?.user;
  const members = useMembers((user?.organization_id as string | undefined) ?? null);
  const share = useShareSegment();
  const [person, setPerson] = useState('');
  const options = (members.data ?? [])
    .filter((m) => m.user_id !== user?.id)
    .map((m) => ({ value: m.user_id, label: m.username }));
  const error = share.error ?? members.error;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('hidden.shareTitle', { name: segment.name })}
      footer={
        <>
          <Button onClick={onClose}>{t(share.isSuccess ? 'ui:dialog.close' : 'ui:dialog.cancel')}</Button>
          {!share.isSuccess && (
            <Button
              variant="primary"
              loading={share.isPending}
              disabled={!person}
              onClick={() => share.mutate({ id: segment.id, userId: person })}
            >
              {t('hidden.share')}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormField label={t('hidden.person')}>
          <Select
            value={person}
            onValueChange={(next) => {
              setPerson(next);
              share.reset();
            }}
            options={options}
          />
        </FormField>
        {share.isSuccess && (
          <p role="status" className="text-body text-content">
            {t('hidden.shared')}
          </p>
        )}
        {error && (
          <p role="alert" className="text-body text-danger">
            {changeFailed(t('failed'), error)}
          </p>
        )}
      </div>
    </Dialog>
  );
}
