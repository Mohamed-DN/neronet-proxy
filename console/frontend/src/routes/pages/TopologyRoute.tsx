import { Suspense, lazy, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router';
import { History, KeyRound, List, Lock, Network, Plus, Route, Search, ShieldAlert } from 'lucide-react';

import AuthContext from '../../context/AuthContext';
import { mayDecideAccess } from '../../services/roles';
import { because, refusedSecret } from '../../services/because';
import { PageFrame } from '../PageFrame';
import { isDefaultCompartment, useCompartmentLabel } from '../../services/compartmentLabel';
import { PageHeader } from '../../ui/PageHeader';
import { ROUTES, nodePath } from '../paths';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { CodeText } from '../../ui/CodeText';
import { Dialog } from '../../ui/Dialog';
import { FormField } from '../../ui/FormField';
import { Input } from '../../ui/Input';
import { Select } from '../../ui/Select';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { EmptyState, ErrorState, NotMeasured, Skeleton } from '../../ui/States';
import { ResponseValue } from './liveValues';
import { StationStatus, StationSymbol } from '../../ui/StationSymbol';
import { ALL_WAYS_MAX, RingMap } from '../../charts/RingMap';
import { RING_MAX } from '../../charts/ringLayout';
import { TransitMap, mapTone } from '../../charts/TransitMap';
import { StationRow, StationRowList } from '../../ui/StationRow';
import { Table, type TableColumn } from '../../ui/Table';
import { useLayoutSize } from '../../ui/useLayoutSize';
import { prefersReducedMotion } from '../../ui/motion';

import {
  useAclRules,
  useCompartments,
  useCreateAclRules,
  useDeleteAclRule,
  useLockGhostVaults,
  useNodes,
  useTopology,
  useUnlockGhostVaults
} from '../../services/queries';
import type { AclRule, Compartment, TopologyLink, TopologyNode } from '../../services/types';
import {
  groupValue,
  linkState,
  nodeKind,
  nodeState,
  searchNodes,
  type GroupBy,
  LINK_STATES,
  STATE_STATION,
  withFleetFacts,
  type LinkState
} from './topologyGraph';
import {
  DeviceDetails,
  InspectorFrame,
  detailsAreStacked,
  LinkDetails,
  showDetails,
  stateLabelKey
} from './mesh/MeshInspector';
import { RouteSample } from './mesh/RouteMap';
import { usePast } from './mesh/usePast';
import { usePrivacy } from '../../services/queries/privacy';
import { isStopped, routesFrom, wayId, waysToDraw } from './mesh/routes';
import { EditorPanel, MapEditorBar } from './mapEditor/MapEditorBar';
import { toEditorLines } from './mapEditor/editorModel';
import { MapEditorDialogs, useMapEditor } from './mapEditor/useMapEditor';
import { rulesOf } from './acl/ruleModel';
import { pairBlocks, planPairBlock } from './pairBlock';
import { buildTransit, type StationStatusKind } from './transitModel';
import { drawTransit } from './transitDrawing';
import './TopologyRoute.css';
import { Hint } from '../../ui/Hint';
import type { ReachMark } from './mesh/Reach';

const Reach = lazy(() => import('./mesh/Reach'));

// Read only when somebody looks back (ADR 0094).
const PastSign = lazy(() => import('./mesh/PastBar').then((module) => ({ default: module.PastSign })));
const PastBar = lazy(() => import('./mesh/PastBar').then((module) => ({ default: module.PastBar })));

export type ViewMode = 'CANVAS' | 'LIST';
export type { GroupBy } from './topologyGraph';

const SEARCH_LIMIT = 8;
/** Above this many devices each line is one stop with its count, until one is opened. */
const COLLAPSE_ABOVE = { phone: 40, tablet: 150, desktop: 300 } as const;
const ALL_LINES = '__every__';
const STATUS_ORDER = ['service', 'interrupted', 'unmeasured', 'blocked'] as const;

interface SelectedLink {
  source: string;
  target: string;
}

// Stable references so a query still loading its first page does not hand
// every dependent useMemo a fresh empty array on every render.
const EMPTY_NODES: TopologyNode[] = [];
const EMPTY_LINKS: TopologyLink[] = [];
const EMPTY_COMPARTMENTS: Compartment[] = [];
const EMPTY_RULES: AclRule[] = [];

export function TopologyRoute() {
  const { t } = useTranslation('topology');
  const navigate = useNavigate();

  const topologyQuery = useTopology();
  const compartmentsQuery = useCompartments();
  const aclRulesQuery = useAclRules();
  const unlockMutation = useUnlockGhostVaults();
  const lockMutation = useLockGhostVaults();
  const createRules = useCreateAclRules();
  const deleteRule = useDeleteAclRule();

  const size = useLayoutSize();
  const [chosenView, setViewMode] = useState<ViewMode>('CANVAS');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeResult, setActiveResult] = useState(0);
  const [groupBy, setGroupBy] = useState<GroupBy>('compartment');
  const [lineKey, setLineKey] = useState<string>(ALL_LINES);
  const [statusFilter, setStatusFilter] = useState<StationStatusKind | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedLink, setSelectedLink] = useState<SelectedLink | null>(null);

  // "Gets through?" (ADR 0093): the person and the service stand in the address, and what they concern on the map.
  const [params, setParams] = useSearchParams();
  const mayReach = mayDecideAccess(useContext(AuthContext)?.user ?? null);
  const reachOpen = mayReach && (params.has('person') || params.has('service'));
  const [reach, setReach] = useState<ReachMark | null>(null);
  const toggleReach = () => {
    const next = new URLSearchParams(params);
    // The question is about now, so it leaves the past.
    next.delete('at');
    next.delete('service');
    if (reachOpen && !isPast) next.delete('person');
    else next.set('person', '');
    setParams(next);
  };

  const [linkActionError, setLinkActionError] = useState<string | null>(null);
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  const [blockConfirmOpen, setBlockConfirmOpen] = useState(false);
  const [unlockDialogOpen, setUnlockDialogOpen] = useState(false);
  const [vaultPassword, setVaultPassword] = useState('');
  const [unlockError, setUnlockError] = useState<string | null>(null);

  const fleet = useNodes().data;
  const inventory = topologyQuery.data;
  const topology = useMemo(
    () => inventory && { ...inventory, nodes: withFleetFacts(inventory.nodes ?? [], fleet) },
    [inventory, fleet]
  );
  const labelOf = useCompartmentLabel();
  const rawNodes = topology?.nodes ?? EMPTY_NODES;
  // The default sub-network's database name never reaches the legend, map, table or detail panel.
  const liveNodes = useMemo(
    () =>
      rawNodes.map((node) =>
        isDefaultCompartment({ name: node.compartment_name })
          ? { ...node, compartment_name: labelOf({ name: node.compartment_name }) }
          : node
      ),
    [rawNodes, labelOf]
  );
  const liveLinks = topology?.links ?? EMPTY_LINKS;
  const compartments = compartmentsQuery.data ?? EMPTY_COMPARTMENTS;
  const aclRules = aclRulesQuery.data?.rules ?? EMPTY_RULES;
  // "Now" is when the data arrived, so ages and states do not tick between refreshes.
  const now = topologyQuery.dataUpdatedAt || 0;

  const isUnlocked = useMemo(
    () => liveNodes.some((n) => n.is_ghost_vault) || compartments.some((c) => c.is_hidden),
    [liveNodes, compartments]
  );

  // "Modifica la mappa": the same editor as the overview, drawn here as a list of lines and
  // devices next to this page's own map. It works from the transit model of the same inventory.
  const { t: tEdit } = useTranslation('mapEditor');
  const editorNoLine = tEdit('line.none');
  const editorCompartments = useMemo(
    () => compartments.map((compartment) => ({ ...compartment, name: labelOf(compartment) })),
    [compartments, labelOf]
  );
  const editorLines = useMemo(
    () =>
      toEditorLines(
        buildTransit(liveNodes, now, {
          noSubnetLabel: editorNoLine,
          shareHubs: false,
          compartments: editorCompartments,
          includeEmpty: true
        }).lines
      ),
    [liveNodes, now, editorNoLine, editorCompartments]
  );
  const editor = useMapEditor(editorLines);

  // A moment of the past: the devices and lines of today with the states of then. Which devices were connected to each
  // other is not known for it, so no connection is drawn, and nothing can be changed.
  const past = usePast();
  // Turned off on the Privacy page for everybody, an address with a moment in it shows the present.
  const pastOff = usePrivacy().data?.show_past === false;
  const pastAt = editor.active || pastOff ? null : past.at;
  const isPast = pastAt !== null;
  const viewMode = isPast ? 'CANVAS' : chosenView;
  const nodes = useMemo<TopologyNode[]>(
    () =>
      isPast
        ? liveNodes.map((node) => ({ ...node, past_state: past.states?.get(node.id) ?? 'unmeasured' }))
        : liveNodes,
    [isPast, liveNodes, past.states]
  );
  const links = isPast ? EMPTY_LINKS : liveLinks;
  const pastButton = useRef<HTMLButtonElement>(null);
  const backToNow = () => {
    past.close();
    pastButton.current?.focus({ preventScroll: true });
  };
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);

  // --- What is drawn: one line per group, one stop per device --------------------
  const otherLabel = t(
    groupBy === 'none'
      ? 'radial.allNodes'
      : groupBy === 'country'
        ? 'canvas.clusterUnknownLocation'
        : 'canvas.clusterOther'
  );
  // The model groups by sub-network, so any other grouping is handed to it as one.
  const byLine = groupBy === 'compartment' || editor.active;
  const grouped = useMemo(
    () =>
      byLine
        ? nodes
        : nodes.map((node) => {
            const { key, label } = groupValue(node, groupBy);
            const name = groupBy === 'role' ? t(`kind.${nodeKind(node)}`) : label;
            return {
              ...node,
              compartment_id: groupBy === 'role' ? nodeKind(node) : key,
              compartment_name: name || otherLabel
            };
          }),
    [nodes, byLine, groupBy, otherLabel, t]
  );
  const model = useMemo(
    () =>
      buildTransit(grouped, now, {
        noSubnetLabel: otherLabel,
        // A gateway several lines share is drawn once, only where the lines are sub-networks.
        shareHubs: byLine && nodes.length <= COLLAPSE_ABOVE[size] && (nodes.length > RING_MAX || editor.active),
        // Only which gateway serves which lines, as today: the map keeps its shape in the past.
        links: liveLinks,
        compartments: byLine ? editorCompartments : undefined,
        includeEmpty: editor.active
      }),
    [grouped, now, otherLabel, byLine, nodes.length, size, liveLinks, editorCompartments, editor.active]
  );
  const lineOf = useMemo(
    () => new Map(model.lines.flatMap((line) => line.stations.map((station) => [station.id, line.key] as const))),
    [model]
  );
  // A line that left the inventory leaves the filter too.
  const pickedLine = !editor.active && model.lines.some((line) => line.key === lineKey) ? lineKey : null;
  const collapsed = pickedLine === null && model.lines.length > 1 && nodes.length > COLLAPSE_ABOVE[size];

  // Few enough stops to draw the connections themselves: as a circle line, or beside the line on a phone.
  const shownCount = model.lines
    .filter((line) => pickedLine === null || line.key === pickedLine)
    .reduce((sum, line) => sum + line.stations.length, 0);
  const small = !editor.active && !collapsed && shownCount >= 2 && shownCount <= RING_MAX;

  const statusWord = (status: StationStatusKind) => t(`legend.station.${status}`);
  const { lines: mapLines, hubs: mapHubs } = useMemo(() => {
    const shown =
      pickedLine === null
        ? model
        : {
            // On its own a line shows every stop it has, the shared ones too.
            lines: model.lines
              .filter((line) => line.key === pickedLine)
              .map((line) => ({ ...line, stations: line.stations.map((station) => ({ ...station, shared: false })) })),
            hubs: []
          };
    return drawTransit(
      shown,
      {
        count: (count) => t('bubble.count', { count }),
        status: statusWord,
        describe: (station) =>
          [
            station.name,
            t(`kind.${station.role === 'device' ? nodeKind(nodeById.get(station.id)!) : 'gateway'}`),
            nodeById.get(station.id)?.past_state === 'absent' ? t('past.absent') : statusWord(station.status)
          ].join(', ')
      },
      { collapsed, keepEmpty: editor.active }
    );
    // statusWord and t change together with the language.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, nodeById, pickedLine, collapsed, t, editor.active]);

  // --- Search -----------------------------------------------------------------
  const query = searchQuery.trim();
  const results = useMemo(() => searchNodes(nodes, query, SEARCH_LIMIT), [nodes, query]);
  const matchIds = useMemo(
    () => new Set(query ? searchNodes(nodes, query, Number.POSITIVE_INFINITY).map((node) => node.id) : []),
    [nodes, query]
  );

  // --- Connections --------------------------------------------------------------
  const stateOf = useMemo(() => new Map(nodes.map((node) => [node.id, nodeState(node, now)])), [nodes, now]);
  const statusOf = (node: TopologyNode): StationStatusKind => STATE_STATION[stateOf.get(node.id) ?? 'unmeasured'];
  const statusCounts = STATUS_ORDER.map((status) => ({
    status,
    count: nodes.filter((node) => node.past_state !== 'absent' && statusOf(node) === status).length
  })).filter(({ count }) => count > 0);
  // A state nobody is in any more stops filtering by itself.
  const onlyStatus =
    statusCounts.length > 1 && statusCounts.some((s) => s.status === statusFilter) ? statusFilter : null;
  const faint = new Set(
    nodes
      .filter(
        (node) =>
          node.past_state === 'absent' ||
          (query && !matchIds.has(node.id)) ||
          (onlyStatus && statusOf(node) !== onlyStatus)
      )
      .map((node) => node.id)
  );
  // On a map of one stop per line, a line steps back when none of its devices is asked for.
  if (collapsed && faint.size > 0)
    for (const line of model.lines)
      if (line.stations.every((station) => faint.has(station.id))) faint.add(`line:${line.key}`);
  const stateOfLink = (link: TopologyLink) =>
    linkState(link, nodeById.get(link.source), nodeById.get(link.target), now);
  const linkCounts = useMemo(() => {
    const counts = Object.fromEntries(LINK_STATES.map((state) => [state, 0])) as Record<LinkState, number>;
    // "Off" and "isolated" are said of a device: the number beside them counts devices, not pairs.
    const off = new Set<string>();
    const isolated = new Set<string>();
    for (const link of links) {
      const state = linkState(link, nodeById.get(link.source), nodeById.get(link.target), now);
      counts[state] += 1;
      for (const id of [link.source, link.target]) {
        const node = nodeById.get(id);
        if (state === 'offline' && node && nodeState(node, now) === 'offline') off.add(id);
        if (state === 'quarantined' && node?.is_quarantined) isolated.add(id);
      }
    }
    return { ...counts, offline: off.size, quarantined: isolated.size };
  }, [links, nodeById, now]);
  const measured = links.some((link) => typeof link.transport === 'string' && link.transport !== '');

  const selectedNode = selectedNodeId ? (nodeById.get(selectedNodeId) ?? null) : null;
  const branches = useMemo(
    () => (selectedNodeId ? routesFrom(selectedNodeId, nodeById, links, now) : []),
    [selectedNodeId, nodeById, links, now]
  );
  const picked = useMemo(
    () =>
      selectedNodeId && !editor.active
        ? {
            id: selectedNodeId,
            stopped: new Set(
              branches.flatMap((branch) =>
                branch.stops.filter((stop) => isStopped(stop.state)).map((stop) => stop.node.id)
              )
            ),
            stoppedLabel: t('route.stopped'),
            relayed: new Set(
              branches.flatMap((branch) => branch.stops.filter((s) => s.state === 'relayed').map((s) => s.node.id))
            )
          }
        : reach && !selectedLink && !editor.active
          ? { id: reach.from, stopped: new Set(reach.closed ? [reach.to] : []), stoppedLabel: t('route.stopped') }
          : undefined,
    [selectedNodeId, selectedLink, branches, reach, editor.active, t]
  );
  const isSelectedLink = (link: TopologyLink) =>
    Boolean(
      selectedLink &&
        ((link.source === selectedLink.source && link.target === selectedLink.target) ||
          (link.source === selectedLink.target && link.target === selectedLink.source))
    );

  // What the key under the map counts: the picked device's connections, or all of them.
  const keyCounts = selectedNodeId
    ? LINK_STATES.map((state) => ({
        state,
        count: branches.flatMap((branch) => branch.stops).filter((stop) => stop.state === state).length
      }))
    : LINK_STATES.map((state) => ({ state, count: linkCounts[state] }));
  const drawnNodes = useMemo(
    () =>
      new Map(
        mapLines.flatMap((line) =>
          line.stations.flatMap((station) => {
            const node = nodeById.get(station.id);
            return node ? [[node.id, node] as const] : [];
          })
        )
      ),
    [mapLines, nodeById]
  );
  const ways = small
    ? waysToDraw(
        drawnNodes,
        links,
        now,
        (from, to, state) => `${from.name || from.id} — ${to.name || to.id}: ${t(`linkState.${state}`)}`
      )
    : [];
  const crowded = small && ways.length > ALL_WAYS_MAX;

  // --- Selection --------------------------------------------------------------
  const selectNode = useCallback((id: string) => {
    setSelectedNodeId(id);
    setSelectedLink(null);
    setLinkActionError(null);
    setLinkNotice(null);
  }, []);
  const mapRef = useRef<HTMLDivElement>(null);
  /** Brings a stop into view, once the map has drawn it. */
  const showStation = (id: string) => {
    window.setTimeout(() => {
      const stops = mapRef.current?.querySelectorAll<HTMLElement>('[data-station-id]') ?? [];
      [...stops]
        .find((stop) => stop.dataset.stationId === id)
        ?.scrollIntoView?.({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    }, 0);
  };
  const clearSelection = useCallback(() => {
    setSelectedNodeId(null);
    setSelectedLink(null);
  }, []);
  const goToNode = (id: string) => {
    selectNode(id);
    // On a map drawn as one stop per line, or on another line, the device is not there yet.
    if (collapsed || pickedLine !== null) setLineKey(lineOf.get(id) ?? ALL_LINES);
    // Where the details open under the map they are what comes into view (see InspectorFrame).
    if (small || !detailsAreStacked()) showStation(id);
  };
  const openStation = (id: string) => {
    if (id.startsWith('line:')) setLineKey(id.slice('line:'.length));
    else if (id === selectedNodeId) clearSelection();
    else {
      selectNode(id);
      // On a small screen the bar with the name comes up over the map: keep the stop clear of it.
      if (small && detailsAreStacked()) showStation(id);
    }
  };
  const selectLink = useCallback((link: TopologyLink) => {
    setSelectedLink({ source: link.source, target: link.target });
    setSelectedNodeId(null);
    setLinkActionError(null);
    setLinkNotice(null);
  }, []);
  const selectedWay = selectedLink
    ? wayId(selectedLink.source, selectedLink.target)
    : reach && !selectedNodeId
      ? wayId(reach.from, reach.to)
      : undefined;
  const openWay = (id: string) => {
    const link = links.find((candidate) => wayId(candidate.source, candidate.target) === id);
    if (link) selectLink(link);
  };
  const closeInspector = () => {
    const returnTo = selectedNodeId ?? selectedLink?.source;
    clearSelection();
    const stops = [...(mapRef.current?.querySelectorAll<HTMLElement>('[data-station-id]') ?? [])];
    (stops.find((stop) => stop.dataset.stationId === returnTo) ?? stops[0])?.focus();
  };

  // --- Link actions -----------------------------------------------------------
  const linkSourceNode = selectedLink ? (nodeById.get(selectedLink.source) ?? null) : null;
  const linkTargetNode = selectedLink ? (nodeById.get(selectedLink.target) ?? null) : null;
  const selectedLinkData = selectedLink ? (links.find(isSelectedLink) ?? null) : null;

  // Blocked is what the server's reading of all the rules says, never the mere existence of a
  // blocking rule: one may cover a single direction or port, or come after a rule that allows.
  const isLinkCut = selectedLinkData?.is_visible === false;
  const blocksOfPair = useMemo(
    () =>
      linkSourceNode?.overlay_ipv4 && linkTargetNode?.overlay_ipv4
        ? pairBlocks(linkSourceNode.overlay_ipv4, linkTargetNode.overlay_ipv4, aclRules)
        : [],
    [aclRules, linkSourceNode, linkTargetNode]
  );

  /** What the server says about the selected pair now: allowed, blocked, or not known. */
  const readPair = async (pair: SelectedLink): Promise<boolean | undefined> => {
    const { data, isError } = await topologyQuery.refetch();
    if (isError) return undefined;
    const key = wayId(pair.source, pair.target);
    const link = data?.links?.find((candidate) => wayId(candidate.source, candidate.target) === key);
    return link && link.is_visible !== false;
  };

  /**
   * Blocks a link as one change: two rules, one per direction, that the server writes together or
   * not at all. The rules are read again first, so the two go before every rule that allows.
   */
  const handleCut = async () => {
    setBlockConfirmOpen(false);
    const a = linkSourceNode?.overlay_ipv4;
    const b = linkTargetNode?.overlay_ipv4;
    setLinkActionError(null);
    setLinkNotice(null);
    if (!selectedLink || !a || !b) {
      setLinkActionError(t('canvas.needsOverlayIp'));
      return;
    }
    const current = await aclRulesQuery.refetch();
    if (current.isError || !current.data) {
      setLinkActionError(because(t('canvas.cutFailed'), current.error));
      return;
    }
    // Named for whoever runs the platform: without it the rules would go to their own organisation.
    const owner = fleet?.find((node) => node.id === selectedLink.source)?.organization_id;
    const organization_id = typeof owner === 'string' ? owner : undefined;
    const rules = current.data.rules ?? [];
    const plan = planPairBlock(a, b, organization_id ? rulesOf(organization_id, rules) : rules);
    if (!plan) {
      setLinkActionError(t('canvas.cutNoRoom'));
      return;
    }
    try {
      await createRules.mutateAsync(organization_id ? plan.map((rule) => ({ ...rule, organization_id })) : plan);
    } catch (error) {
      setLinkActionError(because(t('canvas.cutFailed'), error));
      return;
    }
    if ((await readPair(selectedLink)) === false) setLinkNotice(t('canvas.done'));
    else setLinkActionError(t('canvas.cutUnconfirmed'));
  };

  /**
   * Unblocks a link: deletes each rule that blocks the pair, then reads the rule list again. A
   * rule still present is named, and the link counts as open only when the server says so.
   */
  const handleRestore = async () => {
    if (!selectedLink) return;
    setLinkActionError(null);
    setLinkNotice(null);
    const ids = blocksOfPair.map((rule) => rule.id);
    for (const id of ids) {
      try {
        await deleteRule.mutateAsync(id);
      } catch {
        // The refetch below decides what survived; nothing is assumed here.
      }
    }
    const refreshed = await aclRulesQuery.refetch();
    const survivors = (refreshed.data?.rules ?? []).filter((rule) => ids.includes(rule.id)).map((rule) => rule.id);
    if (survivors.length > 0) setLinkActionError(t('canvas.restorePartial', { ids: survivors.join(', ') }));
    else if ((await readPair(selectedLink)) === true) setLinkNotice(t('canvas.restoreDone'));
    else setLinkActionError(t('canvas.restoreUnconfirmed'));
  };
  const linkBusy = createRules.isPending || deleteRule.isPending;

  const handleUnlock = async () => {
    setUnlockError(null);
    try {
      await unlockMutation.mutateAsync(vaultPassword);
      setUnlockDialogOpen(false);
      setVaultPassword('');
    } catch (err) {
      setUnlockError(refusedSecret(err) ? t('vault.unlockFailed') : because('', err));
    }
  };

  // --- Inspector data ---------------------------------------------------------
  const selectedLinks = selectedNode
    ? links.filter(
        (link) => link.is_visible !== false && (link.source === selectedNode.id || link.target === selectedNode.id)
      )
    : [];
  const gatewayNode =
    nodes.find((node) => node.id === selectedNode?.gateway_node_id) ??
    nodes.find((node) => node.is_profile_gateway === true) ??
    null;
  const measuredSummary = (() => {
    const direct = selectedLinks.filter((link) => stateOfLink(link) === 'direct').length;
    const relayed = selectedLinks.filter((link) => stateOfLink(link) === 'relayed').length;
    if (direct + relayed === 0) return null;
    return t('inspector.pathMeasured', { direct, relayed });
  })();

  // --- List view --------------------------------------------------------------
  const listRows = query
    ? nodes.filter((node) => matchIds.has(node.id) || (node.id ?? '').toLowerCase().includes(query.toLowerCase()))
    : nodes;
  const listColumns: TableColumn<TopologyNode>[] = [
    {
      id: 'node',
      header: t('columns.node'),
      cell: (row) => (
        <div className="flex items-center gap-2">
          <span className="text-body font-semibold text-content">{row.name || row.id}</span>
          {row.is_ghost_vault && (
            <Badge tone="warning" className="text-caption">
              {t('nodeDrawer.ghostVaultNode')}
            </Badge>
          )}
        </div>
      )
    },
    {
      id: 'role',
      header: t('columns.role'),
      cell: (row) => <span>{t(`kind.${nodeKind(row)}`)}</span>
    },
    {
      id: 'overlayIp',
      header: t('nodeDrawer.overlayIp'),
      cell: (row) =>
        row.overlay_ipv4 ? <CodeText>{row.overlay_ipv4}</CodeText> : <span className="text-muted">—</span>
    },
    {
      id: 'compartment',
      header: t('nodeDrawer.compartment'),
      cell: (row) => <span className="text-caption text-muted">{row.compartment_name || '—'}</span>
    },
    {
      id: 'latency',
      header: t('nodeDrawer.latency'),
      numeric: true,
      cell: (row) => (
        <span className="text-caption text-muted">
          <ResponseValue rttMs={row.rtt_ms} measuredAt={row.rtt_measured_at} />
        </span>
      )
    },
    {
      id: 'consoleLink',
      header: t('nodeDrawer.consoleLink'),
      numeric: true,
      cell: (row) =>
        row.latency_ms === null || row.latency_ms === undefined ? (
          <NotMeasured />
        ) : (
          <span className="text-caption text-muted">{`${row.latency_ms} ms`}</span>
        )
    },
    {
      id: 'status',
      header: t('columns.status'),
      cell: (row) => {
        const state = stateOf.get(row.id) ?? 'unmeasured';
        return <StationStatus kind={STATE_STATION[state]}>{t(stateLabelKey(state))}</StationStatus>;
      }
    }
  ];

  const noNodesAtAll = nodes.length === 0;
  const single = nodes.length === 1;
  const groupOptions = [
    { value: 'compartment', label: t('canvas.groupCompartment') },
    { value: 'country', label: t('canvas.groupCountry') },
    { value: 'role', label: t('canvas.groupRole') },
    { value: 'none', label: t('canvas.groupNone') }
  ];
  const lineOptions = [
    { value: ALL_LINES, label: t('line.all') },
    ...model.lines.filter((line) => line.stations.length > 0).map((line) => ({ value: line.key, label: line.label }))
  ];

  const searchBox = (
    <div className="mesh-search">
      <Search className="mesh-search-icon" aria-hidden="true" />
      <Input
        value={searchQuery}
        onChange={(event) => {
          setSearchQuery(event.target.value);
          setSearchOpen(true);
          setActiveResult(0);
        }}
        onFocus={() => setSearchOpen(true)}
        onBlur={() => setSearchOpen(false)}
        onKeyDown={(event) => {
          if (viewMode !== 'CANVAS' || results.length === 0) return;
          if (event.key === 'ArrowDown') setActiveResult((index) => Math.min(results.length - 1, index + 1));
          else if (event.key === 'ArrowUp') setActiveResult((index) => Math.max(0, index - 1));
          else if (event.key === 'Enter') {
            goToNode(results[activeResult]!.id);
            setSearchOpen(false);
          } else if (event.key === 'Escape') setSearchOpen(false);
          else return;
          event.preventDefault();
        }}
        placeholder={t('searchPlaceholder')}
        aria-label={t('searchPlaceholder')}
        role={viewMode === 'CANVAS' ? 'combobox' : undefined}
        aria-expanded={viewMode === 'CANVAS' ? searchOpen && query !== '' : undefined}
        aria-controls={viewMode === 'CANVAS' ? 'mesh-search-results' : undefined}
        aria-activedescendant={
          viewMode === 'CANVAS' && searchOpen && results[activeResult] ? `mesh-result-${activeResult}` : undefined
        }
        aria-autocomplete={viewMode === 'CANVAS' ? 'list' : undefined}
        className="pl-9"
      />
      {viewMode === 'CANVAS' && searchOpen && query !== '' && (
        <div id="mesh-search-results" role="listbox" aria-label={t('search.results')} className="mesh-search-results">
          {results.length === 0 ? (
            <div role="option" aria-selected="false" aria-disabled="true" className="mesh-search-empty">
              {t('search.none')}
            </div>
          ) : (
            results.map((node, index) => (
              <div
                key={node.id}
                id={`mesh-result-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={index === activeResult}
                onMouseDown={(event) => {
                  event.preventDefault();
                  goToNode(node.id);
                  setSearchOpen(false);
                }}
              >
                <span>{node.name || node.id}</span>
                <span className="mesh-search-meta">{node.overlay_ipv4 || t(`kind.${nodeKind(node)}`)}</span>
              </div>
            ))
          )}
        </div>
      )}
      {viewMode === 'CANVAS' && query !== '' && (
        <p className="sr-only" role="status">
          {t('search.count', { count: matchIds.size })}
        </p>
      )}
    </div>
  );

  return (
    <PageFrame>
      <div className="mesh-route">
        <PageHeader
          title={t('title')}
          hint={t('description')}
          actions={
            <div className="flex flex-wrap items-center gap-2 max-sm:[&_button:not([data-hint])_svg]:hidden">
              {!(topologyQuery.isSuccess && noNodesAtAll) && (
                <>
                  <span className="mr-2 inline-flex items-center gap-1 max-md:w-full">
                    <span
                      role="group"
                      aria-label={t('views')}
                      className="inline-flex gap-1 rounded-control bg-surface-sunken p-1"
                    >
                      <Button
                        variant={viewMode === 'CANVAS' && !isPast ? 'primary' : 'ghost'}
                        size="sm"
                        icon={Network}
                        aria-pressed={viewMode === 'CANVAS' && !isPast}
                        onClick={() => {
                          setViewMode('CANVAS');
                          if (isPast) past.close();
                        }}
                      >
                        {t('view.canvasMode')}
                      </Button>
                      <Button
                        variant={viewMode === 'LIST' ? 'primary' : 'ghost'}
                        size="sm"
                        icon={List}
                        aria-pressed={viewMode === 'LIST'}
                        onClick={() => {
                          setViewMode('LIST');
                          if (isPast) past.close();
                        }}
                      >
                        {t('view.listMode')}
                      </Button>
                      {!editor.active && !pastOff && (
                        <Button
                          ref={pastButton}
                          variant={isPast ? 'primary' : 'ghost'}
                          size="sm"
                          icon={History}
                          aria-pressed={isPast}
                          onClick={() => {
                            setViewMode('CANVAS');
                            clearSelection();
                            if (isPast) past.close();
                            else past.open();
                          }}
                        >
                          {t('past.button')}
                        </Button>
                      )}
                    </span>
                    {!editor.active && !pastOff && <Hint about={t('past.button')}>{t('past.hint')}</Hint>}
                  </span>
                  {!editor.active && !isPast && <MapEditorBar api={editor} short />}
                  {mayReach && (
                    <Button
                      variant={reachOpen && !isPast ? 'primary' : 'secondary'}
                      size="sm"
                      icon={Route}
                      aria-expanded={reachOpen && !isPast}
                      onClick={toggleReach}
                    >
                      {t('reach')}
                    </Button>
                  )}
                </>
              )}
              {isUnlocked ? (
                <Button
                  variant="danger"
                  size="sm"
                  icon={Lock}
                  onClick={() => lockMutation.mutate()}
                  loading={lockMutation.isPending}
                >
                  {t('vault.lockAction')}
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={KeyRound}
                  onClick={() => {
                    setUnlockError(null);
                    setVaultPassword('');
                    setUnlockDialogOpen(true);
                  }}
                >
                  {t('vault.unlockAction')}
                </Button>
              )}
            </div>
          }
        />

        {reachOpen && !isPast && (
          <Suspense fallback={<Skeleton lines={3} />}>
            <Reach onMark={setReach} />
          </Suspense>
        )}

        {topology?.policy_is_open && !isPast && (
          <div className="mesh-summary">
            <details className="mesh-policy-disclosure">
              <summary>
                <ShieldAlert aria-hidden="true" size={14} />
                {t('radial.openPolicy')}
              </summary>
              <p>{t('policyOpenNotice')}</p>
            </details>
          </div>
        )}

        {editor.active && (
          <div className="space-y-4 py-3">
            <MapEditorBar api={editor} />
            <details className="text-body text-ink">
              <summary className="inline-flex min-h-8 cursor-pointer items-center rounded-control underline focus-visible:outline-focus">
                {t('overview:map.editList')}
              </summary>
              <div className="mt-3">
                <EditorPanel api={editor} />
              </div>
            </details>
          </div>
        )}
        <MapEditorDialogs api={editor} />

        {topologyQuery.isPending ? (
          <div role="status" aria-label={t('radial.loading')} className="p-6">
            <Skeleton lines={8} />
          </div>
        ) : topologyQuery.isError ? (
          <ErrorState error={topologyQuery.error} onRetry={() => void topologyQuery.refetch()} />
        ) : noNodesAtAll ? (
          <Card>
            <EmptyState
              title={t('empty.title')}
              body={t('empty.enrollFirst')}
              action={
                <Button variant="primary" icon={Plus} onClick={() => navigate(ROUTES.meAdd)}>
                  {t('empty.action')}
                </Button>
              }
            />
          </Card>
        ) : viewMode === 'LIST' ? (
          <>
            <div className="mesh-toolbar mesh-toolbar--list">{searchBox}</div>
            {size === 'phone' && listRows.length > 0 ? (
              // Seven columns do not fit a phone: a row per device, as on the devices page.
              <StationRowList label={t('title')}>
                {listRows.map((row) => {
                  const state = stateOf.get(row.id) ?? 'unmeasured';
                  return (
                    <StationRow
                      key={row.id}
                      kind={STATE_STATION[state]}
                      title={row.name || row.id}
                      meta={[t(stateLabelKey(state)), row.overlay_ipv4, row.compartment_name]
                        .filter(Boolean)
                        .join(', ')}
                      onSelect={() => navigate(nodePath(row.id))}
                    />
                  );
                })}
              </StationRowList>
            ) : (
              <Card flush>
                <Table<TopologyNode>
                  caption={t('title')}
                  columns={listColumns}
                  rows={listRows}
                  rowKey={(row) => row.id}
                  empty={<EmptyState title={t('empty.filteredTitle')} body={t('empty.desc')} />}
                />
              </Card>
            )}
          </>
        ) : (
          <Card flush className="mesh-surface">
            <div className="mesh-toolbar">
              {searchBox}
              {!editor.active && (
                <div className="mesh-toolbar-group">
                  <span className="mesh-toolbar-label">{t('canvas.groupByLabel')}</span>
                  <div className="w-40">
                    <Select
                      value={groupBy}
                      onValueChange={(value) => {
                        setGroupBy(value as GroupBy);
                        setLineKey(ALL_LINES);
                      }}
                      options={groupOptions}
                      aria-label={t('canvas.groupByLabel')}
                    />
                  </div>
                </div>
              )}
              {!editor.active && lineOptions.length > 2 && (nodes.length > RING_MAX || pickedLine !== null) && (
                <div className="mesh-toolbar-group">
                  <span className="mesh-toolbar-label">{t('line.label')}</span>
                  <div className="w-48">
                    <Select
                      value={pickedLine ?? ALL_LINES}
                      onValueChange={setLineKey}
                      options={lineOptions}
                      aria-label={t('line.label')}
                    />
                  </div>
                </div>
              )}
              <span className="mesh-toolbar-end">{isUnlocked ? t('vault.unlockedBadge') : t('vault.lockedBadge')}</span>
            </div>
            <div className="mesh-workspace">
              <div className="mesh-map-panel" data-past={isPast || undefined} ref={mapRef}>
                {isPast && (
                  <Suspense>
                    <PastSign at={pastAt} onNow={backToNow} />
                  </Suspense>
                )}
                {statusCounts.length > 0 && (
                  <ul aria-label={t('legend.states')} className="mesh-key mesh-key--states">
                    {statusCounts.map(({ status, count }) => {
                      const words = (
                        <>
                          <StationSymbol kind={status} size={16} className={mapTone(status) ?? 'text-ink'} />
                          {statusWord(status)} <strong>{count}</strong>
                        </>
                      );
                      return (
                        <li key={status}>
                          {statusCounts.length > 1 ? (
                            <button
                              type="button"
                              aria-pressed={onlyStatus === status}
                              title={t('legend.only')}
                              onClick={() => setStatusFilter(onlyStatus === status ? null : status)}
                            >
                              {words}
                            </button>
                          ) : (
                            words
                          )}
                        </li>
                      );
                    })}
                    {nodes.some((node) => nodeKind(node) === 'gateway') && (
                      <li>
                        <StationSymbol kind="interchange" size={16} className="text-ink" />
                        {t('kind.gateway')}
                      </li>
                    )}
                  </ul>
                )}
                {small && size !== 'phone' ? (
                  <RingMap
                    lines={mapLines}
                    ways={{ ways, selected: selectedWay, onOpen: openWay }}
                    onOpenStation={openStation}
                    picked={picked}
                    faint={faint}
                    label={t('title')}
                    help={isPast ? undefined : t('mirror.help')}
                  />
                ) : (
                  <TransitMap
                    lines={mapLines}
                    hubs={mapHubs}
                    onOpenStation={openStation}
                    edit={editor.active ? editor.mapEdit : undefined}
                    picked={picked}
                    faint={faint}
                    ways={small ? { ways, selected: selectedWay, onOpen: openWay } : undefined}
                    still={isPast}
                    label={t('title')}
                    help={isPast ? undefined : t('mirror.help')}
                  />
                )}
                {isPast && (
                  <Suspense>
                    <PastBar
                      at={pastAt}
                      onMove={past.move}
                      onStates={past.setStates}
                      nodes={liveNodes}
                      picked={selectedNode}
                      onEveryDevice={clearSelection}
                    />
                  </Suspense>
                )}
                {small && !isPast && (selectedNode || selectedLinkData) && (
                  // Only where the details open under the map (see TopologyRoute.css).
                  <div className="mesh-picked">
                    <span className="min-w-0 truncate font-bold">
                      {selectedNode
                        ? selectedNode.name || selectedNode.id
                        : [linkSourceNode, linkTargetNode].map((node) => node?.name || node?.id).join(' — ')}
                    </span>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => showDetails(document.querySelector<HTMLElement>('.mesh-inspector'))}
                    >
                      {t('inspector.show')}
                    </Button>
                  </div>
                )}
                {collapsed && <p className="mesh-note">{t('line.collapsed')}</p>}
                {single && !isPast && (
                  <div className="mesh-single" role="note">
                    <p className="mesh-single-title">{t('single.title')}</p>
                    <p>{t('single.body')}</p>
                    <Button variant="secondary" size="sm" icon={Plus} onClick={() => navigate(ROUTES.meAdd)}>
                      {t('empty.action')}
                    </Button>
                  </div>
                )}
                {links.length > 0 && (
                  <>
                    <h2 className="mesh-key-title flex items-center gap-1">
                      {selectedNode
                        ? t('legend.linksOf', { name: selectedNode.name || selectedNode.id })
                        : t('legend.links')}
                      <Hint about={t('legend.links')}>
                        {!measured && <span className="mb-1.5 block">{t('legend.notMeasured')}</span>}
                        <span className="block">{t('graph.scopedCounts')}</span>
                      </Hint>
                    </h2>
                    <ul className="mesh-key">
                      {keyCounts
                        .filter(({ count }) => count > 0)
                        .map(({ state, count }) => (
                          <li key={state} data-link-count={state}>
                            <RouteSample state={state} />
                            {t(`linkState.${state}`)} <strong>{count}</strong>
                          </li>
                        ))}
                    </ul>
                  </>
                )}
                {!isPast && !single && !collapsed && !selectedNode && !selectedLink && (
                  <p className="mesh-note flex items-center gap-1">
                    {t('canvas.pick')}
                    <Hint about={t('canvas.pick')}>{t(crowded ? 'canvas.hintMany' : 'canvas.hint')}</Hint>
                  </p>
                )}
              </div>

              {!isPast && ((selectedLink && selectedLinkData) || selectedNode) ? (
                <InspectorFrame
                  subject={selectedLink ? `${selectedLink.source} ${selectedLink.target}` : (selectedNodeId ?? '')}
                  stayOnMap={small}
                  onClose={closeInspector}
                >
                  {selectedLink && selectedLinkData ? (
                    <LinkDetails
                      source={linkSourceNode}
                      target={linkTargetNode}
                      link={selectedLinkData}
                      state={stateOfLink(selectedLinkData)}
                      cut={isLinkCut}
                      error={linkActionError}
                      notice={linkNotice}
                      busy={linkBusy}
                      canRestore={blocksOfPair.length > 0}
                      onPeer={goToNode}
                      onBlock={() => setBlockConfirmOpen(true)}
                      onRestore={() => void handleRestore()}
                    />
                  ) : selectedNode ? (
                    <DeviceDetails
                      node={selectedNode}
                      kind={nodeKind(selectedNode)}
                      state={stateOf.get(selectedNode.id)!}
                      now={now}
                      gateway={gatewayNode}
                      allowedCount={selectedLinks.length}
                      measuredSummary={measuredSummary}
                      branches={branches}
                      stateOf={(id) => stateOf.get(id) ?? 'unmeasured'}
                      onPeer={goToNode}
                      onLink={selectLink}
                      onOpenDevice={() => navigate(nodePath(selectedNode.id))}
                    />
                  ) : null}
                </InspectorFrame>
              ) : null}
            </div>
          </Card>
        )}

        <ConfirmDialog
          open={blockConfirmOpen && !isPast}
          onOpenChange={setBlockConfirmOpen}
          title={t('canvas.confirmTitle')}
          description={t('canvas.confirmBody')}
          confirmLabel={t('canvas.cutAction')}
          tone="danger"
          onConfirm={() => void handleCut()}
          busy={linkBusy}
        />

        <Dialog
          open={unlockDialogOpen}
          onOpenChange={(open) => {
            setUnlockDialogOpen(open);
            if (!open) setUnlockError(null);
          }}
          title={t('vault.dialogTitle')}
          hint={t('vault.dialogDesc')}
          footer={
            <>
              <Button variant="secondary" onClick={() => setUnlockDialogOpen(false)}>
                {t('vault.cancel')}
              </Button>
              <Button variant="primary" onClick={handleUnlock} loading={unlockMutation.isPending}>
                {t('vault.confirmUnlock')}
              </Button>
            </>
          }
        >
          <FormField label={t('vault.passwordLabel')} error={unlockError}>
            <Input
              type="password"
              value={vaultPassword}
              onChange={(e) => setVaultPassword(e.target.value)}
              placeholder={t('vault.passwordPlaceholder')}
            />
          </FormField>
        </Dialog>
      </div>
    </PageFrame>
  );
}

export default TopologyRoute;
