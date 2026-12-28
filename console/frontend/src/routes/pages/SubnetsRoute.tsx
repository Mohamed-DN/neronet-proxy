import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { changeFailed } from '../../services/because';
import { isDefaultCompartment, useCompartmentLabel } from '../../services/compartmentLabel';
import { Link2, Plus, Search, Trash2, Unlink, UserPlus, X } from 'lucide-react';

import HiddenSegmentsToggle, { useHiddenOpen } from '../../components/HiddenSegmentsToggle';
import HiddenActions from './subnets/HiddenActions';
import { PageFrame } from '../PageFrame';
import { PageHeader } from '../../ui/PageHeader';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Row, RowList } from '../../ui/RowList';
import { Checkbox } from '../../ui/Checkbox';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { Dialog } from '../../ui/Dialog';
import { FormField } from '../../ui/FormField';
import { Input } from '../../ui/Input';
import { Select } from '../../ui/Select';
import { EmptyState, ErrorState, Skeleton } from '../../ui/States';
import { useShell } from '../shell';
import { useToast } from '../../ui/Toast';

import {
  useCompartmentPeerings,
  useCompartments,
  useConnectCompartments,
  useCreateCompartment,
  useDeleteCompartment,
  useDisconnectCompartments,
  useMoveToCompartment,
  useTopology
} from '../../services/queries';
import type { Compartment, CompartmentPeering, TopologyNode } from '../../services/types';

const EMPTY_NODES: TopologyNode[] = [];
const EMPTY_COMPARTMENTS: Compartment[] = [];
const EMPTY_PEERINGS: CompartmentPeering[] = [];
// Device chips shown on a card before the rest collapse into "+N more".
const CHIP_LIMIT = 8;

interface Connection {
  peeringId: string;
  other: Compartment;
}

function isDefault(c: Compartment): boolean {
  return c.slug === 'default';
}

function FailureNote({ title, message }: { title: string; message: string }) {
  return (
    <div role="alert" className="rounded-card bg-danger-subtle p-4 text-danger">
      <p className="font-semibold">{title}</p>
      <p className="mt-1">{message}</p>
    </div>
  );
}

