import { Suspense, lazy, useContext, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Search, ShieldAlert, ShieldCheck, Zap } from '../../ui/icons';

import { because } from '../../services/because';
import AuthContext from '../../context/AuthContext';

import { formatReading, formatRelativeTime } from '../../i18n/format';
import { PageFrame } from '../PageFrame';
import { DeviceConnectionOrderCard } from './DeviceConnectionOrderCard';
import { DeviceConnectionCard } from './nodes/DeviceConnectionCard';
import { DeviceSign } from './nodes/DeviceSign';
import { DeviceKeyCard } from './nodes/DeviceKeyCard';
import { RouterPortCard } from './nodes/RouterPortCard';
import { WaitingDevices } from './nodes/WaitingDevices';
import { holdOf } from '../../services/admission';
import { DeviceNameCard } from './nodes/DeviceNameCard';
import { DevicePersonCard } from './nodes/DevicePersonCard';
import { DeviceGatewayCard } from './DeviceGatewayCard';
import { GlossaryHint } from '../GlossaryHint';
import { ROUTES, nodePath } from '../paths';
import { useShell } from '../shell';
import {
  fleetCounts,
  isProfileGateway,
  isReachable,
  useLiftQuarantineNode,
  useDeclareLocation,
  useNode,
  useNodes,
  useQuarantineNode,
  useRevokeNode
} from '../../services/queries/nodes';
import { useConnectionTest, type ProbeView } from '../../services/queries/probe';
import { canDeclareLocation, canNamePerson } from '../../services/roles';
import type { MeshNode } from '../../services/types';
import { Button } from '../../ui/Button';
import { Card, CardHeader } from '../../ui/Card';
import { cn } from '../../ui/cn';
import { CodeText } from '../../ui/CodeText';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { Dialog } from '../../ui/Dialog';
import { FormField } from '../../ui/FormField';
import { Input } from '../../ui/Input';
import { Select } from '../../ui/Select';
import { PageHeader } from '../../ui/PageHeader';
import { EmptyState, ErrorState, FilteredEmptyState, ReloadFailed, Skeleton } from '../../ui/States';
import { Segmented } from '../../ui/Segmented';
import { STATION_TONE, StationSymbol, type StationKind } from '../../ui/StationSymbol';
import { StatusBadge } from '../../ui/StatusBadge';
import { ResponsiveDetail } from '../../ui/ResponsiveDetail';
import { StationRow, StationRowList } from '../../ui/StationRow';
import { Table, type TableColumn } from '../../ui/Table';
import { useLayoutSize } from '../../ui/useLayoutSize';
import {
  ConnectionMethodValue,
  ExitStateValue,
  LocationValue,
  ResponseValue,
  countryOptions,
  useNow
} from './liveValues';
import { Badge } from '../../ui/Badge';
import { Unsaved } from '../../ui/Unsaved';
import { Hint } from '../../ui/Hint';

const NewPassDialog = lazy(() => import('./nodes/Passes').then((m) => ({ default: m.NewPassDialog })));
const PassCard = lazy(() => import('./nodes/Passes').then((m) => ({ default: m.PassCard })));

export type FilterKey = 'ALL' | 'ACTIVE' | 'QUARANTINED' | 'UNVERIFIED' | 'HIGH_RISK';

const FILTER_KEYS: FilterKey[] = ['ALL', 'ACTIVE', 'QUARANTINED', 'UNVERIFIED', 'HIGH_RISK'];

const KNOWN_ROLES = ['EXIT_BRIDGE', 'CLIENT_ORIGIN', 'RELAY', 'HYBRID'] as const;

/** Maps a yes/no check to words. A check the server did not send is "not reported", never "no". */
function formatCheck(value: boolean | null | undefined, yes: string, no: string, notReported: string) {
  if (value === true) return yes;
  if (value === false) return no;
  return notReported;
}

