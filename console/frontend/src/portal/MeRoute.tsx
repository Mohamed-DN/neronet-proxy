import { Suspense, lazy, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { TriangleAlert } from '../ui/icons';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { ApiError } from '../services/apiClient';
import { because } from '../services/because';
import { useSetOnlyMe } from '../services/queries/devices';
import { isProfileGateway, useDeleteOwnDevice, useNodes } from '../services/queries/nodes';
import type { MeshNode } from '../services/types';
import type { Replaced } from './AddDeviceRoute';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { cn } from '../ui/cn';
import { PageHeader } from '../ui/PageHeader';
import { EmptyState, ErrorState, Skeleton } from '../ui/States';
import { useLayoutSize } from '../ui/useLayoutSize';
import { useToast } from '../ui/Toast';
import { deviceStatus } from './deviceStatus';
import { DeviceList } from './DeviceList';
import DownloadApps from './DownloadApps';
import { HomeScreenHint } from './HomeScreenHint';
import SignedInApps from './SignedInApps';

// Its own piece: most people never connect one.
const MyAccessCard = lazy(() => import('../components/MyAccessCard'));
const SharedAccountCard = lazy(() => import('../components/SharedAccountCard'));
const EmergencyPasswordsCard = lazy(() => import('../components/EmergencyPasswordsCard'));
const DeadManCard = lazy(() => import('../components/DeadManCard'));
const DeleteAccountCard = lazy(() => import('../components/DeleteAccountCard'));

// Drawn after the devices, so it does not weigh on the first load of a phone.
const OwnDevices = lazy(() => import('./OwnDevices'));
const NamesSeen = lazy(() => import('./NamesSeen'));
const MyServices = lazy(() => import('./MyServices'));
const MySpaces = lazy(() => import('./MySpaces'));

const PRIMARY_LARGE =
  'inline-flex h-11 items-center justify-center gap-2 rounded-control border border-transparent bg-accent px-4 text-body font-medium text-accent-contrast hover:bg-accent-strong focus-visible:outline-focus';

/**
 * The phone-first page: the person's own devices, whether any is blocked, a
 * small picture of them, the way to add one, and the apps to install. The
 * server returns the whole organisation to some roles, so the list is filtered
 * to the signed-in person here.
 */
export default function MeRoute() {
  const { t } = useTranslation('portal');
  const { user } = useAuth();
  const nodes = useNodes();
  const phone = useLayoutSize() === 'phone';
  const now = Date.now();
  const { notify } = useToast();
  const removeDevice = useDeleteOwnDevice();
  const setOnlyMe = useSetOnlyMe();
  const navigate = useNavigate();
  const [removingNode, setRemoving] = useState<MeshNode | null>(null);
  const [removeFailed, setRemoveFailed] = useState<string | null>(null);
  const removingName = removingNode ? (removingNode.name ?? removingNode.hostname ?? t('me.unnamed')) : '';

  const confirmRemove = () => {
    if (!removingNode) return;
    const name = removingName;
    setRemoveFailed(null);
    removeDevice.mutate(removingNode.id, {
      onSuccess: () => {
        setRemoving(null);
        notify(t('me.remove.done', { name }), { tone: 'success' });
      },
      onError: (error) =>
        setRemoveFailed(
          error instanceof ApiError && error.code === 'profile_gateway_in_use'
            ? t('me.remove.gatewayInUse', { name })
            : error instanceof ApiError && error.code === 'device_blocked'
              ? t('me.remove.deviceBlocked', { name })
              : because(t('me.remove.failed', { name }), error)
        )
    });
  };

  const saveOnlyMe = (node: MeshNode, onlyMe: boolean) =>
    setOnlyMe.mutate(
      { id: node.id, onlyMe },
      {
        onError: (error) =>
          notify(
            error instanceof ApiError && error.code === 'person_named_by_admin'
              ? t('me.onlyMe.namedByAdmin')
              : because(t('me.onlyMe.failed'), error),
            { tone: 'danger' }
          )
      }
    );

  // The gateway that serves the organisation's WireGuard profiles is infrastructure, not
  // a personal device: removing it would cut every profile device, so it is not listed here.
  const mine = useMemo(
    () =>
      user
        ? (nodes.data ?? []).filter((node) => node.user_id === user.id && !isProfileGateway(node) && !node.pass_ends_at)
        : [],
    [nodes.data, user]
  );
  const statuses = mine.map((node) => ({ node, status: deviceStatus(node, now) }));
  const blocked = statuses.filter((s) => s.status === 'blocked').length;

  const hasList = !nodes.isPending && !nodes.isError && mine.length > 0;

  const addLink = (
    <Link to="/me/add" className={PRIMARY_LARGE}>
      {t('me.add')}
    </Link>
  );

  return (
    <>
      <PageHeader title={t('me.title')} actions={hasList && !phone && addLink} className="mb-7" />

      {nodes.isPending ? (
        <div className="space-y-3">
          <Skeleton lines={3} />
          <p role="status" className="sr-only">
            {t('me.loading')}
          </p>
        </div>
      ) : nodes.isError ? (
        <ErrorState title={t('me.error.title')} error={nodes.error} onRetry={() => void nodes.refetch()} />
      ) : mine.length === 0 ? (
        <EmptyState title={t('me.empty.title')} body={t('me.empty.body')} action={addLink} />
      ) : (
        <>
          {blocked > 0 && (
            <p
              role="status"
              className="mb-6 flex items-start gap-2 rounded-card bg-warning-subtle p-3 text-body text-content"
            >
              <TriangleAlert aria-hidden="true" className="symbol-line text-warning" />
              <span>{t('me.blocked', { count: blocked })}</span>
            </p>
          )}

          <DeviceList
            devices={mine}
            now={now}
            onOnlyMe={saveOnlyMe}
            savingId={setOnlyMe.isPending ? setOnlyMe.variables.id : null}
            onRemove={(node) => {
              setRemoveFailed(null);
              setRemoving(node);
            }}
            // There is no way to issue a new access for an existing device, so the Add page makes a new one with the
            // old one's answers and removes the old one only after that.
            onRebuild={(node) =>
              navigate('/me/add', {
                state: {
                  replaces: node.id,
                  name: node.name,
                  onlyMe: node.only_me,
                  method: node.access_method,
                  exit: node.exit_node_id,
                  dnsName: node.dns_name
                } satisfies Replaced
              })
            }
          />
        </>
      )}

      <ConfirmDialog
        open={removingNode !== null}
        onOpenChange={(open) => {
          if (!open && !removeDevice.isPending) setRemoving(null);
        }}
        title={t('me.remove.title', { name: removingName })}
        description={t('me.remove.body', { name: removingName })}
        confirmLabel={t('me.remove.confirm')}
        tone="danger"
        busy={removeDevice.isPending}
        onConfirm={confirmRemove}
      >
        {removeFailed && (
          <p role="alert" className="rounded-control bg-danger-subtle p-3 text-caption text-danger">
            {removeFailed}
          </p>
        )}
      </ConfirmDialog>

      <Suspense fallback={null}>
        <OwnDevices />
        <MyServices />
        <NamesSeen />
        <MySpaces />
      </Suspense>

      <SignedInApps />

      <Suspense fallback={null}>
        <MyAccessCard className="mt-10" />
        <EmergencyPasswordsCard className="mt-10" />
        <DeadManCard className="mt-10" />
        <SharedAccountCard className="mt-10" />
        <DeleteAccountCard className="mt-10" />
      </Suspense>

      <HomeScreenHint />

      <DownloadApps />

      {/* The fixed bar repeats the empty state's own call to action, so it exists only with a list, and on a
          phone; elsewhere the action stands beside the title. PortalLayout leaves room for it under its footer. */}
      {hasList && phone && (
        <div className="fixed inset-x-0 bottom-0 z-sticky border-t border-border-subtle bg-surface-raised p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <div className="mx-auto flex w-full max-w-[640px]">
            <Link to="/me/add" className={cn(PRIMARY_LARGE, 'w-full')}>
              {t('me.add')}
            </Link>
          </div>
        </div>
      )}
    </>
  );
}
