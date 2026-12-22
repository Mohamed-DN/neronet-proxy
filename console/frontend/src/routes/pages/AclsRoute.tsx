import { useContext, useMemo, useState } from 'react';
import { Play, Plus, Search, ShieldAlert, ShieldCheck, Sliders, Trash2, Edit2 } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { GlossaryHint } from '../GlossaryHint';
import AuthContext from '../../context/AuthContext';
import { effectiveRole } from '../../services/roles';
import { PolicyTestFailures, PolicyTestsCard } from './PolicyTestsCard';
import { EndField } from './acl/EndField';
import { ImpactPanel, lostCount, useImpact } from './acl/ImpactPanel';
import { ProtectDialog } from './acl/ProtectDialog';
import { RuleForm, draftOf, newRule, problemOf } from './acl/RuleForm';
import {
  KEEP_OPEN_PRIORITY,
  destinationOf,
  deviceAt,
  deviceName,
  pickableDevices,
  sourceOf,
  trafficOf,
  type RuleDraft,
  leavesTheMesh,
  rulesOf
} from './acl/ruleModel';
import { endWords, trafficWords } from './acl/words';

import {
  useAclDefaultPolicy,
  useAclRules,
  useCompiledPolicy,
  useCreateAclRule,
  useCreatePolicyTest,
  policyTestFailuresOf,
  useDeleteAclRule,
  useNodes,
  useSimulateAcl,
  useUpdateAclDefaultPolicy,
  useUpdateAclRule
} from '../../services/queries';
import type { AclPolicyTestFailure, AclRule, AclSimulationResult, MeshNode } from '../../services/types';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CodeText,
  ConfirmDialog,
  Dialog,
  ResponsiveDetail,
  StationRow,
  StationRowList,
  EmptyState,
  ErrorState,
  FormField,
  Input,
  Skeleton,
  PageHeader,
  Select,
  type SelectOption,
  Stat,
  Table,
  type TableColumn,
  Tooltip,
  useLayoutSize
} from '../../ui';

/** One end of a rule: a device's name over its address, or the range in words or numbers. */
function EndCell({ cidr, nodes }: { cidr: string; nodes: readonly MeshNode[] }) {
  const { t } = useTranslation('acl');
  const device = deviceAt(cidr, nodes);
  if (device) {
    return (
      <span className="block">
        <span className="block text-body font-medium text-ink">{deviceName(device)}</span>
        <CodeText>{device.overlay_ipv4 ?? ''}</CodeText>
      </span>
    );
  }
  const words = endWords(t, cidr, nodes);
  if (words === cidr) return <CodeText>{cidr}</CodeText>;
  return (
    <Tooltip content={<CodeText>{cidr}</CodeText>}>
      <span className="text-body underline decoration-dotted underline-offset-2">{words}</span>
    </Tooltip>
  );
}

/** A rule in words, for its row on a phone, its buttons and its deletion. */
function wordsOf(t: TFunction, rule: Partial<AclRule>, nodes: readonly MeshNode[]) {
  return {
    from: endWords(t, sourceOf(rule), nodes),
    to: endWords(t, destinationOf(rule), nodes),
    what: trafficWords(t, trafficOf(rule))
  };
}

/** Whether two rules decide the same traffic the same way. */
function sameMeaning(a: Partial<AclRule>, b: Partial<AclRule>) {
  const meaning = (r: Partial<AclRule>) =>
    JSON.stringify([sourceOf(r), destinationOf(r), trafficOf(r), String(r.action).toUpperCase()]);
  return meaning(a) === meaning(b);
}

function nameOf(t: TFunction, rule: AclRule, nodes: readonly MeshNode[]): string {
  const { from, to } = wordsOf(t, rule, nodes);
  return rule.description || `${from} → ${to}`;
}

