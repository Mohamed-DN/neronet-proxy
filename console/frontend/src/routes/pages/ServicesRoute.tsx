import { Suspense, lazy, useContext, useState } from 'react';
import { Plus, TriangleAlert } from '../../ui/icons';
import { useTranslation } from 'react-i18next';

import AuthContext from '../../context/AuthContext';
import { useNodes } from '../../services/queries';
import { useLinks } from '../../services/queries/links';
import { usePeople } from '../../services/queries/members';
import {
  useDeleteService,
  useServices,
  useWithdrawAccess,
  type NetworkService,
  type ServiceAccess
} from '../../services/queries/services';
import { mayDecideAccess } from '../../services/roles';
import {
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  PageHeader,
  ReloadFailed,
  Skeleton,
  cn,
  useToast
} from '../../ui';
import { DoorCard } from './services/DoorCard';
import { GiveAccessDialog } from './services/GiveAccessDialog';
import { HomeNetworks } from './services/HomeNetworks';
import { EntranceCard, NewLinkDialog, ServiceLinks } from './services/Links';
import { NetworkDialog } from './services/NetworkDialog';
import { Refusal } from './services/Refusal';
import { SERVICE_COLUMNS, ServiceCard, accessName } from './services/ServiceCard';
import { ServiceDialog } from './services/ServiceDialog';
import { Troubles } from './services/Troubles';
import { WaitingRequests } from './services/WaitingRequests';
import { isHome, type Offer } from './services/homeModel';

const FileServers = lazy(() => import('./services/FileServers'));

type Open =
  | { what: 'add' }
  | { what: 'network'; offer: Offer }
  | { what: 'edit' | 'give' | 'link' | 'remove'; service: NetworkService }
  | { what: 'withdraw'; service: NetworkService; access: ServiceAccess };