/** The words for one connection test. Every state says what happened and what it does not mean. */
function ProbeOutcome({ view, now }: { view: ProbeView | null; now: number }) {
  const { t, i18n } = useTranslation('nodes');
  if (!view) return null;
  const ago = (iso: string | null) => (iso ? formatRelativeTime(i18n.language, iso, new Date(now)) : null);
  switch (view.state) {
    case 'measuring':
      return (
        <span role="status" className="text-body text-muted">
          {t('detail.test.measuring')}
        </span>
      );
    case 'replied':
      return (
        <span role="status" className="text-body font-medium text-success">
          {t('detail.test.replied', {
            rtt: formatReading(i18n.language, view.rttMs, view.rttMs < 10 ? 2 : 1),
            when: ago(view.answeredAt) ?? t('detail.test.justNow')
          })}
        </span>
      );
    case 'no_reply':
      return (
        <span role="status" className="text-body">
          {t('detail.test.noReply', { ago: ago(view.lastContactAt) ?? '—' })}
        </span>
      );
    case 'not_connected': {
      const when = ago(view.lastContactAt);
      return (
        <span role="status" className="text-body">
          {when ? t('detail.test.notConnected', { ago: when }) : t('detail.test.neverConnected')}
        </span>
      );
    }
    case 'gateway_unreachable':
      return (
        <span role="alert" className="text-body font-medium text-danger">
          {t('detail.test.gatewayUnreachable')}
        </span>
      );
    case 'unsupported':
      return (
        <span role="status" className="text-body text-muted">
          {t('detail.test.unsupported')}
        </span>
      );
    case 'rate_limited':
      return (
        <span role="status" className="text-body text-muted">
          {t('detail.test.rateLimited')}
        </span>
      );
    default:
      return (
        <span role="alert" className="text-body font-medium text-danger">
          {t('detail.testFailed')}
        </span>
      );
  }
}

