import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink, Link2, Scissors, X } from '../../../ui/icons';
import type { TopologyLink, TopologyNode } from '../../../services/types';
import { mapTone } from '../../../charts/TransitMap';
import { Badge } from '../../../ui/Badge';
import { Button } from '../../../ui/Button';
import { CodeText } from '../../../ui/CodeText';
import { prefersReducedMotion } from '../../../ui/motion';
import { StationStatus } from '../../../ui/StationSymbol';
import { GlossaryHint } from '../../GlossaryHint';
import { formatRelativeTime } from '../../../i18n/format';
import { STATE_STATION, nodeKind, type LinkState, type NodeKind, type NodeState } from '../topologyGraph';
import { RouteMap, RouteSample } from './RouteMap';
import type { RouteBranch } from './routes';
import { ConnectionMethodValue, ExitStateValue, LocationValue, ResponseValue } from '../liveValues';
import { WithHint } from '../../../ui/Hint';

interface DeviceDetailsProps {
  node: TopologyNode;
  kind: NodeKind;
  state: NodeState;
  now: number;
  gateway: TopologyNode | null;
  allowedCount: number;
  measuredSummary: string | null;
  /** The lines that leave this device. */
  branches: RouteBranch[];
  stateOf: (id: string) => NodeState;
  onPeer: (id: string) => void;
  onLink: (link: TopologyLink) => void;
  onOpenDevice: () => void;
}

interface LinkDetailsProps {
  source: TopologyNode | null;
  target: TopologyNode | null;
  link: TopologyLink;
  state: LinkState;
  cut: boolean;
  error: string | null;
  notice: string | null;
  busy: boolean;
  canRestore: boolean;
  onPeer: (id: string) => void;
  onBlock: () => void;
  onRestore: () => void;
}

export function stateLabelKey(state: NodeState): string {
  return `nodeState.${state}`;
}