/** Checklist of devices with a search box. Used to fill a new sub-network and to add to one. */
function DevicePicker({
  nodes,
  selected,
  onChange,
  compartmentName
}: {
  nodes: TopologyNode[];
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  compartmentName: (id: string | null) => string;
}) {
  const { t } = useTranslation('subnets');
  const [query, setQuery] = useState('');

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return nodes;
    return nodes.filter((n) =>
      [n.name, n.country, n.overlay_ipv4 ?? ''].some((field) => (field ?? '').toLowerCase().includes(q))
    );
  }, [nodes, query]);

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('picker.search')}
          aria-label={t('picker.search')}
          className="pl-9"
        />
      </div>
      <div className="max-h-64 overflow-y-auto rounded-card border border-border">
        <ul className="divide-y divide-border">
          {visible.map((node) => (
            <li key={node.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <Checkbox
                id={`pick-${node.id}`}
                label={`${node.name || node.id}${node.country ? `, ${node.country}` : ''}`}
                checked={selected.has(node.id)}
                onChange={() => toggle(node.id)}
              />
              <span className="shrink-0 text-caption text-muted">
                {t('picker.currentlyIn', { name: compartmentName(node.compartment_id) })}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <span className="text-caption text-muted">{t('picker.selected', { count: selected.size })}</span>
    </div>
  );
}

export function SubnetsRoute() {
  const { t } = useTranslation('subnets');
  const { notify } = useToast();
  const shell = useShell();

  const compartmentsQuery = useCompartments();
  const topologyQuery = useTopology();
  const peeringsQuery = useCompartmentPeerings();

  // Until all three have answered nobody knows what is there: "none" would be a guess, and so would a segment on its own.
  const reads = [compartmentsQuery, topologyQuery, peeringsQuery];
  const unread = reads.filter((query) => query.data === undefined);
  const unreadError = unread.find((query) => query.isError)?.error;

  const createCompartment = useCreateCompartment();
  const deleteCompartment = useDeleteCompartment();
  const moveDevices = useMoveToCompartment();
  const connect = useConnectCompartments();
  const disconnect = useDisconnectCompartments();

  const labelOf = useCompartmentLabel();
  const rawCompartments = compartmentsQuery.data ?? EMPTY_COMPARTMENTS;
  // The default sub-network arrives with its database name; every name below is the displayed one.
  const compartments = useMemo(
    () => rawCompartments.map((c) => (isDefaultCompartment(c) ? { ...c, name: labelOf(c) } : c)),
    [rawCompartments, labelOf]
  );
  const nodes = topologyQuery.data?.nodes ?? EMPTY_NODES;
  const peerings = peeringsQuery.data ?? EMPTY_PEERINGS;

  // Dialog state: which one is open, and for which sub-network.
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newHidden, setNewHidden] = useState(false);
  const hiddenOpen = useHiddenOpen();
  const [nameError, setNameError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [addTarget, setAddTarget] = useState<Compartment | null>(null);
  const [connectFrom, setConnectFrom] = useState<Compartment | null>(null);
  const [connectTo, setConnectTo] = useState<string>('');
  const [deleteTarget, setDeleteTarget] = useState<Compartment | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const ordered = useMemo(
    () =>
      [...compartments].sort((a, b) =>
        isDefault(a) === isDefault(b) ? a.name.localeCompare(b.name) : isDefault(a) ? -1 : 1
      ),
    [compartments]
  );
  const defaultCompartment = ordered.find(isDefault) ?? null;
  const byId = useMemo(() => new Map(compartments.map((c) => [c.id, c])), [compartments]);

  // A node's compartment as the topology reports it: the one the policy compiler uses.
  const devicesOf = useMemo(() => {
    const map = new Map<string, TopologyNode[]>();
    for (const node of nodes) {
      const key = node.compartment_id && byId.has(node.compartment_id) ? node.compartment_id : defaultCompartment?.id;
      if (!key) continue;
      const list = map.get(key) ?? [];
      list.push(node);
      map.set(key, list);
    }
    return map;
  }, [nodes, byId, defaultCompartment]);

  const connectionsOf = useMemo(() => {
    const map = new Map<string, Connection[]>();
    for (const p of peerings) {
      if (p.policy !== 'allow') continue;
      const src = byId.get(p.src_compartment_id);
      const dst = byId.get(p.dst_compartment_id);
      if (!src || !dst) continue;
      map.set(src.id, [...(map.get(src.id) ?? []), { peeringId: p.id, other: dst }]);
      map.set(dst.id, [...(map.get(dst.id) ?? []), { peeringId: p.id, other: src }]);
    }
    return map;
  }, [peerings, byId]);

  const compartmentName = (id: string | null) =>
    (id && byId.get(id)?.name) || defaultCompartment?.name || t('unassigned');

  // A failed change closes the dialog it came from, so the message is not hidden behind it.
  const fail = (err: unknown) => {
    setFailure(changeFailed('', err));
    setAddTarget(null);
    setConnectFrom(null);
    setDeleteTarget(null);
  };

  const openCreate = () => {
    setNewName('');
    setNameError(null);
    setNewHidden(false);
    setSelected(new Set());
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    setFailure(null);
    const name = newName.trim();
    if (!name) {
      setNameError(t('createDialog.nameRequired'));
      return;
    }
    try {
      const created = await createCompartment.mutateAsync({ name, hidden: hiddenOpen && newHidden });
      if (selected.size > 0) {
        await moveDevices.mutateAsync({ compartmentId: created.id, nodeIds: [...selected] });
      }
      setCreateOpen(false);
      notify(t('done.created', { name }), { tone: 'success' });
    } catch (err) {
      fail(err);
    }
  };

  const openAdd = (c: Compartment) => {
    setSelected(new Set());
    setAddTarget(c);
  };

  const submitAdd = async () => {
    setFailure(null);
    if (!addTarget || selected.size === 0) return;
    try {
      const moved = await moveDevices.mutateAsync({ compartmentId: addTarget.id, nodeIds: [...selected] });
      setAddTarget(null);
      notify(t('done.moved', { count: moved.length }), { tone: 'success' });
    } catch (err) {
      fail(err);
    }
  };

  const moveOut = async (node: TopologyNode) => {
    setFailure(null);
    if (!defaultCompartment) return;
    try {
      const moved = await moveDevices.mutateAsync({ compartmentId: defaultCompartment.id, nodeIds: [node.id] });
      notify(t('done.moved', { count: moved.length }), { tone: 'success' });
    } catch (err) {
      fail(err);
    }
  };

  const connectOptionsFor = (c: Compartment) => {
    const already = new Set((connectionsOf.get(c.id) ?? []).map((conn) => conn.other.id));
    return ordered.filter((o) => o.id !== c.id && !already.has(o.id)).map((o) => ({ value: o.id, label: o.name }));
  };

  const openConnect = (c: Compartment) => {
    setConnectTo(connectOptionsFor(c)[0]?.value ?? '');
    setConnectFrom(c);
  };

  const submitConnect = async () => {
    setFailure(null);
    if (!connectFrom || !connectTo) return;
    try {
      await connect.mutateAsync({ a: connectFrom.id, b: connectTo });
      setConnectFrom(null);
      notify(t('done.connected'), { tone: 'success' });
    } catch (err) {
      fail(err);
    }
  };

  const removeConnection = async (peeringId: string) => {
    setFailure(null);
    try {
      await disconnect.mutateAsync(peeringId);
      notify(t('done.disconnected'), { tone: 'success' });
    } catch (err) {
      fail(err);
    }
  };

  const submitDelete = async () => {
    setFailure(null);
    if (!deleteTarget) return;
    try {
      await deleteCompartment.mutateAsync(deleteTarget.id);
      setDeleteTarget(null);
      notify(t('done.deleted'), { tone: 'success' });
    } catch (err) {
      fail(err);
    }
  };

  const addCandidates = addTarget
    ? nodes.filter((n) => (devicesOf.get(addTarget.id) ?? []).every((d) => d.id !== n.id))
    : [];
  const connectOptions = connectFrom ? connectOptionsFor(connectFrom) : [];

  return (
    <PageFrame>
      <PageHeader
        title={t('title')}
        hint={t('description')}
        actions={<HiddenSegmentsToggle />}
        primaryAction={
          nodes.length > 0 ? (
            <Button variant="primary" size="sm" icon={Plus} onClick={openCreate}>
              {t('create')}
            </Button>
          ) : undefined
        }
      />

      {failure !== null && !createOpen && (
        <div className="mb-4">
          <FailureNote title={t('failed')} message={failure} />
        </div>
      )}

      <div className="mt-6">
        {unreadError ? (
          <ErrorState error={unreadError} onRetry={() => unread.forEach((query) => void query.refetch())} />
        ) : unread.length > 0 ? (
          <Skeleton lines={4} />
        ) : nodes.length === 0 && compartments.length <= 1 ? (
          <Card>
            <EmptyState
              title={t('title')}
              body={t('empty')}
              action={
                <Button variant="primary" onClick={shell.openEnroll}>
                  {t('addFirst')}
                </Button>
              }
            />
          </Card>
        ) : (
          <RowList label={t('title')}>
            {ordered.map((c) => {
              const devices = devicesOf.get(c.id) ?? [];
              const connections = connectionsOf.get(c.id) ?? [];
              const canConnect = connectOptionsFor(c).length > 0;
              return (
                <Row
                  key={c.id}
                  className="items-start"
                  title={
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <h2 className="truncate text-lead font-bold text-ink">{c.name}</h2>
                      {isDefault(c) && <Badge tone="neutral">{t('defaultBadge')}</Badge>}
                      {c.is_hidden && <Badge tone="warning">{t('hiddenBadge')}</Badge>}
                    </div>
                  }
                  meta={
                    <div className="flex flex-col gap-2">
                      <span className="text-caption text-muted">{t('devices', { count: devices.length })}</span>

                      {devices.length === 0 ? (
                        <p className="text-caption text-muted">{t('noDevices')}</p>
                      ) : (
                        <ul className="flex flex-wrap gap-1.5">
                          {devices.slice(0, CHIP_LIMIT).map((node) => (
                            <li
                              key={node.id}
                              className="flex min-h-8 items-center gap-1.5 rounded-control bg-surface-sunken px-2.5 text-body"
                            >
                              <span className="text-content">{node.name || node.id}</span>
                              {!isDefault(c) && defaultCompartment && (
                                <button
                                  type="button"
                                  className="-mr-1 flex h-6 w-6 items-center justify-center rounded-control text-ink-muted hover:text-content focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                                  aria-label={t('moveOut', { name: node.name || node.id })}
                                  title={t('moveOut', { name: node.name || node.id })}
                                  onClick={() => moveOut(node)}
                                >
                                  <X aria-hidden="true" className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </li>
                          ))}
                          {devices.length > CHIP_LIMIT && (
                            <li className="px-1 text-caption text-muted">
                              {t('moreDevices', { count: devices.length - CHIP_LIMIT })}
                            </li>
                          )}
                        </ul>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5 text-caption">
                        {connections.length === 0 ? (
                          <span className="text-muted">{t('isolated')}</span>
                        ) : (
                          <>
                            <span className="text-muted">{t('connectedTo')}:</span>
                            {connections.map((conn) => (
                              <span
                                key={conn.peeringId}
                                className="flex min-h-8 items-center gap-1.5 rounded-control bg-surface-sunken px-2.5"
                              >
                                <Link2 aria-hidden="true" className="h-3.5 w-3.5 text-ink-muted" />
                                <span className="text-content">{conn.other.name}</span>
                                <button
                                  type="button"
                                  className="-mr-1 flex h-6 w-6 items-center justify-center rounded-control text-ink-muted hover:text-danger focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                                  aria-label={t('disconnect', { name: conn.other.name })}
                                  title={t('disconnect', { name: conn.other.name })}
                                  onClick={() => removeConnection(conn.peeringId)}
                                >
                                  <Unlink aria-hidden="true" className="h-3.5 w-3.5" />
                                </button>
                              </span>
                            ))}
                          </>
                        )}
                      </div>
                    </div>
                  }
                  actions={
                    <div className="flex flex-wrap gap-2">
                      <Button variant="secondary" size="sm" icon={UserPlus} onClick={() => openAdd(c)}>
                        {t('addDevices')}
                      </Button>
                      {canConnect && (
                        <Button variant="secondary" size="sm" icon={Link2} onClick={() => openConnect(c)}>
                          {t('connectTo')}
                        </Button>
                      )}
                      {hiddenOpen && !isDefault(c) && <HiddenActions segment={c} />}
                      {!isDefault(c) && (
                        <Button variant="danger" size="sm" icon={Trash2} onClick={() => setDeleteTarget(c)}>
                          {t('remove')}
                        </Button>
                      )}
                    </div>
                  }
                />
              );
            })}
          </RowList>
        )}
      </div>

      <Dialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title={t('createDialog.title')}
        description={t('createDialog.description')}
        size="lg"
        footer={
          <Button
            variant="primary"
            onClick={submitCreate}
            loading={createCompartment.isPending || moveDevices.isPending}
          >
            {t('createDialog.submit')}
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          {failure !== null && <FailureNote title={t('failed')} message={failure} />}
          <FormField label={t('createDialog.nameLabel')} error={nameError}>
            <Input
              value={newName}
              onChange={(e) => {
                setNewName(e.target.value);
                setNameError(null);
              }}
              placeholder={t('createDialog.namePlaceholder')}
            />
          </FormField>
          {hiddenOpen && (
            <Checkbox label={t('hiddenBadge')} checked={newHidden} onChange={(e) => setNewHidden(e.target.checked)} />
          )}
          <div className="flex flex-col gap-1.5">
            <span className="text-caption font-medium text-content">{t('createDialog.devicesLabel')}</span>
            <DevicePicker nodes={nodes} selected={selected} onChange={setSelected} compartmentName={compartmentName} />
          </div>
        </div>
      </Dialog>

      <Dialog
        open={addTarget !== null}
        onOpenChange={(open) => !open && setAddTarget(null)}
        title={t('addDialog.title', { name: addTarget?.name ?? '' })}
        description={t('addDialog.description')}
        size="lg"
        footer={
          <Button variant="primary" onClick={submitAdd} loading={moveDevices.isPending} disabled={selected.size === 0}>
            {t('addDialog.submit')}
          </Button>
        }
      >
        {addCandidates.length === 0 ? (
          <p className="text-caption text-muted">{t('addDialog.none')}</p>
        ) : (
          <DevicePicker
            nodes={addCandidates}
            selected={selected}
            onChange={setSelected}
            compartmentName={compartmentName}
          />
        )}
      </Dialog>

      <Dialog
        open={connectFrom !== null}
        onOpenChange={(open) => !open && setConnectFrom(null)}
        title={t('connectDialog.title', { name: connectFrom?.name ?? '' })}
        description={t('connectDialog.description')}
        footer={
          <Button variant="primary" onClick={submitConnect} loading={connect.isPending} disabled={!connectTo}>
            {t('connectDialog.submit')}
          </Button>
        }
      >
        {connectOptions.length === 0 ? (
          <p className="text-caption text-muted">{t('connectDialog.none')}</p>
        ) : (
          <FormField label={t('connectDialog.targetLabel')}>
            <Select value={connectTo} onValueChange={setConnectTo} options={connectOptions} />
          </FormField>
        )}
      </Dialog>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={t('deleteDialog.title', { name: deleteTarget?.name ?? '' })}
        description={t('deleteDialog.description')}
        confirmLabel={t('deleteDialog.confirm')}
        tone="danger"
        onConfirm={submitDelete}
        busy={deleteCompartment.isPending}
      />
    </PageFrame>
  );
}

export default SubnetsRoute;