export default function NodesRoute() {
  const { t, i18n } = useTranslation('nodes');
  const navigate = useNavigate();
  const { id } = useParams<{ id?: string }>();
  const shell = useShell();
  const size = useLayoutSize();

  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<FilterKey>('ALL');

  const [makingPass, setMakingPass] = useState(false);
  const [quarantineDialogOpen, setQuarantineDialogOpen] = useState(false);
  const [quarantineReason, setQuarantineReason] = useState('');
  const [revokeConfirmOpen, setRevokeConfirmOpen] = useState(false);
  const [actionFailed, setActionFailed] = useState<string | null>(null);

  const nodesQuery = useNodes();
  const selectedNodeQuery = useNode(id);

  const quarantineMutation = useQuarantineNode();
  const liftQuarantineMutation = useLiftQuarantineNode();
  const revokeMutation = useRevokeNode();
  const probe = useConnectionTest(id);
  const declareLocation = useDeclareLocation();
  const auth = useContext(AuthContext);
  const mayDeclare = canDeclareLocation(auth?.user ?? null);
  const mayNamePerson = canNamePerson(auth?.user ?? null);
  const now = useNow();
  const [pickedCountry, setPickedCountry] = useState('');
  const [locationMessage, setLocationMessage] = useState<{ saved: boolean; text: string } | null>(null);
  const countries = useMemo(() => countryOptions(i18n.language), [i18n.language]);

  const nodes = nodesQuery.data ?? [];
  const selectedNode = selectedNodeQuery.data;

  const counts = useMemo(() => fleetCounts(nodes), [nodes]);

  const allUnverified = useMemo(
    () => nodes.length > 0 && nodes.every((n) => !n.posture_status || n.posture_status === 'unverified'),
    [nodes]
  );
  const unverifiedCount = useMemo(
    () => nodes.filter((n) => !n.posture_status || n.posture_status === 'unverified').length,
    [nodes]
  );

  const filteredNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    const found = nodes.filter((n) => {
      if (filter === 'ACTIVE' && (!isReachable(n) || n.is_quarantined)) return false;
      if (filter === 'QUARANTINED' && (!n.is_quarantined || holdOf(n))) return false;
      if (filter === 'UNVERIFIED' && n.posture_status && n.posture_status !== 'unverified') return false;
      if (filter === 'HIGH_RISK' && (typeof n.risk_score !== 'number' || n.risk_score <= 75)) return false;

      if (!q) return true;
      return [n.name, n.hostname, n.id, n.overlay_ipv4, n.role, n.public_key].some((field) =>
        (field ?? '').toLowerCase().includes(q)
      );
    });
    // What is connected first, what waits for an answer last: that has a place of its own above the list.
    const place = (n: MeshNode) => (holdOf(n) ? 2 : isReachable(n) && !n.is_quarantined ? 0 : 1);
    return found.sort((a, b) => place(a) - place(b));
  }, [nodes, search, filter]);

  // What a row is, before what role it plays: the profile gateway and a WireGuard-app
  // device both carry CLIENT_ORIGIN, which would read "User device" for either.
  const typeLabel = (node: MeshNode) => {
    if (node.pass_ends_at) return t('pass.badge');
    if (isProfileGateway(node)) return t('deviceType.GATEWAY', { ns: 'glossary' });
    if (node.device_kind === 'profile') return t('deviceType.PROFILE', { ns: 'glossary' });
    const known = KNOWN_ROLES.find((r) => r === node.role);
    return known ? t(`deviceType.${known}`, { ns: 'glossary' }) : t('deviceType.unknown', { ns: 'glossary' });
  };

  const handleOpenDetail = (nodeId: string) => {
    setLocationMessage(null);
    setActionFailed(null);
    navigate(nodePath(nodeId));
  };

  const handleCloseDetail = () => {
    setLocationMessage(null);
    setActionFailed(null);
    setQuarantineDialogOpen(false);
    setRevokeConfirmOpen(false);
    navigate(ROUTES.nodes);
  };

  const handleSaveLocation = async (countryCode: string | null) => {
    if (!id) return;
    setLocationMessage(null);
    try {
      await declareLocation.mutateAsync({ id, countryCode });
      setPickedCountry('');
      setLocationMessage({ saved: true, text: t('detail.location.saved') });
    } catch (error) {
      setLocationMessage({ saved: false, text: because(t('detail.location.failed'), error) });
    }
  };

  const handleConfirmQuarantine = async () => {
    if (!id) return;
    const reason = quarantineReason.trim() || t('detail.blockDefaultReason');
    try {
      await quarantineMutation.mutateAsync({ id, reason });
      setQuarantineDialogOpen(false);
      setQuarantineReason('');
      setActionFailed(null);
    } catch (error) {
      setActionFailed(because(t('actionFailed'), error));
    }
  };

  const handleConfirmRevoke = async () => {
    if (!id) return;
    try {
      await revokeMutation.mutateAsync({ id, reason: t('detail.revokeDefaultReason') });
      setRevokeConfirmOpen(false);
      handleCloseDetail();
    } catch (error) {
      setActionFailed(because(t('actionFailed'), error));
    }
  };

  const handleLift = async () => {
    if (!selectedNode) return;
    setActionFailed(null);
    try {
      await liftQuarantineMutation.mutateAsync({ id: selectedNode.id });
    } catch (error) {
      setActionFailed(because(t('actionFailed'), error));
    }
  };

  /** The station a row stands for, and the word that goes with it. */
  const stationOf = (n: MeshNode): { kind: StationKind; word: string } => {
    if (holdOf(n)) return { kind: 'interrupted', word: t(`admission.hold.${holdOf(n)}`) };
    if (n.is_quarantined) return { kind: 'blocked', word: t('reachability.blocked') };
    if (isReachable(n)) return { kind: 'service', word: t('reachability.online') };
    // A WireGuard-app device never heartbeats; only its gateway-reported handshake
    // says anything, and without one nothing has been measured.
    if (n.device_kind === 'profile') {
      const when = formatRelativeTime(i18n.language, n.last_handshake_at);
      if (!when) return { kind: 'unmeasured', word: t('reachability.notMeasured') };
      return { kind: 'interrupted', word: t('reachability.lastConnected', { when }) };
    }
    return { kind: 'interrupted', word: t('reachability.offline') };
  };

  /** What a row says under the name: of a pass also when it ends. */
  const wordsOf = (n: MeshNode) =>
    n.pass_ends_at
      ? `${stationOf(n).word}, ${t('pass.ends', { when: formatRelativeTime(i18n.language, n.pass_ends_at, new Date(now)) })}`
      : stationOf(n).word;

  const riskBand = (score: number) => (score > 75 ? 'high' : score > 30 ? 'medium' : 'low');

  // A column of dashes says nothing. The same facts are on each device's page and on the risk page.
  const hasResponse = nodes.some((n) => n.device_kind === 'profile' && typeof n.rtt_ms === 'number');
  const hasRisk = nodes.some((n) => (n.risk_score ?? 0) > 0);
  const shown = (columnId: string) =>
    columnId === 'response'
      ? hasResponse
      : columnId === 'risk'
        ? hasRisk
        : columnId === 'checks'
          ? !allUnverified
          : true;

  const columns: TableColumn<MeshNode>[] = [
    {
      id: 'device',
      header: t('columns.device'),
      cell: (n) => {
        const { kind } = stationOf(n);
        return (
          <div className="flex items-center gap-3">
            <StationSymbol kind={kind} size={24} className={STATION_TONE[kind]} />
            <Link
              to={nodePath(n.id)}
              className="min-w-0 rounded-control text-lead font-bold text-ink hover:underline focus-visible:outline-focus"
            >
              {n.name || n.hostname || n.id}
            </Link>
          </div>
        );
      }
    },
    {
      id: 'state',
      header: t('columns.state'),
      cell: (n) => (
        <span data-state={stationOf(n).kind === 'unmeasured' ? 'not-measured' : undefined}>{wordsOf(n)}</span>
      )
    },
    {
      id: 'address',
      header: (
        <span className="inline-flex items-center gap-1">
          {t('columns.address')}
          <GlossaryHint term="overlayAddress" />
        </span>
      ),
      cell: (n) =>
        n.overlay_ipv4 ? (
          <CodeText copyable>{n.overlay_ipv4}</CodeText>
        ) : (
          <span data-state="not-measured" className="text-ink-muted">
            —
          </span>
        )
    },
    {
      id: 'type',
      header: t('columns.type'),
      cell: (n) =>
        n.pass_ends_at ? <Badge>{typeLabel(n)}</Badge> : <span className="text-ink-muted">{typeLabel(n)}</span>
    },
    {
      id: 'location',
      header: t('columns.location'),
      cell: (n) => (
        <span className="text-ink-muted">
          <LocationValue countryCode={n.country_code} />
        </span>
      )
    },
    {
      id: 'response',
      header: t('columns.response'),
      cell: (n) =>
        n.device_kind === 'profile' ? (
          <span className="text-ink-muted">
            <ResponseValue rttMs={n.rtt_ms} measuredAt={n.rtt_measured_at} now={now} />
          </span>
        ) : (
          <span data-state="not-measured" className="text-ink-muted">
            —
          </span>
        )
    },
    {
      id: 'checks',
      header: (
        <span className="inline-flex items-center gap-1">
          {t('columns.checks')}
          <GlossaryHint term="posture" />
        </span>
      ),
      cell: (n) => {
        if (n.posture_status === 'verified_compliant') {
          return <span className="text-ink-muted">{t('posture.passed')}</span>;
        }
        if (n.posture_status === 'non_compliant') {
          return <span className="font-semibold text-ink">{t('posture.failed')}</span>;
        }
        return (
          <span data-state="not-measured" className="text-ink-muted">
            {t('posture.unverified')}
          </span>
        );
      }
    },
    {
      id: 'risk',
      header: t('columns.risk'),
      numeric: true,
      cell: (n) => {
        if (typeof n.risk_score === 'number') {
          // A plain number and a short word for its band; no coloured box.
          return (
            <span className="inline-flex items-baseline gap-2">
              <span className="tabular-nums text-ink">{n.risk_score}</span>
              <span className="text-caption text-ink-muted">{t(`risk.${riskBand(n.risk_score)}`)}</span>
            </span>
          );
        }
        return (
          <span data-state="not-measured" className="text-ink-muted">
            —
          </span>
        );
      }
    },
    {
      // For the eye only: the name is the link, and the whole row takes a press.
      id: 'open',
      header: <span className="sr-only">{t('row.openDetails')}</span>,
      numeric: true,
      cell: () => <ChevronRight aria-hidden="true" className="inline-block" />
    }
  ];

  const resetFilters = () => {
    setSearch('');
    setFilter('ALL');
  };

  const filterLabels: Record<FilterKey, string> = {
    ALL: t('filter.all'),
    ACTIVE: t('filter.reachable'),
    QUARANTINED: t('filter.blocked'),
    UNVERIFIED: t('filter.unverified'),
    HIGH_RISK: t('filter.highRisk')
  };

  const filterCounts: Record<FilterKey, number> = {
    ALL: counts.total,
    ACTIVE: counts.reachable,
    QUARANTINED: counts.quarantined,
    UNVERIFIED: unverifiedCount,
    HIGH_RISK: nodes.filter((n) => typeof n.risk_score === 'number' && n.risk_score > 75).length
  };

  const lead = (
    <>
      <PageHeader
        title={t('title')}
        actions={mayNamePerson && <Button onClick={() => setMakingPass(true)}>{t('pass.new')}</Button>}
        primaryAction={
          <Button variant="primary" onClick={shell.openEnroll}>
            {t('addDevice')}
          </Button>
        }
      />

      <WaitingDevices nodes={nodes} mayDecide={mayDeclare} />

      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <Segmented
          label={t('filter.label')}
          value={filter}
          onChange={setFilter}
          options={FILTER_KEYS.map((key) => ({
            value: key,
            label: (
              <>
                {filterLabels[key]}{' '}
                <span className="ml-1 tabular-nums">{nodesQuery.data ? filterCounts[key] : '—'}</span>
              </>
            )
          }))}
        />
        <div className="relative w-full max-w-xs max-md:max-w-none">
          <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            className="pl-9"
          />
        </div>
      </div>
    </>
  );

  const list = (
    <>
      {nodesQuery.isLoading ? (
        <Card>
          <Skeleton lines={6} />
        </Card>
      ) : nodesQuery.isError ? (
        <ErrorState title={t('loadFailed.title')} error={nodesQuery.error} onRetry={() => void nodesQuery.refetch()} />
      ) : nodes.length === 0 ? (
        <Card>
          <EmptyState
            title={t('empty.title')}
            body={t('empty.body')}
            action={
              <Button variant="secondary" onClick={shell.openEnroll}>
                {t('addDevice')}
              </Button>
            }
          />
        </Card>
      ) : filteredNodes.length === 0 ? (
        <FilteredEmptyState
          title={t('filtered.title')}
          body={t('filtered.body')}
          resetLabel={t('filtered.reset')}
          onReset={resetFilters}
        />
      ) : size === 'desktop' ? (
        <Card flush className="overflow-hidden">
          <Table
            columns={columns.filter((column) => shown(column.id))}
            rows={filteredNodes}
            rowKey={(n) => n.id}
            onRowClick={(n) => handleOpenDetail(n.id)}
            caption={t('title')}
            density="signage"
          />
        </Card>
      ) : (
        // Tablet and phone: a station row per device, the whole row opens it.
        <StationRowList label={t('detail.list')}>
          {filteredNodes.map((n) => {
            const { kind, word } = stationOf(n);
            return (
              <StationRow
                key={n.id}
                kind={kind}
                title={n.name || n.hostname || n.id}
                meta={n.overlay_ipv4 && !n.pass_ends_at ? `${word}, ${n.overlay_ipv4}` : wordsOf(n)}
                trailing={n.pass_ends_at && <Badge>{t('pass.badge')}</Badge>}
                selected={n.id === id}
                onSelect={() => handleOpenDetail(n.id)}
              />
            );
          })}
        </StationRowList>
      )}
    </>
  );

  const detail = (
    <>
      {selectedNodeQuery.isError && selectedNode && (
        <ReloadFailed
          title={t('detail.loadFailed')}
          error={selectedNodeQuery.error}
          onRetry={() => void selectedNodeQuery.refetch()}
        />
      )}
      {selectedNodeQuery.isLoading ? (
        <Skeleton lines={6} />
      ) : selectedNodeQuery.isError && !selectedNode ? (
        <ErrorState
          title={t('detail.loadFailed')}
          error={selectedNodeQuery.error}
          onRetry={() => void selectedNodeQuery.refetch()}
        />
      ) : selectedNode?.pass_ends_at ? (
        <Suspense fallback={<Skeleton lines={4} />}>
          <PassCard key={selectedNode.id} device={selectedNode} mayChange={mayNamePerson} onGone={handleCloseDetail} />
        </Suspense>
      ) : selectedNode ? (
        <div className="gap-6 xl:columns-2 [&>*]:mb-6 [&>*]:break-inside-avoid">
          {selectedNode.is_quarantined && !holdOf(selectedNode) ? (
            <div role="status" className="p-4 rounded-plate bg-danger-subtle text-danger flex flex-col gap-1.5">
              <div className="flex items-center gap-2 font-semibold">
                <ShieldAlert className="w-5 h-5 flex-shrink-0" aria-hidden="true" />
                <span>{t('detail.alert')}</span>
              </div>
              {selectedNode.quarantine_reason && (
                <p className="text-body opacity-90 pl-7">
                  <span className="font-medium">{t('detail.reason')}:</span> {selectedNode.quarantine_reason}
                </p>
              )}
            </div>
          ) : null}

          <DeviceConnectionCard device={selectedNode} nodes={nodes} now={now} mayDecide={mayDeclare} />
          <DeviceNameCard key={selectedNode.id} device={selectedNode} mayRename={mayDeclare} />
          {mayNamePerson && <DevicePersonCard key={`person-${selectedNode.id}`} id={selectedNode.id} />}
          <RouterPortCard key={`router-${selectedNode.id}`} device={selectedNode} mayChange={mayDeclare} />
          <DeviceKeyCard key={`key-${selectedNode.id}`} device={selectedNode} mayChange={mayDeclare} />

          <Card>
            <CardHeader
              as="h2"
              title={t('detail.securityChecks')}
              actions={
                selectedNode.posture_status === 'verified_compliant' ? (
                  <StatusBadge status="ok" label={t('posture.passed')} />
                ) : selectedNode.posture_status === 'non_compliant' ? (
                  <StatusBadge status="critical" label={t('posture.failed')} />
                ) : (
                  <span data-state="not-measured">
                    <StatusBadge status="not-measured" label={t('posture.unverified')} />
                  </span>
                )
              }
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-3 text-body">
              <div>
                <span className="text-muted block text-caption">{t('detail.diskEncrypted')}</span>
                <span className="font-medium">
                  {formatCheck(
                    selectedNode.posture_checks?.disk_encrypted,
                    t('detail.yes'),
                    t('detail.no'),
                    t('detail.notReported')
                  )}
                </span>
              </div>

              <div>
                <span className="text-muted block text-caption">{t('detail.firewall')}</span>
                <span className="font-medium">
                  {formatCheck(
                    selectedNode.posture_checks?.firewall_active,
                    t('detail.on'),
                    t('detail.off'),
                    t('detail.notReported')
                  )}
                </span>
              </div>

              <div>
                <span className="text-muted block text-caption">{t('detail.os')}</span>
                {selectedNode.posture_checks?.os_name ? (
                  <span className="font-medium">
                    {selectedNode.posture_checks.os_name} {selectedNode.posture_checks.os_version || ''}
                  </span>
                ) : (
                  <span className="text-muted">{t('detail.notReported')}</span>
                )}
              </div>

              <div>
                <span className="text-muted block text-caption">{t('detail.rootless')}</span>
                <span className="font-medium">
                  {selectedNode.posture_checks?.is_rootless === true
                    ? t('detail.yes')
                    : selectedNode.posture_checks?.is_rootless === false
                      ? t('detail.runsAsAdmin')
                      : t('detail.notReported')}
                </span>
              </div>
            </div>
          </Card>

          <Card>
            <CardHeader as="h2" title={t('detail.kind')} />
            <div className="flex flex-col gap-3 mt-3 text-body">
              <p className="font-medium">
                {isProfileGateway(selectedNode)
                  ? t('kind.gateway')
                  : selectedNode.device_kind === 'profile'
                    ? t('kind.profile')
                    : selectedNode.device_kind === 'mesh'
                      ? t('kind.mesh')
                      : t('detail.notReported')}
              </p>
              <div>
                <span className="text-muted block text-caption">{t('detail.publicKey')}</span>
                {selectedNode.public_key ? (
                  <CodeText copyable>{selectedNode.public_key}</CodeText>
                ) : (
                  <span className="text-muted">—</span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <span className="text-muted block text-caption">{t('detail.address')}</span>
                  {selectedNode.overlay_ipv4 ? (
                    <CodeText copyable>{selectedNode.overlay_ipv4}</CodeText>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </div>
                <div>
                  <span className="text-muted block text-caption">{t('detail.subnet')}</span>
                  <span className="font-medium">{selectedNode.compartment_id || t('detail.defaultSubnet')}</span>
                </div>
              </div>
            </div>
          </Card>

          {selectedNode.device_kind === 'profile' && <DeviceGatewayCard device={selectedNode} />}
          {selectedNode.device_kind === 'profile' && <DeviceConnectionOrderCard device={selectedNode} />}

          <Card>
            <CardHeader as="h2" title={t('detail.location.title')} />
            <div className="flex flex-col gap-3 mt-3 text-body">
              <p className="font-medium">
                <LocationValue
                  countryCode={selectedNode.country_code}
                  source={selectedNode.location_source}
                  withSource
                />
              </p>
              {mayDeclare && (
                <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                  <div className="sm:min-w-[16rem]">
                    <FormField label={t('detail.location.label')}>
                      <Select
                        value={pickedCountry}
                        onValueChange={setPickedCountry}
                        options={countries}
                        placeholder={t('detail.location.choose')}
                      />
                    </FormField>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-label={`${t('detail.location.save')}: ${t('detail.location.title')}`}
                    disabled={!pickedCountry}
                    loading={declareLocation.isPending}
                    onClick={() => void handleSaveLocation(pickedCountry)}
                  >
                    {t('detail.location.save')}
                  </Button>
                  {selectedNode.country_code && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={declareLocation.isPending}
                      onClick={() => void handleSaveLocation(null)}
                    >
                      {t('detail.location.clear')}
                    </Button>
                  )}
                </div>
              )}
              <Unsaved when={Boolean(pickedCountry)} what={t('detail.location.title')} />
              {locationMessage && (
                <p
                  role={locationMessage.saved ? 'status' : 'alert'}
                  className={cn('font-medium', locationMessage.saved ? 'text-success' : 'text-danger')}
                >
                  {locationMessage.text}
                </p>
              )}
            </div>
          </Card>

          <Card>
            <CardHeader as="h2" title={t('detail.response.title')} />
            <div className="flex flex-col gap-3 mt-3 text-body">
              {selectedNode.device_kind === 'profile' ? (
                <div>
                  <span className="flex items-center gap-1 text-caption text-muted">
                    {t('detail.response.deviceAnswer')}
                    <Hint about={t('detail.response.deviceAnswer')}>{t('detail.response.deviceAnswerHelp')}</Hint>
                  </span>
                  <span className="font-medium">
                    <ResponseValue rttMs={selectedNode.rtt_ms} measuredAt={selectedNode.rtt_measured_at} now={now} />
                  </span>
                </div>
              ) : (
                <div>
                  <span className="text-muted block text-caption">{t('detail.response.deviceAnswer')}</span>
                  <span data-state="not-measured" className="text-muted">
                    {t('detail.response.meshNotMeasured')}
                  </span>
                </div>
              )}
              {selectedNode.device_kind !== 'profile' && (
                <div>
                  <span className="flex items-center gap-1 text-caption text-muted">
                    {t('detail.response.consoleLink')}
                    <Hint about={t('detail.response.consoleLink')}>{t('detail.response.consoleLinkHelp')}</Hint>
                  </span>
                  <span className="font-medium">
                    {typeof selectedNode.console_link_ms === 'number' ? (
                      t('detail.response.consoleLinkValue', {
                        ms: selectedNode.console_link_ms,
                        when: formatRelativeTime(i18n.language, selectedNode.last_heartbeat, new Date(now)) ?? '—'
                      })
                    ) : (
                      <span className="text-muted">{t('detail.response.notMeasured')}</span>
                    )}
                  </span>
                </div>
              )}
            </div>
          </Card>

          {selectedNode.client_transport && (
            <Card data-testid="app-connection">
              <CardHeader
                as="h2"
                title={t('detail.appConnection.title')}
                hint={t('detail.appConnection.note', {
                  when:
                    formatRelativeTime(i18n.language, selectedNode.client_transport.reported_at, new Date(now)) ?? '—'
                })}
              />
              <div className="flex flex-col gap-3 mt-3 text-body">
                <div>
                  <span className="text-muted block text-caption">{t('detail.appConnection.method')}</span>
                  <span className="font-medium">
                    <ConnectionMethodValue transport={selectedNode.client_transport} now={now} />
                  </span>
                </div>
                {selectedNode.client_transport.exit_state && (
                  <div>
                    <span className="text-muted block text-caption">{t('detail.appConnection.exit')}</span>
                    <span className="font-medium">
                      <ExitStateValue state={selectedNode.client_transport.exit_state} />
                    </span>
                  </div>
                )}
              </div>
            </Card>
          )}

          <Card>
            <CardHeader as="h2" title={t('detail.actions')} />
            <div className="flex flex-wrap items-center gap-3 mt-3">
              {holdOf(selectedNode) ? null : selectedNode.is_quarantined ? (
                <Button variant="secondary" onClick={handleLift} loading={liftQuarantineMutation.isPending}>
                  <ShieldCheck className="w-4 h-4 mr-2 text-success" aria-hidden="true" />
                  {t('detail.unblock')}
                </Button>
              ) : (
                <Button variant="danger" onClick={() => setQuarantineDialogOpen(true)}>
                  <ShieldAlert className="w-4 h-4 mr-2" aria-hidden="true" />
                  {t('detail.block')}
                </Button>
              )}

              <Button
                variant="danger"
                disabled={isProfileGateway(selectedNode)}
                aria-describedby={isProfileGateway(selectedNode) ? 'gateway-revoke-locked' : undefined}
                onClick={() => setRevokeConfirmOpen(true)}
              >
                {t('detail.revoke')}
              </Button>
            </div>
            {isProfileGateway(selectedNode) && (
              <p id="gateway-revoke-locked" className="mt-3 text-body text-muted">
                {t('detail.gatewayLocked')}
              </p>
            )}
            {actionFailed && (
              <p role="alert" className="mt-3 text-body font-medium text-danger">
                {actionFailed}
              </p>
            )}
          </Card>
        </div>
      ) : null}
    </>
  );

  return (
    <PageFrame>
      <div className="flex flex-col gap-6">
        <ResponsiveDetail
          open={Boolean(id)}
          onClose={handleCloseDetail}
          // Never the bare id of a device that could not be read.
          title={
            selectedNode?.name || selectedNode?.hostname || (selectedNodeQuery.isError ? '' : id) || t('detail.title')
          }
          desktop="page"
          testId="device-page"
          backLabel={t('title')}
          sign={
            selectedNode && (
              <DeviceSign
                device={selectedNode}
                kind={stationOf(selectedNode).kind}
                status={stationOf(selectedNode).word}
                type={typeLabel(selectedNode)}
                actions={
                  !selectedNode.pass_ends_at && (
                    <>
                      <ProbeOutcome view={probe.view} now={now} />
                      <Button variant="secondary" icon={Zap} onClick={() => void probe.start()} loading={probe.running}>
                        {probe.running ? t('detail.testing') : t('detail.testButton')}
                      </Button>
                    </>
                  )
                }
              />
            )
          }
          lead={lead}
          list={list}
          placeholder={t('detail.pick')}
        >
          {detail}
        </ResponsiveDetail>
      </div>

      {makingPass && (
        <Suspense fallback={null}>
          <NewPassDialog onClose={() => setMakingPass(false)} />
        </Suspense>
      )}

      <Dialog
        open={quarantineDialogOpen}
        onOpenChange={setQuarantineDialogOpen}
        title={t('detail.blockTitle')}
        description={t('detail.blockBody')}
        footer={
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={() => setQuarantineDialogOpen(false)}>
              {t('detail.close')}
            </Button>
            <Button variant="danger" onClick={handleConfirmQuarantine} loading={quarantineMutation.isPending}>
              {t('detail.block')}
            </Button>
          </div>
        }
      >
        <FormField label={t('detail.blockReason')}>
          <Input
            value={quarantineReason}
            onChange={(e) => setQuarantineReason(e.target.value)}
            placeholder={t('detail.blockDefaultReason')}
          />
        </FormField>
      </Dialog>

      <ConfirmDialog
        open={revokeConfirmOpen}
        onOpenChange={setRevokeConfirmOpen}
        title={t('detail.revokeTitle', { name: selectedNode?.name || selectedNode?.id || '' })}
        description={t('detail.revokeBody')}
        confirmPhrase={selectedNode?.name || selectedNode?.id || ''}
        confirmLabel={t('detail.revokeConfirm')}
        tone="danger"
        onConfirm={handleConfirmRevoke}
        busy={revokeMutation.isPending}
      />
    </PageFrame>
  );
}
