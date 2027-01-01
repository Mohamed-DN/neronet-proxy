import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDateTime } from '../../i18n/format';
import { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import { useDeviceList, useHandInList, useRemoveList } from '../../services/queries/deviceList';
import { canChooseGateway, effectiveRole, type RoleUser } from '../../services/roles';
import { SIGNER_DOWNLOAD, signerAddress, takeSignedList } from '../../services/signing';
import { Button, Card, CardHeader, ConfirmDialog, Dialog, ErrorState, Skeleton } from '../../ui';

const REFUSALS = ['invalid_list', 'other_organization', 'older_list'] as const;

function save(name: string, content: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(content)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** The owner's signed list of devices (ADR 0047): signed by a program on their own computer, handed in here. */
export function SignedListCard({ orgId, user }: { orgId: string; user: RoleUser | null }) {
  const { t, i18n } = useTranslation('settings');
  const may = canChooseGateway(user);
  const list = useDeviceList(orgId, may);
  const handIn = useHandInList(orgId);
  const remove = useRemoveList(orgId);
  const file = useRef<HTMLInputElement>(null);
  const [asking, setAsking] = useState(false);
  const [long, setLong] = useState(false);
  const [signing, setSigning] = useState(false);

  const { mutate } = handIn;
  useEffect(() => {
    const signed = may ? takeSignedList() : null;
    if (signed) mutate(signed);
  }, [may, mutate]);

  if (!may) return null;
  const { data } = list;
  const waiting = data?.waiting;
  const changes = waiting ? (['new', 'changed', 'removed'] as const).filter((kind) => waiting[kind].length > 0) : [];
  const code = handIn.error instanceof ApiError ? handIn.error.code : null;
  const refused = REFUSALS.find((one) => one === code);

  return (
    <Card>
      <CardHeader as="h2" title={t('signed.title')} hint={t('signed.body')} />
      {list.isLoading ? (
        <Skeleton lines={3} />
      ) : list.isError || !data ? (
        <ErrorState title={t('signed.loadError')} error={list.error} onRetry={() => list.refetch()} />
      ) : (
        <div className="space-y-4">
          {data.uploaded_at ? (
            <p className="text-body text-content">
              {t('signed.since', { when: formatDateTime(i18n.language, data.uploaded_at) })}
            </p>
          ) : (
            <p className="text-body text-content">{t('signed.none')}</p>
          )}
          {data.uploaded_at && data.checked_by?.length === 0 && (
            <p className="text-body text-warning">{t('signed.nobodyChecks')}</p>
          )}
          {data.checked_by && data.checked_by.length > 0 && (
            <p className="text-body text-muted">{t('signed.checkedBy', { names: data.checked_by.join(', ') })}</p>
          )}
          {changes.length > 0 && waiting && (
            <div className="rounded-control bg-warning-subtle p-3 text-body text-content">
              <p className="font-bold">{t('signed.again')}</p>
              <ul className="mt-1">
                {changes.map((kind) => (
                  <li key={kind}>{t(`signed.${kind}`, { names: waiting[kind].join(', ') })}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex flex-wrap gap-3">
            <Button onClick={() => setSigning(true)}>{t('signed.sign')}</Button>
            <Button variant="secondary" onClick={() => save('devices.json', data)}>
              {t('signed.download')}
            </Button>
            <Button variant="secondary" loading={handIn.isPending} onClick={() => file.current?.click()}>
              {t('signed.handIn')}
            </Button>
            {data.uploaded_at && ['super-admin', 'owner', 'admin'].includes(effectiveRole(user) ?? '') && (
              <Button
                variant="secondary"
                aria-label={`${t('signed.remove')}: ${t('signed.title')}`}
                onClick={() => setAsking(true)}
              >
                {t('signed.remove')}
              </Button>
            )}
          </div>
          <input
            ref={file}
            type="file"
            accept=".json,application/json"
            hidden
            aria-label={t('signed.handIn')}
            onChange={async (event) => {
              const chosen = event.target.files?.[0];
              event.target.value = '';
              // The program ends its files with a new line, which is not part of what the nodes are sent.
              if (chosen) mutate((await chosen.text()).trim());
            }}
          />
          {long && (
            <p role="alert" className="text-body text-danger">
              {t('signed.long')}
            </p>
          )}
          {handIn.isSuccess && (
            <p role="status" className="text-body font-medium text-success">
              {t('signed.done')}
            </p>
          )}
          {handIn.isError && (
            <p role="alert" className="text-body text-danger">
              {refused ? t(`signed.${refused}`) : because(t('failed'), handIn.error)}
            </p>
          )}
          {remove.isError && (
            <p role="alert" className="text-body text-danger">
              {because(t('failed'), remove.error)}
            </p>
          )}
        </div>
      )}
      {/* No page can see whether a program is open, and the address of one that is not leads nowhere. */}
      <Dialog
        open={signing}
        onOpenChange={setSigning}
        title={t('signed.sign')}
        hint={t('signed.program')}
        description={t('signed.first')}
        footer={
          <>
            <Button variant="secondary" onClick={() => setSigning(false)}>
              {t('ui:dialog.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                const address = data ? signerAddress(data) : null;
                setLong(!address);
                setSigning(false);
                if (address) window.location.assign(address);
              }}
            >
              {t('signed.continue')}
            </Button>
          </>
        }
      >
        <a
          href={SIGNER_DOWNLOAD}
          target="_blank"
          rel="noreferrer"
          className="text-body text-accent underline underline-offset-2"
        >
          {t('signed.get')}
        </a>
      </Dialog>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('signed.removeTitle')}
        description={t('signed.removeBody')}
        confirmLabel={t('signed.remove')}
        tone="danger"
        busy={remove.isPending}
        onConfirm={() => remove.mutate(undefined, { onSettled: () => setAsking(false) })}
      />
    </Card>
  );
}