export default function AclsRoute() {
  const { t } = useTranslation(['acl', 'ui']);
  // The roles the server lets write ACLs (routes/acl.js requireAclAdmin reads org_role || role).
  // network_admin and owner can read the rules, but the server refuses their writes.
  const auth = useContext(AuthContext);
  const size = useLayoutSize();
  const writerRole = effectiveRole(auth?.user ?? null);
  const canManageAcls = writerRole === 'super-admin' || writerRole === 'admin';

  // Failures are shown where the person acted: the card, the preview, or above the table.
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [simError, setSimError] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteFailures, setDeleteFailures] = useState<AclPolicyTestFailure[] | null>(null);

  // Queries
  const { data: aclData, isLoading, error, refetch } = useAclRules();
  const { data: defaultPolicyData } = useAclDefaultPolicy();
  const { data: nodes = [] } = useNodes();

  // Mutations
  const createRule = useCreateAclRule();
  const updateRule = useUpdateAclRule();
  const deleteRule = useDeleteAclRule();
  const updateDefaultPolicy = useUpdateAclDefaultPolicy();
  const simulateAcl = useSimulateAcl();
  const createPolicyTest = useCreatePolicyTest();

  // Filters & Search
  const [searchTerm, setSearchTerm] = useState('');
  const [actionFilter, setActionFilter] = useState<'ALL' | 'ACCEPT' | 'DROP'>('ALL');
  const [protoFilter, setProtoFilter] = useState<string>('ALL');

  // Modals state
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [formData, setFormData] = useState<RuleDraft>(() => newRule(100));
  const [formError, setFormError] = useState<string | null>(null);
  // A save refused by the policy guard (ADR 0028): the assertions it would break.
  const [policyFailures, setPolicyFailures] = useState<AclPolicyTestFailure[] | null>(null);

  const [protectOpen, setProtectOpen] = useState(false);

  // Delete modal
  const [deleteTarget, setDeleteTarget] = useState<AclRule | null>(null);

  // Policy toggle confirm modal
  const [policyConfirmOpen, setPolicyConfirmOpen] = useState(false);

  // Preview & Simulator modal
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewTab, setPreviewTab] = useState<'compiled' | 'simulator'>('compiled');
  const [selectedNodeId, setSelectedNodeId] = useState<string>(nodes[0]?.id || '');
  const { data: compiledPolicy, isLoading: isCompiledLoading } = useCompiledPolicy(selectedNodeId || null);

  // Simulator form state
  const [simSource, setSimSource] = useState('');
  const [simDest, setSimDest] = useState('');
  const [simProto, setSimProto] = useState('TCP');
  const [simPort, setSimPort] = useState(443);
  const [simResult, setSimResult] = useState<AclSimulationResult | null>(null);
  // Starts from two devices that exist, until the person picks others.
  const simDevices = pickableDevices(nodes);
  const simFrom = simSource || simDevices[0]?.overlay_ipv4 || '';
  const simTo = simDest || simDevices[1]?.overlay_ipv4 || '';

  // Rules list
  const rules = useMemo(() => aclData?.rules ?? [], [aclData]);
  const epoch = aclData?.epoch ?? 1;
  // A platform administrator's list holds other organisations' rules, which decide nothing here.
  const organizationId = auth?.user?.organization_id as string | undefined;
  const ownRules = useMemo(() => rulesOf(organizationId, rules), [organizationId, rules]);
  const activeRules = ownRules.filter((r) => r.enabled !== false);
  const defaultPolicy = defaultPolicyData?.default_policy || 'deny';
  // As the server decides it: a rule that blocks leaves an open network open, one that allows closes it.
  const hasAllowRule = activeRules.some((r) => String(r.action).toUpperCase() === 'ACCEPT');
  const policyIsOpen = defaultPolicy === 'open' && !hasAllowRule;

  // What the open form, deletion or switch would change. Asked only while it is on screen.
  const formProblem = problemOf(formData);
  const formChange = useMemo(() => {
    if (!ruleModalOpen || !canManageAcls || formProblem) return null;
    return editingRuleId ? { update: { id: editingRuleId, ...formData } } : { create: [formData] };
  }, [ruleModalOpen, canManageAcls, formProblem, editingRuleId, formData]);
  const formImpact = useImpact(formChange);
  const formLosing = lostCount(formImpact) ?? 0;
  const closesNetwork =
    !editingRuleId && policyIsOpen && formData.enabled && formData.action === 'ACCEPT' && formLosing > 0;
  const deleteImpact = useImpact(useMemo(() => (deleteTarget ? { remove: deleteTarget.id } : null), [deleteTarget]));
  const nextPolicy = defaultPolicy === 'deny' ? 'open' : 'deny';
  const policyImpact = useImpact(
    useMemo(() => (policyConfirmOpen ? { default_policy: nextPolicy } : null), [policyConfirmOpen, nextPolicy])
  );

  // Filtered rows
  const filteredRules = useMemo(() => {
    return rules.filter((r) => {
      const src = r.source_cidr || r.src_cidr || '';
      const dst = r.destination_cidr || r.dst_cidr || '';
      const desc = r.description || '';
      const prio = String(r.priority || '');
      const action = (r.action || '').toUpperCase();
      const proto = (r.protocol || r.proto || 'ALL').toUpperCase();

      if (actionFilter !== 'ALL' && action !== actionFilter) return false;
      if (protoFilter !== 'ALL' && proto !== protoFilter) return false;

      if (searchTerm.trim()) {
        const names = [src, dst].map((cidr) => endWords(t, cidr, nodes)).join(' ');
        const q = searchTerm.toLowerCase();
        return (
          names.toLowerCase().includes(q) ||
          src.toLowerCase().includes(q) ||
          dst.toLowerCase().includes(q) ||
          desc.toLowerCase().includes(q) ||
          prio.includes(q)
        );
      }
      return true;
    });
  }, [rules, searchTerm, actionFilter, protoFilter, nodes, t]);

  // Form Handlers
  const handleOpenCreate = () => {
    setEditingRuleId(null);
    // After every rule written by hand, and before the one that keeps the rest open.
    const used = ownRules.map((r) => r.priority || 100).filter((p) => p < KEEP_OPEN_PRIORITY - 10);
    setFormData(newRule(used.length > 0 ? Math.max(...used) + 10 : 1000));
    setFormError(null);
    setPolicyFailures(null);
    setRuleModalOpen(true);
  };

  const handleOpenEdit = (rule: AclRule) => {
    setEditingRuleId(rule.id);
    setFormData(draftOf(rule));
    setFormError(null);
    setPolicyFailures(null);
    setRuleModalOpen(true);
  };

  const handleSubmitRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setPolicyFailures(null);

    if (formImpact.checking) return;
    if (formProblem) {
      setFormError(t(`errors.${formProblem}`));
      return;
    }
    const { from, to, what } = wordsOf(t, formData, nodes);
    // The words written for the rule as it was do not describe what it has become.
    const old = rules.find((r) => r.id === editingRuleId);
    const stale = old !== undefined && formData.description === (old.description || '') && !sameMeaning(old, formData);
    const draft = {
      ...formData,
      source_cidr: formData.source_cidr.trim(),
      destination_cidr: formData.destination_cidr.trim(),
      description:
        (stale ? '' : formData.description.trim()) ||
        t(formData.action === 'ACCEPT' ? 'form.autoAllow' : 'form.autoBlock', { from, to, what })
    };

    try {
      if (editingRuleId) await updateRule.mutateAsync({ id: editingRuleId, updates: draft });
      else await createRule.mutateAsync(draft);
      setRuleModalOpen(false);
    } catch (err: any) {
      const failures = policyTestFailuresOf(err);
      if (failures) setPolicyFailures(failures);
      else setFormError(t('errors.saveRule'));
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    setDeleteFailures(null);
    try {
      await deleteRule.mutateAsync(deleteTarget.id);
      setRuleModalOpen(false);
    } catch (err) {
      const failures = policyTestFailuresOf(err);
      if (failures) setDeleteFailures(failures);
      else setDeleteError(t('errors.deleteRule'));
    }
    setDeleteTarget(null);
  };

  const handleToggleDefaultPolicy = async () => {
    setPolicyError(null);
    try {
      await updateDefaultPolicy.mutateAsync(nextPolicy);
      setPolicyConfirmOpen(false);
    } catch {
      setPolicyConfirmOpen(false);
      setPolicyError(t('errors.policyChange'));
    }
  };

  const handleRunSimulation = async () => {
    setSimError(null);
    try {
      const res = await simulateAcl.mutateAsync({
        source_ip: simFrom.trim(),
        destination_ip: simTo.trim(),
        protocol: simProto,
        port: Number(simPort)
      });
      setSimResult(res);
    } catch {
      setSimError(t('errors.simulation'));
    }
  };

  // The packet just simulated becomes an assertion expecting the verdict seen.
  const handleSaveSimulationAsTest = async () => {
    if (!simResult) return;
    setTestError(null);
    try {
      await createPolicyTest.mutateAsync({
        source_ip: simResult.packet.source_ip,
        destination_ip: simResult.packet.destination_ip,
        protocol: simResult.packet.protocol as 'TCP' | 'UDP' | 'ICMP' | 'ALL',
        port: simResult.packet.port,
        expect: simResult.verdict
      });
    } catch {
      setTestError(t('errors.saveTest'));
    }
  };

  // Table Columns
  const columns: Array<TableColumn<AclRule>> = useMemo(() => {
    const all: Array<TableColumn<AclRule>> = [
      {
        id: 'priority',
        header: t('columns.priority'),
        cell: (r) => <span className="font-mono font-bold text-accent">#{r.priority ?? 100}</span>,
        width: '80px'
      },
      {
        id: 'source',
        header: t('columns.sourceCidr'),
        cell: (r) => <EndCell cidr={sourceOf(r)} nodes={nodes} />
      },
      {
        id: 'destination',
        header: t('columns.destCidr'),
        cell: (r) => <EndCell cidr={destinationOf(r)} nodes={nodes} />
      },
      {
        id: 'protocol_ports',
        header: t('columns.protoPorts'),
        cell: (r) => <span className="text-body">{trafficWords(t, trafficOf(r))}</span>
      },
      {
        id: 'action',
        header: t('columns.action'),
        cell: (r) => {
          const isAccept = (r.action || 'ACCEPT').toUpperCase() === 'ACCEPT';
          return (
            <Badge tone={isAccept ? 'success' : 'danger'}>
              {isAccept ? t('form.actionAccept') : t('form.actionDrop')}
            </Badge>
          );
        },
        width: '130px'
      },
      {
        id: 'status',
        header: t('columns.status'),
        cell: (r) => (
          <Badge tone={r.enabled !== false ? 'neutral' : 'warning'}>
            {r.enabled !== false ? t('active') : t('off')}
          </Badge>
        ),
        width: '90px'
      },
      {
        id: 'description',
        header: t('columns.description'),
        cell: (r) => (
          <span className="text-muted text-xs line-clamp-2">
            {r.organization_id && r.organization_id !== organizationId && (
              <Badge tone="neutral">{t('otherOrganization')}</Badge>
            )}{' '}
            {r.description || '—'}
          </span>
        )
      },
      {
        id: 'actions',
        header: t('columns.actions'),
        cell: (r) => (
          <div className="flex items-center space-x-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => handleOpenEdit(r)}
              aria-label={t('rowEdit', { name: nameOf(t, r, nodes) })}
            >
              <Edit2 className="w-3.5 h-3.5" />
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => setDeleteTarget(r)}
              aria-label={t('rowDelete', { name: nameOf(t, r, nodes) })}
            >
              <Trash2 className="w-3.5 h-3.5" />
            </Button>
          </div>
        ),
        numeric: true,
        width: '110px'
      }
    ];
    return all.filter((c) => canManageAcls || c.id !== 'actions');
  }, [t, canManageAcls, nodes, organizationId]);

  if (isLoading && !aclData) {
    return <Skeleton className="h-[400px] w-full rounded-plate" />;
  }

  if (error && !aclData) {
    return <ErrorState detail={error.message} onRetry={() => refetch()} />;
  }

  const actionOptions: SelectOption[] = [
    { value: 'ALL', label: t('filterActionAll') },
    { value: 'ACCEPT', label: t('filterActionAccept') },
    { value: 'DROP', label: t('filterActionDrop') }
  ];

  const protoOptions: SelectOption[] = [
    { value: 'ALL', label: t('filterProtoAll') },
    { value: 'TCP', label: 'TCP' },
    { value: 'UDP', label: 'UDP' },
    { value: 'ICMP', label: 'ICMP' }
  ];

  // The plan depends on whether the network is open, so it waits until that is known.
  const canProtect = canManageAcls && defaultPolicyData !== undefined && simDevices.length > 1;
  const switchedOff = rules.length - activeRules.length;

  const lead = (
    <>
      {/* Page Header */}
      <PageHeader
        title={t('title')}
        description={t('description')}
        meta={
          <GlossaryHint
            text={t('glossary:terms.acl.body')}
            label={t('glossary:ariaLabel', { term: t('glossary:terms.acl.term') })}
          />
        }
        actions={
          <>
            {canProtect && (
              <Button variant="secondary" onClick={() => setProtectOpen(true)} data-testid="protect-device-button">
                <ShieldCheck className="w-4 h-4 mr-2" />
                <span>{t('protect.open')}</span>
              </Button>
            )}
            <Button variant="secondary" onClick={() => setPreviewOpen(true)} data-testid="preview-simulator-button">
              <Play className="w-4 h-4 mr-2" />
              <span>{t('previewSimulate')}</span>
            </Button>
          </>
        }
        primaryAction={
          canManageAcls ? (
            <Button variant="primary" onClick={handleOpenCreate} data-testid="add-rule-button">
              <Plus className="w-4 h-4 mr-2" />
              <span>{t('addRule')}</span>
            </Button>
          ) : undefined
        }
      />

      {/* Stats Overview */}
      <div className="grid grid-cols-2 gap-3 md:gap-4 lg:grid-cols-4">
        <Stat
          label={t('stats.activeRules')}
          value={activeRules.length}
          hint={
            switchedOff > 0
              ? t('stats.switchedOff', { count: switchedOff })
              : activeRules.length === 0
                ? t('stats.hintPermissive')
                : t('stats.hintZeroTrust')
          }
        />
        <Stat
          label={t('stats.defaultPolicy')}
          value={policyIsOpen ? t('stats.valueOpen') : t('stats.valueDeny')}
          hint={
            defaultPolicy === 'deny'
              ? t('stats.hintStrict')
              : policyIsOpen
                ? t('stats.hintPermissiveAllow')
                : t('stats.hintAllowList')
          }
        />
        <Stat label={t('stats.policyEpoch')} value={`#${epoch}`} hint={t('stats.epochHint')} />
        <Stat label={t('stats.enforcingNodes')} value={nodes.length} hint={t('stats.hintEnforcing')} />
      </div>

      {/* Mesh Policy Open vs Zero-Trust Status Banner */}
      {policyIsOpen ? (
        <div className="rounded-plate border border-warning/40 bg-warning/10 p-4 space-y-1">
          <div className="flex items-center space-x-2 text-warning font-bold text-sm">
            <ShieldAlert className="w-5 h-5 flex-shrink-0" />
            <span>{t('statusBanner.openTitle')}</span>
          </div>
          <p className="text-xs text-muted leading-relaxed pl-7">{t('statusBanner.openDesc')}</p>
        </div>
      ) : (
        <div className="rounded-plate border border-success/40 bg-success/10 p-4 space-y-1">
          <div className="flex items-center space-x-2 text-success font-bold text-sm">
            <ShieldCheck className="w-5 h-5 flex-shrink-0" />
            <span>{t('statusBanner.enforcedTitle')}</span>
          </div>
          <p className="text-xs text-muted leading-relaxed pl-7">{t('statusBanner.enforcedDesc')}</p>
        </div>
      )}

      {/* Organization Default Policy Card */}
      <Card>
        <CardHeader as="h2" title={t('defaultPolicyCard.title')} description={t('defaultPolicyCard.description')} />
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-2">
          <div className="space-y-1">
            <div className="flex items-center space-x-2">
              <Badge tone={defaultPolicy === 'deny' ? 'success' : 'warning'}>
                {defaultPolicy === 'deny' ? t('defaultPolicyCard.denyLabel') : t('defaultPolicyCard.openLabel')}
              </Badge>
              <span className="text-xs text-muted">
                {defaultPolicy === 'deny'
                  ? t('defaultPolicyCard.denyExpl')
                  : hasAllowRule
                    ? t('defaultPolicyCard.noEffect')
                    : t('defaultPolicyCard.openExpl')}
              </span>
            </div>
          </div>
          {canManageAcls && (
            <Button
              variant={defaultPolicy === 'deny' ? 'secondary' : 'primary'}
              onClick={() => setPolicyConfirmOpen(true)}
              loading={updateDefaultPolicy.isPending}
              data-testid="toggle-default-policy-button"
            >
              <Sliders className="w-4 h-4 mr-2" />
              <span>
                {defaultPolicy === 'deny' ? t('defaultPolicyCard.toggleToOpen') : t('defaultPolicyCard.toggleToDeny')}
              </span>
            </Button>
          )}
        </div>
        {policyError && (
          <p role="alert" className="pt-3 text-xs text-danger">
            {policyError}
          </p>
        )}
      </Card>

      {/* Rules Table Filters & Search */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex-1 max-w-md relative">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted pointer-events-none" />
          <Input
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder={t('searchPlaceholder')}
            className="pl-9"
            aria-label={t('ariaSearch')}
          />
        </div>
        <div className="flex items-center space-x-3">
          <div className="w-52 max-md:w-auto max-md:flex-1">
            <Select
              value={actionFilter}
              onValueChange={(val) => setActionFilter(val as any)}
              options={actionOptions}
              label={t('ariaFilterAction')}
              aria-label={t('ariaFilterAction')}
            />
          </div>
          <div className="w-52 max-md:w-auto max-md:flex-1">
            <Select
              value={protoFilter}
              onValueChange={setProtoFilter}
              options={protoOptions}
              label={t('ariaFilterProto')}
              aria-label={t('ariaFilterProto')}
            />
          </div>
        </div>
      </div>

      {deleteError && (
        <p role="alert" className="text-xs text-danger">
          {deleteError}
        </p>
      )}
      {deleteFailures && <PolicyTestFailures failures={deleteFailures} title={t('policyTests.refusedTitle')} />}
    </>
  );

  const list = (
    <>
      {size === 'desktop' ? (
        <Table<AclRule>
          caption={t('caption')}
          columns={columns}
          rows={filteredRules}
          rowKey={(r) => r.id}
          empty={
            <EmptyState
              title={rules.length === 0 ? t('empty.title') : t('empty.noMatches')}
              body={rules.length === 0 ? t('empty.desc') : undefined}
              action={
                rules.length === 0 ? (
                  canManageAcls ? (
                    <Button variant="primary" onClick={handleOpenCreate}>
                      <Plus className="w-4 h-4 mr-2" />
                      <span>{t('addRule')}</span>
                    </Button>
                  ) : undefined
                ) : (
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setSearchTerm('');
                      setActionFilter('ALL');
                      setProtoFilter('ALL');
                    }}
                  >
                    {t('empty.clearFilters')}
                  </Button>
                )
              }
            />
          }
        />
      ) : filteredRules.length === 0 ? (
        <Card className="p-6">
          <EmptyState
            title={rules.length === 0 ? t('empty.title') : t('empty.noMatches')}
            body={rules.length === 0 ? t('empty.desc') : undefined}
            action={
              rules.length === 0 ? (
                canManageAcls ? (
                  <Button variant="primary" onClick={handleOpenCreate}>
                    <Plus className="w-4 h-4 mr-2" />
                    <span>{t('addRule')}</span>
                  </Button>
                ) : undefined
              ) : (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setSearchTerm('');
                    setActionFilter('ALL');
                    setProtoFilter('ALL');
                  }}
                >
                  {t('empty.clearFilters')}
                </Button>
              )
            }
          />
        </Card>
      ) : (
        // Tablet and phone: a station row per rule, the whole row opens it.
        <StationRowList label={t('ruleList')}>
          {filteredRules.map((r) => {
            const accept = (r.action || 'ACCEPT').toUpperCase() === 'ACCEPT';
            const off = r.enabled === false;
            const { from, to, what } = wordsOf(t, r, nodes);
            return (
              <StationRow
                key={r.id}
                kind={off ? 'unmeasured' : accept ? 'service' : 'blocked'}
                title={`${from} → ${to}`}
                meta={[
                  accept ? t('form.actionAccept') : t('form.actionDrop'),
                  what,
                  `#${r.priority ?? 100}`,
                  ...(off ? [t('off')] : [])
                ].join(' · ')}
                selected={ruleModalOpen && editingRuleId === r.id}
                onSelect={() => handleOpenEdit(r)}
              />
            );
          })}
        </StationRowList>
      )}
    </>
  );

  return (
    <div className="space-y-6">
      <ResponsiveDetail
        open={ruleModalOpen}
        onClose={() => setRuleModalOpen(false)}
        title={editingRuleId ? t('form.editTitle') : t('form.createTitle')}
        description={t('form.subtitle')}
        lead={lead}
        list={list}
        placeholder={t('pickRule')}
        footer={
          <div className="flex items-center justify-end space-x-3">
            {/* A row on a phone or a tablet has no buttons of its own: the open rule carries them. */}
            {editingRuleId && canManageAcls && size !== 'desktop' && (
              <Button
                variant="danger"
                className="mr-auto"
                onClick={() => setDeleteTarget(rules.find((r) => r.id === editingRuleId) ?? null)}
              >
                {t('form.deleteAction')}
              </Button>
            )}
            <Button variant="secondary" onClick={() => setRuleModalOpen(false)}>
              {canManageAcls ? t('form.cancelAction') : t('preview.close')}
            </Button>
            {canManageAcls && (
              <Button
                variant={formLosing > 0 ? 'danger' : 'primary'}
                onClick={handleSubmitRule}
                loading={createRule.isPending || updateRule.isPending}
                disabled={formImpact.checking}
                data-testid="save-rule-button"
              >
                {formLosing > 0
                  ? t('form.cutAction', { count: formLosing })
                  : editingRuleId
                    ? t('form.saveAction')
                    : t('form.createAction')}
              </Button>
            )}
          </div>
        }
      >
        <RuleForm
          key={editingRuleId ?? 'new'}
          draft={formData}
          onChange={(draft) => {
            setFormData(draft);
            setFormError(null);
          }}
          onSubmit={handleSubmitRule}
          nodes={nodes}
          readOnly={!canManageAcls}
        >
          {canManageAcls && <ImpactPanel state={formImpact} internet={leavesTheMesh(formData.destination_cidr)} />}
          {closesNetwork && canProtect && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-caption text-ink-muted">{t('impact.useProtectWhy')}</p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setRuleModalOpen(false);
                  setProtectOpen(true);
                }}
              >
                {t('impact.useProtect')}
              </Button>
            </div>
          )}
          {formError && (
            <div role="alert" className="p-3 rounded-plate bg-danger/10 border border-danger/30 text-xs text-danger">
              {formError}
            </div>
          )}
          {policyFailures && <PolicyTestFailures failures={policyFailures} title={t('policyTests.refusedTitle')} />}
        </RuleForm>
      </ResponsiveDetail>

      {/* Policy tests (ADR 0028): the promises every rule save above must keep. Out of the way while a rule is open on a phone. */}
      {!(size === 'phone' && ruleModalOpen) && <PolicyTestsCard canManage={canManageAcls} />}

      {protectOpen && (
        <ProtectDialog
          onClose={() => setProtectOpen(false)}
          nodes={nodes}
          rules={ownRules}
          defaultPolicy={defaultPolicy}
        />
      )}

      {/* Delete Rule Confirmation Dialog */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={t('delete.title')}
        description={
          deleteTarget
            ? t('delete.description', {
                action: t(
                  String(deleteTarget.action).toUpperCase() === 'DROP' ? 'form.actionDrop' : 'form.actionAccept'
                ),
                source: wordsOf(t, deleteTarget, nodes).from,
                destination: wordsOf(t, deleteTarget, nodes).to,
                what: wordsOf(t, deleteTarget, nodes).what
              })
            : ''
        }
        confirmLabel={t('delete.confirmAction')}
        tone="danger"
        busy={deleteRule.isPending}
        disabled={deleteImpact.checking}
        onConfirm={handleConfirmDelete}
      >
        <ImpactPanel
          state={deleteImpact}
          internet={deleteTarget !== null && leavesTheMesh(destinationOf(deleteTarget))}
        />
      </ConfirmDialog>

      {/* Default Policy Toggle Confirmation Dialog */}
      <ConfirmDialog
        open={policyConfirmOpen}
        onOpenChange={setPolicyConfirmOpen}
        title={t('defaultPolicyCard.confirmTitle')}
        description={t(
          defaultPolicy === 'deny' ? 'defaultPolicyCard.confirmDescAllow' : 'defaultPolicyCard.confirmDescDeny'
        )}
        confirmLabel={t(defaultPolicy === 'deny' ? 'defaultPolicyCard.confirmAllow' : 'defaultPolicyCard.confirmDeny')}
        tone={defaultPolicy === 'deny' ? 'primary' : 'danger'}
        busy={updateDefaultPolicy.isPending}
        disabled={policyImpact.checking}
        onConfirm={handleToggleDefaultPolicy}
      >
        <ImpactPanel state={policyImpact} />
      </ConfirmDialog>

      {/* Preview & Simulator Modal */}
      <Dialog
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        title={t('preview.title')}
        description={t('preview.subtitle')}
        size="lg"
        footer={
          <Button variant="secondary" onClick={() => setPreviewOpen(false)}>
            {t('preview.close')}
          </Button>
        }
      >
        <div className="space-y-4 py-2">
          {/* Tabs header */}
          <div className="flex border-b border-border">
            <button
              onClick={() => setPreviewTab('compiled')}
              className={`px-4 py-2 text-xs font-bold font-mono transition-colors border-b-2 ${
                previewTab === 'compiled'
                  ? 'border-accent text-accent'
                  : 'border-transparent text-muted hover:text-content'
              }`}
            >
              {t('preview.tabCompiled')}
            </button>
            <button
              onClick={() => setPreviewTab('simulator')}
              className={`px-4 py-2 text-xs font-bold font-mono transition-colors border-b-2 ${
                previewTab === 'simulator'
                  ? 'border-accent text-accent'
                  : 'border-transparent text-muted hover:text-content'
              }`}
            >
              {t('preview.tabSimulator')}
            </button>
          </div>

          {previewTab === 'compiled' ? (
            <div className="space-y-4">
              <FormField label={t('preview.selectNode')}>
                <Select
                  value={selectedNodeId}
                  onValueChange={setSelectedNodeId}
                  options={
                    nodes.map((n) => ({
                      value: n.id,
                      label: `${n.name || n.id} (${n.overlay_ipv4 || t('noAddress')})`
                    })) || []
                  }
                  placeholder={nodes.length === 0 ? t('preview.noNodes') : undefined}
                />
              </FormField>

              {isCompiledLoading ? (
                <Skeleton className="h-40 w-full rounded-plate" />
              ) : compiledPolicy ? (
                <div className="space-y-4">
                  <div className="flex items-center justify-between text-xs font-mono p-2 rounded-control bg-surface border border-border">
                    <span className="text-muted">
                      {t('preview.nodeVip', {
                        ip: compiledPolicy.overlay_ipv4
                      })}
                    </span>
                    <Badge tone="neutral">{t('preview.version', { epoch: compiledPolicy.epoch })}</Badge>
                  </div>

                  {/* Inbound Rules */}
                  <div className="space-y-2">
                    <h4 className="text-xs font-bold font-mono text-muted">{t('preview.inboundTitle')}</h4>
                    {compiledPolicy.inbound_rules.length === 0 ? (
                      <p className="text-xs text-muted font-mono">{t('preview.noRulesCompiled')}</p>
                    ) : (
                      <div className="max-h-40 overflow-y-auto space-y-1">
                        {compiledPolicy.inbound_rules.map((ir, i) => (
                          <div
                            key={i}
                            className="p-2 rounded-control bg-surface text-xs font-mono flex items-center justify-between border border-border/50"
                          >
                            <span>
                              {t('preview.peerVip')}: <CodeText>{ir.allowed_peer_vip}</CodeText> • {ir.protocol}
                            </span>
                            <Badge tone={ir.action === 'ACCEPT' ? 'success' : 'danger'}>{ir.action}</Badge>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Outbound Rules */}
                  <div className="space-y-2">
                    <h4 className="text-xs font-bold font-mono text-muted">{t('preview.outboundTitle')}</h4>
                    {compiledPolicy.outbound_rules.length === 0 ? (
                      <p className="text-xs text-muted font-mono">{t('preview.noRulesCompiled')}</p>
                    ) : (
                      <div className="max-h-40 overflow-y-auto space-y-1">
                        {compiledPolicy.outbound_rules.map((orRule, i) => (
                          <div
                            key={i}
                            className="p-2 rounded-control bg-surface text-xs font-mono flex items-center justify-between border border-border/50"
                          >
                            <span>
                              {t('preview.peerVip')}: <CodeText>{orRule.allowed_peer_vip}</CodeText> • {orRule.protocol}
                            </span>
                            <Badge tone={orRule.action === 'ACCEPT' ? 'success' : 'danger'}>{orRule.action}</Badge>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <EmptyState title={t('preview.emptyTitle')} body={t('preview.emptyBody')} />
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <EndField
                  label={t('preview.simSourceIp')}
                  value={simFrom}
                  onChange={setSimSource}
                  nodes={nodes}
                  single
                />
                <EndField label={t('preview.simDestIp')} value={simTo} onChange={setSimDest} nodes={nodes} single />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <FormField label={t('preview.simProto')} required>
                  <Select
                    value={simProto}
                    onValueChange={setSimProto}
                    options={[
                      { value: 'TCP', label: 'TCP' },
                      { value: 'UDP', label: 'UDP' },
                      { value: 'ICMP', label: 'ICMP' }
                    ]}
                  />
                </FormField>
                <FormField label={t('preview.simPort')} required>
                  <Input
                    type="number"
                    min={0}
                    max={65535}
                    value={simPort}
                    onChange={(e) => setSimPort(Number(e.target.value))}
                  />
                </FormField>
              </div>

              <Button
                variant="primary"
                onClick={handleRunSimulation}
                loading={simulateAcl.isPending}
                className="w-full"
                data-testid="simulate-packet-submit"
              >
                <Play className="w-4 h-4 mr-2" />
                <span>{t('preview.simButton')}</span>
              </Button>
              {simError && (
                <p role="alert" className="text-xs text-danger">
                  {simError}
                </p>
              )}

              {simResult && (
                <div
                  className={`p-4 rounded-plate border text-xs font-mono space-y-2 ${
                    simResult.verdict === 'ACCEPT' ? 'border-success/40 bg-success/10' : 'border-danger/40 bg-danger/10'
                  }`}
                  data-testid="simulation-result-card"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-sm">
                      {simResult.verdict === 'ACCEPT' ? t('preview.verdictAccept') : t('preview.verdictDrop')}
                    </span>
                    <Badge tone={simResult.verdict === 'ACCEPT' ? 'success' : 'danger'}>{simResult.verdict}</Badge>
                  </div>
                  <p className="text-muted leading-relaxed">{simResult.reason}</p>
                  {simResult.matched_rule && (
                    <div className="pt-2 border-t border-border/50 text-caption text-muted">
                      {t('preview.matchedRule', {
                        priority: simResult.matched_rule.priority,
                        id: simResult.matched_rule.id
                      })}
                    </div>
                  )}
                  {createPolicyTest.isSuccess ? (
                    <p className="font-sans text-success" role="status">
                      {t('policyTests.savedFromSimulator')}
                    </p>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={createPolicyTest.isPending}
                      onClick={handleSaveSimulationAsTest}
                      data-testid="save-as-policy-test"
                    >
                      {t('policyTests.saveFromSimulator')}
                    </Button>
                  )}
                  {testError && (
                    <p role="alert" className="font-sans text-danger">
                      {testError}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </Dialog>
    </div>
  );
}