/** Services (ADR 0053): what runs on the devices, by name, and who may use each one until when. */
export default function ServicesRoute() {
  // The last three are for the dialog of a link: asked for only there, the page would blink when it opens.
  const { t } = useTranslation(['services', 'ui', 'links', 'nodes', 'portal']);
  const auth = useContext(AuthContext);
  const mayDecide = mayDecideAccess(auth?.user ?? null);
  const { notify } = useToast();

  const services = useServices();
  const links = useLinks(mayDecide).data;
  const { data: nodes = [] } = useNodes();
  const people = usePeople(auth?.user);
  const remove = useDeleteService();
  const withdraw = useWithdrawAccess();
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  const saved = (name: string) => {
    close();
    notify(t('saved', { name }), { tone: 'success' });
  };

  const ask = (next: Open) => {
    remove.reset();
    withdraw.reset();
    setOpen(next);
  };

  const add = mayDecide && (
    <Button variant="primary" icon={Plus} onClick={() => ask({ what: 'add' })}>
      {t('add')}
    </Button>
  );
  const list = services.data ?? [];
  const homes = mayDecide && services.isSuccess && (
    <Card className="divide-y divide-border-subtle py-2 md:py-2">
      <HomeNetworks nodes={nodes} services={list} onOpen={(offer) => ask({ what: 'network', offer })} />
      <DoorCard />
      <EntranceCard />
    </Card>
  );
  // A whole network has a form of its own.
  const home = open?.what === 'edit' && isHome(open.service) ? open.service : null;
  const leaving = open?.what === 'withdraw' ? { who: accessName(t, open.access), name: open.service.name } : null;

  // One line above the list, not one in every card: the same devices are behind for every service.
  const outdated = [...new Set(list.filter((s) => s.host).flatMap((s) => s.outdated ?? []))];

  return (
    <div className="space-y-6">
      <PageHeader title={t('title')} hint={t('description')} primaryAction={list.length > 0 ? add : undefined} />

      {services.isError && services.data && (
        <ReloadFailed title={t('loadFailed')} error={services.error} onRetry={() => void services.refetch()} />
      )}

      <WaitingRequests services={list} mayDecide={mayDecide} />

      {services.isPending ? (
        <Skeleton lines={6} />
      ) : services.isError && !services.data ? (
        <ErrorState title={t('loadFailed')} error={services.error} onRetry={() => void services.refetch()} />
      ) : list.length === 0 ? (
        <EmptyState title={t('empty.title')} body={t('empty.body')} action={add || undefined} />
      ) : (
        <div className="space-y-6">
          {outdated.length > 0 && (
            <p className="flex max-w-prose items-start gap-2 text-body text-warning">
              <TriangleAlert aria-hidden="true" className="symbol-line" />
              {t('card.nameWaits', { devices: outdated.join(', ') })}
            </p>
          )}
          <Troubles services={list} mayDecide={mayDecide} />
          <Card className="py-2 md:py-3">
            <p
              aria-hidden="true"
              className={cn(SERVICE_COLUMNS, 'border-b-2 border-ink py-2 text-caption text-ink-muted max-xl:hidden')}
            >
              <span>{t('card.service')}</span>
              <span>{t('card.address')}</span>
              <span>{t('card.who')}</span>
            </p>
            <ul className="divide-y divide-border-subtle">
              {list.map((service) => (
                <ServiceCard
                  key={service.id}
                  service={service}
                  mayDecide={mayDecide}
                  onGive={() => ask({ what: 'give', service })}
                  onEdit={() => ask({ what: 'edit', service })}
                  onRemove={() => ask({ what: 'remove', service })}
                  onWithdraw={(access) => ask({ what: 'withdraw', service, access })}
                  onLink={links && (() => ask({ what: 'link', service }))}
                  links={links && <ServiceLinks service={service} links={links} />}
                />
              ))}
            </ul>
          </Card>
        </div>
      )}

      {services.data && (
        <Suspense fallback={null}>
          <FileServers services={list} people={people} mayDecide={mayDecide} />
        </Suspense>
      )}

      {homes}

      {(open?.what === 'network' || home) && (
        <NetworkDialog
          {...(home ? { home } : { offer: (open as { offer: Offer }).offer })}
          people={people}
          nodes={nodes}
          services={list}
          onClose={close}
          onSaved={saved}
        />
      )}
      {(open?.what === 'add' || (open?.what === 'edit' && !home)) && (
        <ServiceDialog
          service={open.what === 'edit' ? open.service : undefined}
          people={people}
          nodes={nodes}
          onClose={close}
          onSaved={saved}
        />
      )}
      {open?.what === 'give' && (
        <GiveAccessDialog service={open.service} people={people} nodes={nodes} onClose={close} />
      )}
      {open?.what === 'link' && <NewLinkDialog service={open.service} onClose={close} />}
      <ConfirmDialog
        open={open?.what === 'remove'}
        onOpenChange={(next) => !next && !remove.isPending && close()}
        title={open?.what === 'remove' ? t('remove.title', { name: open.service.name }) : ''}
        description={t(
          open?.what !== 'remove'
            ? 'remove.body'
            : isHome(open.service)
              ? 'remove.networkBody'
              : open.service.lan_host
                ? 'remove.lanBody'
                : 'remove.body'
        )}
        confirmLabel={t('remove.confirm')}
        tone="danger"
        busy={remove.isPending}
        onConfirm={() => open?.what === 'remove' && remove.mutate(open.service.id, { onSuccess: close })}
      >
        <Refusal error={remove.error} />
      </ConfirmDialog>
      <ConfirmDialog
        open={leaving !== null}
        onOpenChange={(next) => !next && !withdraw.isPending && close()}
        title={leaving ? t('withdraw.title', leaving) : ''}
        description={t('withdraw.body')}
        confirmLabel={t('withdraw.confirm')}
        tone="danger"
        busy={withdraw.isPending}
        onConfirm={() =>
          open?.what === 'withdraw' &&
          withdraw.mutate(
            { service: open.service.id, access: open.access.id },
            {
              onSuccess: (res) => {
                close();
                const still = res?.still_in?.map((g) => g.name).join(', ');
                if (still) notify(t('withdraw.still', { ...leaving, groups: still }), { tone: 'info' });
              }
            }
          )
        }
      >
        <Refusal error={withdraw.error} />
      </ConfirmDialog>
    </div>
  );
}