function Row({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div>
      <dt>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function DeviceDetails(props: DeviceDetailsProps) {
  const { t, i18n } = useTranslation('topology');
  const { node, kind, state } = props;
  const seen = formatRelativeTime(
    i18n.language,
    (node.last_seen_at as string | null | undefined) ?? null,
    new Date(props.now)
  );
  const path =
    kind === 'profile'
      ? props.gateway
        ? t('inspector.pathGateway', { name: props.gateway.name || props.gateway.id })
        : t('inspector.pathGatewayUnknown')
      : (props.measuredSummary ?? t('state.notMeasured'));

  return (
    <div className="mesh-inspector-body">
      <div className="mesh-inspector-title">
        <h2>{node.name || node.id}</h2>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <StationStatus kind={STATE_STATION[state]}>{t(stateLabelKey(state))}</StationStatus>
        {node.is_ghost_vault && <Badge tone="warning">{t('nodeDrawer.ghostVaultNode')}</Badge>}
      </div>
      {node.overlay_ipv4 && (
        <span className="flex items-center gap-1">
          <CodeText>{node.overlay_ipv4}</CodeText>
          <GlossaryHint
            text={t('glossary:terms.overlayAddress.body')}
            label={t('glossary:ariaLabel', { term: t('glossary:terms.overlayAddress.term') })}
          />
        </span>
      )}

      <div role="group" aria-label={t('route.title', { name: node.name || node.id })}>
        <WithHint about={t('route.heading')} hint={t('graph.policyOnly')}>
          <h3 className="text-body font-bold text-ink">{t('route.heading')}</h3>
        </WithHint>
        {props.branches.length === 0 ? (
          <p className="mt-2 text-body text-ink">{t('route.none')}</p>
        ) : (
          <RouteMap
            key={node.id}
            branches={props.branches}
            from={node.name || node.id}
            symbolOf={(peer) => {
              const status = STATE_STATION[props.stateOf(peer.id)];
              const gateway = status === 'service' && nodeKind(peer) === 'gateway';
              // The same symbol in the same colour as on the map.
              return { symbol: gateway ? 'interchange' : status, tone: mapTone(status) ?? 'text-ink' };
            }}
            onStop={props.onPeer}
            onLink={props.onLink}
          />
        )}
      </div>

      <dl className="mesh-facts">
        <Row term={t('nodeDrawer.role')}>{t(`kind.${kind}`)}</Row>
        <Row term={t('nodeDrawer.compartment')}>{node.compartment_name || '—'}</Row>
        <Row term={t('inspector.lastSeen')}>{seen ?? '—'}</Row>
        <Row term={t('nodeDrawer.latency')}>
          <ResponseValue rttMs={node.rtt_ms} measuredAt={node.rtt_measured_at} now={props.now} />
        </Row>
        <Row term={t('nodeDrawer.consoleLink')}>
          {node.latency_ms !== null && node.latency_ms !== undefined ? `${node.latency_ms} ms` : t('state.notMeasured')}
        </Row>
        <Row term={t('inspector.path')}>{path}</Row>
        {node.client_transport && (
          <Row term={t('live.connectionTerm')}>
            <ConnectionMethodValue transport={node.client_transport} now={props.now} />
          </Row>
        )}
        {node.client_transport?.exit_state && (
          <Row term={t('live.exitTerm')}>
            <ExitStateValue state={node.client_transport.exit_state} />
          </Row>
        )}
        <Row term={t('nodeDrawer.country')}>
          <LocationValue countryCode={node.country} />
        </Row>
      </dl>
      <p className="mesh-inspector-meta">
        {t('radial.allowedPairs')}: {props.allowedCount}
      </p>

      <Button variant="secondary" size="sm" icon={ExternalLink} onClick={props.onOpenDevice}>
        {t('nodeDrawer.viewDetails')}
      </Button>
    </div>
  );
}

export function LinkDetails(props: LinkDetailsProps) {
  const { t, i18n } = useTranslation('topology');
  const handshake = formatRelativeTime(
    i18n.language,
    (props.link.last_handshake_at as string | null | undefined) ?? null
  );
  const endpoint = (node: TopologyNode | null, id: string) => (
    <button type="button" className="mesh-peer" onClick={() => props.onPeer(id)}>
      <span className="mesh-peer-name">{node?.name || id}</span>
    </button>
  );
  return (
    <div className="mesh-inspector-body">
      <div className="mesh-inspector-title">
        <h2>{t('canvas.linkTitle')}</h2>
      </div>
      <div>
        <Badge tone={props.cut ? 'danger' : 'neutral'}>{t(`linkState.${props.state}`)}</Badge>
        <RouteSample state={props.state} className="mt-3 block" />
      </div>
      <div className="mesh-endpoints">
        {endpoint(props.source, props.link.source)}
        {endpoint(props.target, props.link.target)}
      </div>
      <dl className="mesh-facts">
        <Row term={t('radial.transport')}>
          {props.state === 'direct' || props.state === 'relayed'
            ? t(`linkState.${props.state}`)
            : t('state.notMeasured')}
        </Row>
        <Row term={t('inspector.lastHandshake')}>{handshake ?? '—'}</Row>
      </dl>
      {props.error && (
        <p role="alert" className="text-caption text-danger">
          {props.error}
        </p>
      )}
      {props.notice && (
        <p role="status" className="text-caption text-success">
          {props.notice}
        </p>
      )}
      {props.cut ? (
        <Button
          variant="secondary"
          size="sm"
          icon={Link2}
          onClick={props.onRestore}
          loading={props.busy}
          disabled={!props.canRestore}
        >
          {t('canvas.restoreAction')}
        </Button>
      ) : (
        <Button variant="danger" size="sm" icon={Scissors} onClick={props.onBlock} loading={props.busy}>
          {t('canvas.cutAction')}
        </Button>
      )}
    </div>
  );
}

/** Where the details sit under the map and not beside it; the same width as in TopologyRoute.css. */
const STACKED = '(max-width: 1280px)';
export const detailsAreStacked = () => window.matchMedia?.(STACKED).matches ?? false;

/** Brings the details into view, and the focus with them. */
export function showDetails(panel: HTMLElement | null | undefined) {
  panel?.focus({ preventScroll: true });
  panel?.scrollIntoView?.({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

export interface InspectorFrameProps {
  /** What the details are about; when it changes, they are brought to the person. */
  subject: string;
  /** Under a map that draws the connections themselves, the map stays in view until the details are asked for. */
  stayOnMap?: boolean;
  onClose: () => void;
  children: React.ReactNode;
}

export function InspectorFrame({ subject, stayOnMap = false, onClose, children }: InspectorFrameProps) {
  const { t } = useTranslation('topology');
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const stacked = detailsAreStacked();
    // Picking a device from inside the panel removes the button that had the focus.
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (stacked && stayOnMap && !lost) return;
    if (stacked) showDetails(panel.current);
    else {
      if (lost) panel.current?.focus({ preventScroll: true });
      panel.current?.scrollTo?.({ top: 0 });
    }
    // Only a new subject moves the page, not a change of layout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subject]);
  return (
    <aside ref={panel} tabIndex={-1} className="mesh-inspector" aria-label={t('nodeDrawer.title')}>
      <button type="button" className="mesh-inspector-close" aria-label={t('radial.closeDetails')} onClick={onClose}>
        <X size={18} aria-hidden="true" />
      </button>
      {children}
    </aside>
  );
}
