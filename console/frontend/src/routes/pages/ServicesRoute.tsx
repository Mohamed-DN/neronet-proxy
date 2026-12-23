import { useContext, useState } from 'react';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import AuthContext from '../../context/AuthContext';
import { useNodes } from '../../services/queries';
import { usePeople } from '../../services/queries/members';
import {
  useDeleteService,
  useServices,
  useWithdrawAccess,
  type NetworkService,
  type ServiceAccess
} from '../../services/queries/services';
import { mayDecideAccess } from '../../services/roles';
import { Button, ConfirmDialog, EmptyState, ErrorState, PageHeader, Skeleton, useToast } from '../../ui';
import { GiveAccessDialog } from './services/GiveAccessDialog';
import { Refusal } from './services/Refusal';
import { ServiceCard, accessName } from './services/ServiceCard';
import { ServiceDialog } from './services/ServiceDialog';
import { WaitingRequests } from './services/WaitingRequests';

type Open =
  | { what: 'add' }
  | { what: 'edit' | 'give' | 'remove'; service: NetworkService }
  | { what: 'withdraw'; service: NetworkService; access: ServiceAccess };

/** Services (ADR 0053): what runs on the devices, by name, and who may use each one until when. */
export default function ServicesRoute() {
  const { t } = useTranslation(['services', 'ui']);
  const auth = useContext(AuthContext);
  const mayDecide = mayDecideAccess(auth?.user ?? null);
  const { notify } = useToast();

  const services = useServices();
  const { data: nodes = [] } = useNodes();
  const people = usePeople(auth?.user);
  const remove = useDeleteService();
  const withdraw = useWithdrawAccess();
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);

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
  const leaving = open?.what === 'withdraw' ? { who: accessName(t, open.access), name: open.service.name } : null;

  return (
    <div className="space-y-6">
      <PageHeader title={t('title')} description={t('description')} primaryAction={list.length > 0 ? add : undefined} />

      {services.isPending ? (
        <Skeleton lines={6} />
      ) : services.isError ? (
        <ErrorState title={t('loadFailed')} error={services.error} onRetry={() => void services.refetch()} />
      ) : list.length === 0 ? (
        <EmptyState title={t('empty.title')} body={t('empty.body')} action={add || undefined} />
      ) : (
        <div className="space-y-4">
          <WaitingRequests services={list} mayDecide={mayDecide} />
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
            {list.map((service) => (
              <ServiceCard
                key={service.id}
                service={service}
                mayDecide={mayDecide}
                onGive={() => ask({ what: 'give', service })}
                onEdit={() => ask({ what: 'edit', service })}
                onRemove={() => ask({ what: 'remove', service })}
                onWithdraw={(access) => ask({ what: 'withdraw', service, access })}
              />
            ))}
          </div>
        </div>
      )}

      {(open?.what === 'add' || open?.what === 'edit') && (
        <ServiceDialog
          service={open.what === 'edit' ? open.service : undefined}
          people={people}
          nodes={nodes}
          onClose={close}
          onSaved={(name) => {
            close();
            notify(t('saved', { name }), { tone: 'success' });
          }}
        />
      )}
      {open?.what === 'give' && (
        <GiveAccessDialog service={open.service} people={people} nodes={nodes} onClose={close} />
      )}
      <ConfirmDialog
        open={open?.what === 'remove'}
        onOpenChange={(next) => !next && !remove.isPending && close()}
        title={open?.what === 'remove' ? t('remove.title', { name: open.service.name }) : ''}
        description={t(open?.what === 'remove' && open.service.lan_host ? 'remove.lanBody' : 'remove.body')}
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
          withdraw.mutate({ service: open.service.id, access: open.access.id }, { onSuccess: close })
        }
      >
        <Refusal error={withdraw.error} />
      </ConfirmDialog>
    </div>
  );
}
