import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDate } from '../../i18n/format';
import { useSharedAccount, useSharedConnection } from '../../services/queries/sharedSignIn';
import { useOrganization } from '../../services/queries/users';
import { Badge, Button, Card, CardHeader, CodeText, ErrorState, Skeleton } from '../../ui';
import { SharedConnectionDialog, type ConnectionStep } from './SharedConnectionDialog';

/** The connection of this server with NeroID: what it is trusted for, and every step that changes it. */
export function SharedConnectionCard({ orgId }: { orgId: string }) {
  const { t, i18n } = useTranslation(['signin', 'ui']);
  const connection = useSharedConnection(true);
  const account = useSharedAccount();
  const now = connection.data;
  const organization = useOrganization(now?.configured ? now.organization_id : orgId);
  const [step, setStep] = useState<ConnectionStep | null>(null);
  const heading = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);

  if (connection.isPending) return <Skeleton lines={3} />;
  // An older server does not know it.
  if (connection.isError && connection.error.status === 404) return null;
  if (!now) {
    return (
      <Card>
        <ErrorState
          title={t('connection.loadError')}
          error={connection.error}
          onRetry={() => void connection.refetch()}
        />
      </Card>
    );
  }

  const orgName = organization.data?.name ?? (now.configured ? now.organization_id : orgId);
  // NeroID has no say in itself: the server wants a session that began with a password here.
  const local = account.data?.this_session_is_shared !== true;
  const open = (next: ConnectionStep, label: string, variant: 'primary' | 'secondary' | 'danger' = 'secondary') => (
    <Button
      variant={variant}
      onClick={(event) => {
        opener.current = event.currentTarget;
        setStep(next);
      }}
    >
      {label}
    </Button>
  );

  return (
    <Card>
      <div ref={heading} tabIndex={-1} className="focus-visible:shadow-none focus-visible:outline-none">
        <CardHeader
          as="h2"
          title={t('connection.title')}
          hint={t('connection.body', { org: orgName })}
          description={now.configured && now.enabled ? t('connection.limits') : undefined}
          actions={
            now.configured ? (
              <Badge tone={now.enabled ? 'success' : 'neutral'}>
                {t(now.enabled ? 'connection.on' : 'connection.off')}
              </Badge>
            ) : null
          }
        />
      </div>
      <div className="space-y-5">
        {now.configured && now.enabled && <p className="text-body text-muted">{t('connection.newcomers')}</p>}
        {now.configured && (
          <>
            {now.trouble && (
              <p role="alert" className="rounded-control bg-danger-subtle p-3.5 text-body text-danger">
                {t(`connection.trouble.${now.trouble === 'new_key' ? 'new_key' : 'client_refused'}`, {
                  date: now.trouble_since ? formatDate(i18n.language, now.trouble_since) : ''
                })}
              </p>
            )}
            <dl className="grid gap-x-6 gap-y-3 text-body sm:grid-cols-[12rem_minmax(0,1fr)]">
              <dt className="text-muted">{t('connection.issuer')}</dt>
              <dd className="break-all text-content">{now.issuer_url}</dd>
              <dt className="text-muted">{t('connection.keys')}</dt>
              <dd className="space-y-1.5">
                {now.keys.map((key) => (
                  <CodeText key={key.thumbprint}>{key.thumbprint}</CodeText>
                ))}
              </dd>
              <dt className="text-muted">{t('connection.people')}</dt>
              <dd className="text-content">
                {t('connection.peopleCount', { count: now.people })}
                {now.people_without_password > 0 &&
                  ` ${t('connection.withoutPassword', { count: now.people_without_password })}`}
              </dd>
              <dt className="text-muted">{t('connection.passwords')}</dt>
              <dd className="text-content">
                {t(now.linked_use_password ? 'connection.passwordsYes' : 'connection.passwordsNo')}
              </dd>
            </dl>
          </>
        )}
        {!local ? (
          <p className="text-body text-warning">{t('connection.local')}</p>
        ) : !now.configured ? (
          open('setup', t('connection.setup'), 'primary')
        ) : (
          <div className="flex flex-wrap gap-2">
            {now.trouble === 'client_refused'
              ? open('secret', t('connection.secret'), 'primary')
              : open('keys', t('connection.checkKeys'), now.trouble ? 'primary' : 'secondary')}
            {open(now.enabled ? 'off' : 'on', t(now.enabled ? 'connection.turnOff' : 'connection.turnOn'))}
            {open(
              now.linked_use_password ? 'forbid' : 'allow',
              t(now.linked_use_password ? 'connection.forbid' : 'connection.allow')
            )}
            {now.trouble !== 'client_refused' && open('secret', t('connection.secret'))}
            {open('remove', t('connection.remove'), 'danger')}
          </div>
        )}
      </div>
      <SharedConnectionDialog
        step={step}
        connection={now}
        orgId={orgId}
        orgName={orgName}
        onClose={() => setStep(null)}
        // A step that went through may have taken its own button away.
        returnFocus={() => (opener.current?.isConnected ? opener.current : heading.current)}
      />
    </Card>
  );
}
