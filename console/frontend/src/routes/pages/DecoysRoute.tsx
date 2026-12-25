import { useContext, useState } from 'react';
import { ChevronRight, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import AuthContext from '../../context/AuthContext';
import { ROUTES } from '../paths';
import { formatDateTime } from '../../i18n/format';
import { useBlockDevice } from '../../services/queries/risk';
import { useDecoys, useRemoveDecoy, useWatchAgain, type Decoy, type DecoyTouch } from '../../services/queries/decoys';
import { mayDecideAccess } from '../../services/roles';
import {
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  IconButton,
  PageHeader,
  Skeleton,
  useToast
} from '../../ui';
import { Attempts } from './decoys/Attempts';
import { DecoyRefusal } from './decoys/DecoyRefusal';
import { PlaceDecoyDialog } from './decoys/PlaceDecoyDialog';

type Open = { what: 'place' } | { what: 'remove'; decoy: Decoy } | { what: 'block'; touch: DecoyTouch };

/** Decoys (ADR 0055): doors nobody has a reason to touch, and who touched one. */
export default function DecoysRoute() {
  const { t, i18n } = useTranslation(['decoys', 'ui']);
  const auth = useContext(AuthContext);
  const mayDecide = mayDecideAccess(auth?.user ?? null);
  const { notify } = useToast();
  const query = useDecoys();
  const remove = useRemoveDecoy();
  const watch = useWatchAgain();
  const block = useBlockDevice();
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  const ask = (next: Open) => {
    remove.reset();
    block.reset();
    setOpen(next);
  };

  const { decoys, touches, devices, expected } = query.data ?? { decoys: [], touches: [], devices: [], expected: [] };
  const waiting = touches.filter((touch) => !touch.reviewed_at);
  const past = touches.filter((touch) => touch.reviewed_at);
  const canPlace = devices.some((device) => device.can_hold);
  const place = mayDecide && canPlace && (
    <Button variant="primary" icon={Plus} onClick={() => ask({ what: 'place' })}>
      {t('place')}
    </Button>
  );
  const suspect = open?.what === 'block' ? (open.touch.source_name ?? '') : '';

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('title')}
        hint={t('description')}
        primaryAction={decoys.length > 0 ? place || undefined : undefined}
      />

      {query.isPending ? (
        <Skeleton lines={6} />
      ) : query.isError ? (
        <ErrorState title={t('loadFailed')} error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <div className="space-y-4">
          <Attempts touches={waiting} mayDecide={mayDecide} onBlock={(touch) => ask({ what: 'block', touch })} />

          {decoys.length === 0 ? (
            <EmptyState
              title={t('empty.title')}
              body={canPlace ? t('empty.body') : undefined}
              hint={canPlace ? undefined : t('empty.noDevice')}
              action={
                canPlace ? (
                  place || undefined
                ) : (
                  <Link to={ROUTES.nodes} className="inline-flex min-h-11 items-center underline">
                    {t('empty.toDevices')}
                  </Link>
                )
              }
            />
          ) : (
            <Card>
              <CardHeader as="h2" title={t('list.title')} hint={t('list.body')} />
              <ul className="divide-y divide-border-subtle">
                {decoys.map((decoy) => (
                  <li key={decoy.id} className="flex items-center justify-between gap-3 py-2">
                    <div className="min-w-0">
                      <p className="break-words text-body text-content">
                        {t('list.line', { kind: t(`kind.${decoy.kind}`), device: decoy.device_name })}
                        <span className="ml-2 text-caption text-ink-muted">{t('list.port', { port: decoy.port })}</span>
                      </p>
                      <p className={`text-caption ${decoy.state === 'in_use' ? 'text-warning' : 'text-ink-muted'}`}>
                        {t(`state.${decoy.state}`)}
                      </p>
                    </div>
                    {mayDecide && (
                      <IconButton
                        icon={Trash2}
                        label={t('remove.named', { kind: t(`kind.${decoy.kind}`), device: decoy.device_name })}
                        variant="danger"
                        size="sm"
                        onClick={() => ask({ what: 'remove', decoy })}
                      />
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {expected.length > 0 && (
            <Card>
              <CardHeader as="h2" title={t('expected.title')} hint={t('expected.body')} />
              <ul className="divide-y divide-border-subtle">
                {expected.map((device) => (
                  <li key={device.id} className="flex items-center justify-between gap-3 py-2 text-body text-content">
                    <span className="min-w-0 break-words">{device.name}</span>
                    {mayDecide && (
                      <Button
                        size="sm"
                        disabled={watch.isPending}
                        onClick={() => watch.mutate(device.id)}
                        aria-label={t('expected.againNamed', { name: device.name })}
                      >
                        {t('expected.again')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
              <DecoyRefusal error={watch.error} />
            </Card>
          )}

          {past.length > 0 && (
            <details className="group">
              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 text-body text-ink-muted hover:text-ink xl:min-h-8">
                <ChevronRight aria-hidden="true" className="h-4 w-4 transition-transform group-open:rotate-90" />
                {t('past.title', { count: past.length })}
              </summary>
              <ul className="space-y-1 pt-2">
                {past.map((touch) => (
                  <li key={touch.id} className="text-body text-content">
                    {t(touch.spoke > 0 ? 'attempts.used' : 'attempts.looked', {
                      who: touch.source_name ?? t('attempts.somebody'),
                      kind: t(`as.${touch.kind}`),
                      device: touch.device_name
                    })}
                    <span className="ml-2 text-caption text-ink-muted">
                      {formatDateTime(i18n.language, touch.last_at)}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {open?.what === 'place' && <PlaceDecoyDialog devices={devices} onClose={close} />}
      <ConfirmDialog
        open={open?.what === 'remove'}
        onOpenChange={(next) => !next && !remove.isPending && close()}
        title={t('remove.title')}
        description={t('remove.body')}
        confirmLabel={t('remove.confirm')}
        tone="danger"
        busy={remove.isPending}
        onConfirm={() => open?.what === 'remove' && remove.mutate(open.decoy.id, { onSuccess: close })}
      >
        <DecoyRefusal error={remove.error} />
      </ConfirmDialog>
      <ConfirmDialog
        open={open?.what === 'block'}
        onOpenChange={(next) => !next && !block.isPending && close()}
        title={t('block.title', { who: suspect })}
        description={t('block.body')}
        confirmLabel={t('block.button')}
        tone="danger"
        busy={block.isPending}
        onConfirm={() => {
          if (open?.what !== 'block' || !open.touch.source_node_id) return;
          block.mutate(
            { id: open.touch.source_node_id, reason: t('block.reason', { device: open.touch.device_name }) },
            {
              onSuccess: () => {
                close();
                void query.refetch();
                notify(t('block.done', { who: suspect }), { tone: 'success' });
              }
            }
          );
        }}
      >
        <DecoyRefusal error={block.error} />
      </ConfirmDialog>
    </div>
  );
}
