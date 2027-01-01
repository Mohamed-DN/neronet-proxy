import { useCallback, useContext, useMemo, useState } from 'react';
import { Check, Copy, Download, Lock, Plus, Search, Share2, ShieldAlert, ShieldCheck, Trash2 } from '../../ui/icons';
import { useTranslation } from 'react-i18next';

import { ApiError } from '../../services/apiClient';
import { because, changeFailed } from '../../services/because';
import { formatDateTime } from '../../i18n/format';
import {
  useAuditCheckpoints,
  useAuditEvents,
  useCreateAuditCheckpoint,
  useCreateSiemDestination,
  useDeleteSiemDestination,
  useSiemDestinations,
  useVerifyAuditChain
} from '../../services/queries';
import type { AuditEvent } from '../../services/types';
import AuthContext from '../../context/AuthContext';
import {
  Badge,
  Button,
  CodeText,
  ConfirmDialog,
  Dialog,
  EmptyState,
  ErrorState,
  FilteredEmptyState,
  FormField,
  Input,
  PageHeader,
  Select,
  type SelectOption,
  Skeleton,
  Stat,
  Switch,
  Table,
  type TableColumn
} from '../../ui';
import { isAboutPassword, OwnPasswordField } from '../../ui/OwnPasswordField';

// The page's own buttons have long names in Italian: on a narrow phone they take two lines instead of being cut.
const WRAPPING = 'h-auto min-h-10 max-w-full py-2 max-xl:h-auto max-xl:min-h-11';

/** How many entries the page shows at first and adds each time, and how many it looks through for a search. */
const PAGE = 50;
const SEARCHED = 250;
/** The server sends no more. */
const MOST = 1000;

export default function AuditRoute() {
  const { t, i18n } = useTranslation(['audit', 'ui']);

  // Verification, checkpoints, SIEM sinks and global export remain platform-only.
  // The server filters event listings by signed organization and admitted role.
  const auth = useContext(AuthContext);
  const isPlatformAdmin = auth?.user?.role === 'super-admin';

  // Filters
  const [searchTerm, setSearchTerm] = useState('');
  const [severityFilter, setSeverityFilter] = useState('ALL');
  const [signIns, setSignIns] = useState(true);
  const [shown, setShown] = useState(PAGE);
  const filtering = searchTerm.trim() !== '' || severityFilter !== 'ALL';
  const wanted = filtering ? Math.max(shown, SEARCHED) : shown;

  // Queries
  const {
    data: events = [],
    isLoading,
    isFetching,
    isPlaceholderData,
    error,
    refetch
  } = useAuditEvents(wanted, signIns);
  const mayHaveOlder = events.length >= wanted && wanted < MOST;
  const { data: verifyResult, isLoading: isVerifying, refetch: refetchVerify } = useVerifyAuditChain(isPlatformAdmin);
  const { data: checkpointData } = useAuditCheckpoints(isPlatformAdmin);
  const { data: siemDestinations = [] } = useSiemDestinations(isPlatformAdmin);

  // Mutations
  const createCheckpoint = useCreateAuditCheckpoint();
  const createSiem = useCreateSiemDestination();
  const deleteSiem = useDeleteSiemDestination();

  // Modals
  const [verifyModalOpen, setVerifyModalOpen] = useState(false);
  const [checkpointModalOpen, setCheckpointModalOpen] = useState(false);
  const [siemModalOpen, setSiemModalOpen] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [detailEvent, setDetailEvent] = useState<AuditEvent | null>(null);

  // SIEM Form State
  const [siemName, setSiemName] = useState('');
  const [siemProto, setSiemProto] = useState('udp');
  const [siemEndpoint, setSiemEndpoint] = useState('');
  const [siemFormat, setSiemFormat] = useState('rfc5424');
  const [siemPassword, setSiemPassword] = useState('');
  const [siemError, setSiemError] = useState<string | null>(null);
  const [checkpointError, setCheckpointError] = useState<string | null>(null);
  const [siemRemoveTarget, setSiemRemoveTarget] = useState<{ id: string; name: string } | null>(null);

  // Copy state
  const [copiedHash, setCopiedHash] = useState(false);

  // Checkpoints list
  const checkpoints = checkpointData?.checkpoints || [];

  const verificationCoverage =
    verifyResult?.integrity_profile === 'empty' || verifyResult?.events_count === 0
      ? 'empty'
      : verifyResult?.integrity_profile === 'canonical-v2' || verifyResult?.integrity_profile === 'canonical-v3'
        ? 'valid'
        : verifyResult?.integrity_profile === 'legacy-partial'
          ? 'partial'
          : 'unknown';

  // The event in words, or what kind of thing it is about; its code stays in the details and in the exports.
  const what = useCallback(
    (code: string) => t([`events.${code}`, `events.${code.split('_')[0]}_`, 'events.OTHER']),
    [t]
  );

  // Filtered events
  const filteredEvents = useMemo(() => {
    return events.filter((e) => {
      const severity = (e.severity || 'info').toUpperCase();
      if (severityFilter !== 'ALL' && severity !== severityFilter) return false;

      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase();
        const msg = (e.message || '').toLowerCase();
        const type = (e.event_type || '').toLowerCase();
        const actor = (e.actor_username || '').toLowerCase();
        const ip = (e.ip_address || '').toLowerCase();
        const target = `${e.target_name || ''} ${e.target_id || ''}`.toLowerCase();
        const seq = String(e.sequence_num ?? '');
        return (
          what(e.event_type).toLowerCase().includes(q) ||
          msg.includes(q) ||
          type.includes(q) ||
          actor.includes(q) ||
          ip.includes(q) ||
          target.includes(q) ||
          seq.includes(q)
        );
      }
      return true;
    });
  }, [events, searchTerm, severityFilter, what]);

  const numbered = events.some((e) => e.sequence_num != null);

  // Handle Export CSV
  const handleExportCsv = () => {
    // A spreadsheet takes a cell that begins like a formula for a formula.
    const text = (v?: string | null) => `"${(v || '').replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""')}"`;
    const cells: [string, (e: AuditEvent) => string | number][] = [
      ['created_at', (e) => text(e.created_at)],
      ['event_type', (e) => text(e.event_type)],
      ['severity', (e) => text(e.severity || 'info')],
      ['actor_username', (e) => text(e.actor_username)],
      ['target_id', (e) => text(e.target_id)],
      ['message', (e) => text(e.message)],
      ['ip_address', (e) => text(e.ip_address)]
    ];
    if (numbered) {
      cells.unshift(['sequence_num', (e) => e.sequence_num ?? '']);
      cells.splice(
        7,
        0,
        ['entry_hash', (e) => text(e.entry_hash || e.chain_hash)],
        ['prev_hash', (e) => text(e.prev_hash)]
      );
    }
    const headers = cells.map(([name]) => name);
    const rows = filteredEvents.map((e) => cells.map(([, cell]) => cell(e)));

    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `neronet_audit_compliance_${new Date().toISOString().split('T')[0]}.csv`;
    link.click();
    setExportModalOpen(false);
  };

  // Handle Export JSON Forensic Bundle
  const handleExportJson = () => {
    const bundle = {
      export_timestamp: new Date().toISOString(),
      // Only who has opened the hidden groups is told how many there are.
      complete: verifyResult?.events_count === filteredEvents.length,
      chain_verification: verifyResult,
      total_events: filteredEvents.length,
      events: filteredEvents
    };
    const jsonContent = JSON.stringify(bundle, null, 2);
    const blob = new Blob([jsonContent], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `neronet_audit_forensic_${new Date().toISOString().split('T')[0]}.json`;
    link.click();
    setExportModalOpen(false);
  };

  // Handle Copy Hash
  const handleCopy = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedHash(true);
    setTimeout(() => setCopiedHash(false), 2000);
  };

  // Handle Create Checkpoint
  const handleCreateCheckpoint = async () => {
    setCheckpointError(null);
    try {
      await createCheckpoint.mutateAsync();
      setCheckpointModalOpen(false);
    } catch (err) {
      setCheckpointError(changeFailed(t('errors.checkpoint'), err));
    }
  };

  // Handle Add SIEM Destination
  const handleAddSiem = async (e: React.FormEvent) => {
    e.preventDefault();
    setSiemError(null);
    if (!siemName || !siemEndpoint) {
      setSiemError(t('errors.siemRequired'));
      return;
    }
    try {
      await createSiem.mutateAsync({
        name: siemName.trim(),
        protocol: siemProto,
        endpoint: siemEndpoint.trim(),
        format: siemFormat,
        password: siemPassword
      });
      setSiemName('');
      setSiemEndpoint('');
      setSiemPassword('');
    } catch (err) {
      if (isAboutPassword(err)) return;
      const unreadable = err instanceof ApiError && err.code === 'unreadable_address';
      setSiemError(unreadable ? t('errors.siemAddress') : changeFailed(t('errors.siem'), err));
    }
  };

  // Only the platform administrator gets the number of an entry; for the others its type and time name it.
  const nameOf = useCallback(
    (key: 'aria.inspect' | 'detailModal.title', e: AuditEvent) =>
      e.sequence_num == null
        ? t(`${key}Unnumbered`, {
            type: what(e.event_type),
            time: formatDateTime(i18n.language, e.created_at, { seconds: true })
          })
        : t(key, { seq: e.sequence_num }),
    [t, what, i18n.language]
  );

  // Table Columns
  const columns = useMemo(() => {
    const severity = (e: AuditEvent) => {
      const sev = (e.severity || 'info').toLowerCase();
      const tone = sev === 'critical' || sev === 'error' ? 'danger' : sev === 'warn' ? 'warning' : 'info';
      return <Badge tone={tone}>{t(`filters.severity${sev.charAt(0).toUpperCase()}${sev.slice(1)}`)}</Badge>;
    };
    const all: Array<TableColumn<AuditEvent>> = [
      {
        id: 'sequence',
        header: t('columns.seq'),
        cell: (e) => (
          <span className="font-mono font-bold text-accent">{e.sequence_num == null ? '—' : `#${e.sequence_num}`}</span>
        ),
        wide: true,
        width: '80px'
      },
      {
        id: 'timestamp',
        header: t('columns.timestamp'),
        cell: (e) => (
          <span className="font-mono text-caption text-muted tabular-nums md:whitespace-nowrap">
            {formatDateTime(i18n.language, e.created_at, { seconds: true })}
          </span>
        ),
        width: '180px'
      },
      {
        id: 'event_type',
        header: t('columns.eventType'),
        // What happened, and to which device or person. The server's own sentence is English and stands in the details.
        cell: (e) => (
          <span className="flex flex-col">
            <span className="text-content">{what(e.event_type)}</span>
            {/* Somebody who signs in is in the column "Who" already. */}
            {e.target_name && e.target_name !== e.actor_username && (
              <span className="[overflow-wrap:anywhere] text-caption text-muted">{e.target_name}</span>
            )}
            {/* On a phone the columns of the person and of the severity are left out. */}
            <span className="mt-1 flex flex-wrap items-center gap-2 text-caption text-muted md:hidden">
              {e.actor_username || t('system')}
              {(e.severity || 'info').toLowerCase() !== 'info' && severity(e)}
            </span>
          </span>
        )
      },
      {
        id: 'severity',
        header: t('columns.severity'),
        cell: severity,
        wide: true,
        width: '100px'
      },
      {
        id: 'actor',
        header: t('columns.actor'),
        wide: true,
        cell: (e) => (
          <span className="font-mono text-caption font-semibold text-content">{e.actor_username || t('system')}</span>
        )
      },
      {
        id: 'chain_hash',
        header: t('columns.chainHash'),
        cell: (e) => {
          const hash = e.entry_hash || e.chain_hash || '';
          if (!hash) return <span className="text-muted text-caption">—</span>;
          return <CodeText>{`${hash.slice(0, 8)}...${hash.slice(-4)}`}</CodeText>;
        },
        wide: true,
        width: '140px'
      },
      {
        id: 'actions',
        header: t('columns.actions'),
        cell: (e) => (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setDetailEvent(e)}
            aria-label={nameOf('aria.inspect', e)}
            data-testid={`inspect-event-${e.sequence_num ?? e.id}`}
          >
            {t('actions.inspect')}
          </Button>
        ),
        numeric: true,
        width: '100px'
      }
    ];
    return numbered ? all : all.filter((column) => column.id !== 'sequence' && column.id !== 'chain_hash');
  }, [t, what, nameOf, numbered, i18n]);

  // Without the list the page still says which one it is, while it waits and when nothing came.
  if ((isLoading || error) && events.length === 0) {
    return (
      <div className="space-y-6">
        <PageHeader title={t('title')} hint={`${t('description')} ${t('hiddenKept')}`} />
        {error ? (
          <ErrorState error={error} onRetry={() => refetch()} />
        ) : (
          <Skeleton className="h-[400px] w-full rounded-plate" />
        )}
      </div>
    );
  }

  const severityOptions: SelectOption[] = [
    { value: 'ALL', label: t('filters.severityAll') },
    { value: 'INFO', label: t('filters.severityInfo') },
    { value: 'WARN', label: t('filters.severityWarn') },
    { value: 'CRITICAL', label: t('filters.severityCritical') },
    { value: 'ERROR', label: t('filters.severityError') }
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <PageHeader
        title={t('title')}
        hint={`${t('description')} ${t('hiddenKept')}`}
        actions={
          isPlatformAdmin ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                className={WRAPPING}
                variant="secondary"
                onClick={() => {
                  refetchVerify();
                  setVerifyModalOpen(true);
                }}
                data-testid="verify-chain-button"
              >
                <ShieldCheck className="w-4 h-4 mr-2 shrink-0 text-success" />
                <span className="whitespace-normal text-start">{t('actions.verifyChain')}</span>
              </Button>
              <Button
                className={WRAPPING}
                variant="secondary"
                onClick={() => setCheckpointModalOpen(true)}
                data-testid="checkpoints-button"
              >
                <Lock className="w-4 h-4 mr-2 shrink-0" />
                <span className="whitespace-normal text-start">{t('actions.createCheckpoint')}</span>
              </Button>
              <Button
                className={WRAPPING}
                variant="secondary"
                onClick={() => setSiemModalOpen(true)}
                data-testid="siem-button"
              >
                <Share2 className="w-4 h-4 mr-2 shrink-0" />
                <span className="whitespace-normal text-start">{t('actions.siemTargets')}</span>
              </Button>
              <Button
                className={WRAPPING}
                variant="primary"
                onClick={() => setExportModalOpen(true)}
                data-testid="export-audit-button"
              >
                <Download className="w-4 h-4 mr-2 shrink-0" />
                <span className="whitespace-normal text-start">{t('actions.exportLog')}</span>
              </Button>
            </div>
          ) : undefined
        }
      />

      {/* Stats Cards Grid */}
      <div className="grid grid-cols-2 gap-x-6 gap-y-5 lg:grid-cols-4">
        <Stat
          label={t('stats.totalEvents')}
          value={verifyResult?.events_count ?? (mayHaveOlder ? `${events.length}+` : events.length)}
        />
        <Stat
          label={t('stats.chainStatus')}
          alarm={verifyResult?.valid === false}
          value={
            !isPlatformAdmin || !verifyResult
              ? '—'
              : !verifyResult.valid
                ? t('stats.brokenStatus')
                : t(`stats.${verificationCoverage}Status`)
          }
          hint={
            !isPlatformAdmin
              ? t('stats.adminOnlyHint')
              : !verifyResult
                ? t('stats.checkingHint')
                : verifyResult.valid
                  ? t(`stats.${verificationCoverage}Badge`)
                  : undefined
          }
          note={
            isPlatformAdmin && verifyResult?.valid === false && verifyResult.broken_at_sequence != null
              ? t('stats.brokenAtHint', { sequence: verifyResult.broken_at_sequence })
              : undefined
          }
        />
        <Stat label={t('stats.checkpoints')} value={checkpoints.length} hint={t('stats.checkpointsHint')} />
        <Stat label={t('stats.siemForwarders')} value={siemDestinations.length} hint={t('stats.siemHint')} />
      </div>

      {/* Filters and Search */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex-1 max-w-md relative">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted pointer-events-none" />
          <Input
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder={t('filters.searchPlaceholder')}
            className="pl-9"
            aria-label={t('aria.search')}
          />
        </div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <label className="flex cursor-pointer items-center gap-2 text-body text-content">
            <span>{t('filters.signIns')}</span>
            <Switch label={t('filters.signIns')} checked={signIns} onCheckedChange={setSignIns} />
          </label>
          <div className="w-44">
            <Select
              value={severityFilter}
              onValueChange={setSeverityFilter}
              options={severityOptions}
              label={t('aria.severity')}
            />
          </div>
        </div>
      </div>

      {/* Audit Table */}
      <Table<AuditEvent>
        caption={t('captionEntries')}
        columns={columns}
        rows={filteredEvents}
        rowKey={(e) => String(e.id || e.sequence_num)}
        empty={
          events.length === 0 ? (
            <EmptyState title={t('empty.title')} body={t('empty.desc')} />
          ) : (
            <FilteredEmptyState
              title={t('empty.noMatchesTitle')}
              body={t('empty.noMatches')}
              resetLabel={t('filters.clear')}
              onReset={() => {
                setSearchTerm('');
                setSeverityFilter('ALL');
              }}
            />
          )
        }
      />

      {mayHaveOlder && (
        <div className="flex justify-center">
          <Button
            variant="secondary"
            loading={isFetching && isPlaceholderData}
            onClick={() => setShown(Math.min(wanted + PAGE, MOST))}
          >
            {t('actions.older')}
          </Button>
        </div>
      )}

      {/* 1. Chain Verification Modal */}
      <Dialog
        open={verifyModalOpen}
        onOpenChange={setVerifyModalOpen}
        title={t('verifyModal.title')}
        hint={t('verifyModal.subtitle')}
        size="md"
        footer={
          <Button variant="secondary" onClick={() => setVerifyModalOpen(false)}>
            {t('verifyModal.close')}
          </Button>
        }
      >
        <div className="py-2 space-y-4">
          {isVerifying ? (
            <Skeleton className="h-32 w-full rounded-plate" />
          ) : verifyResult?.valid ? (
            <div
              className={`p-4 rounded-plate border space-y-2 ${
                verificationCoverage === 'valid'
                  ? 'border-success/40 bg-success/10'
                  : verificationCoverage === 'empty'
                    ? 'border-border bg-surface'
                    : 'border-warning/40 bg-warning/10'
              }`}
              data-testid={`verification-${verificationCoverage === 'valid' ? 'pass' : verificationCoverage}-card`}
            >
              <div
                className={`flex items-center space-x-2 font-bold text-body ${
                  verificationCoverage === 'valid'
                    ? 'text-success'
                    : verificationCoverage === 'empty'
                      ? 'text-content'
                      : 'text-warning'
                }`}
              >
                {verificationCoverage === 'valid' ? (
                  <ShieldCheck className="w-5 h-5 flex-shrink-0" />
                ) : (
                  <ShieldAlert className="w-5 h-5 flex-shrink-0" />
                )}
                <span>{t(`verifyModal.${verificationCoverage}Headline`)}</span>
              </div>
              <p className="text-caption text-muted leading-relaxed">{t(`verifyModal.${verificationCoverage}Desc`)}</p>
              <div className="pt-2 border-t border-border/50 text-caption font-mono text-muted space-y-1">
                {verifyResult.events_count != null && (
                  <div>{t('verifyModal.eventsCount', { count: verifyResult.events_count })}</div>
                )}
                {verificationCoverage !== 'empty' && verifyResult.last_sequence != null && (
                  <div>
                    {t('verifyModal.range', {
                      first: verifyResult.first_sequence ?? 1,
                      last: verifyResult.last_sequence
                    })}
                  </div>
                )}
                {verifyResult.legacy_canonical_events != null && (
                  <div>{t('verifyModal.legacyCount', { count: verifyResult.legacy_canonical_events })}</div>
                )}
                {verifyResult.canonical_v2_events != null && (
                  <div>{t('verifyModal.canonicalCount', { count: verifyResult.canonical_v2_events })}</div>
                )}
                {verifyResult.canonical_v3_events != null && (
                  <div>{t('verifyModal.signedScopeCount', { count: verifyResult.canonical_v3_events })}</div>
                )}
                {verifyResult.organization_attributed_events != null && (
                  <div>{t('verifyModal.attributedCount', { count: verifyResult.organization_attributed_events })}</div>
                )}
                {verifyResult.unattributed_events != null && (
                  <div>{t('verifyModal.unattributedCount', { count: verifyResult.unattributed_events })}</div>
                )}
                {verifyResult.events_count != null &&
                  (verifyResult.organization_attributed_events == null || verifyResult.unattributed_events == null) && (
                    <div>{t('verifyModal.attributionUnavailable')}</div>
                  )}
              </div>
            </div>
          ) : (
            <div className="p-4 rounded-plate bg-danger/10 space-y-2" data-testid="verification-tamper-card">
              <div className="flex items-center space-x-2 text-danger font-bold text-body">
                <ShieldAlert className="w-5 h-5 flex-shrink-0" />
                <span>{t('verifyModal.tamperedHeadline')}</span>
              </div>
              <p className="text-caption text-muted leading-relaxed">{t('verifyModal.tamperedDesc')}</p>
              <div className="pt-2 border-t border-border/50 text-caption font-mono text-danger space-y-1">
                {verifyResult?.broken_at_sequence != null && (
                  <div>{t('verifyModal.brokenSeq', { seq: verifyResult.broken_at_sequence })}</div>
                )}
                <div>
                  {t('verifyModal.reason', {
                    reason: t(`verifyModal.reasons.${verifyResult?.reason}`, {
                      defaultValue: t('verifyModal.defaultReason')
                    })
                  })}
                </div>
                {verifyResult?.reason && (
                  <details>
                    <summary className="cursor-pointer">{t('verifyModal.details')}</summary>
                    <code className="break-all">{verifyResult.reason}</code>
                  </details>
                )}
              </div>
            </div>
          )}
        </div>
      </Dialog>

      {/* 2. Checkpoints Modal */}
      <Dialog
        open={checkpointModalOpen}
        onOpenChange={setCheckpointModalOpen}
        title={t('checkpointModal.title')}
        hint={t('checkpointModal.description')}
        size="lg"
        footer={
          <div className="flex items-center justify-end space-x-3">
            <Button variant="secondary" onClick={() => setCheckpointModalOpen(false)}>
              {t('checkpointModal.cancelAction')}
            </Button>
            <Button
              variant="primary"
              onClick={handleCreateCheckpoint}
              loading={createCheckpoint.isPending}
              data-testid="create-checkpoint-submit"
            >
              {t('checkpointModal.confirmAction')}
            </Button>
          </div>
        }
      >
        <div className="py-2 space-y-4">
          {checkpointError && (
            <p role="alert" className="text-caption text-danger">
              {checkpointError}
            </p>
          )}
          <h3 className="text-body font-bold text-ink">
            {t('checkpointModal.listTitle')} ({checkpoints.length})
          </h3>
          {checkpoints.length === 0 ? (
            <p className="text-body text-ink-muted">{t('checkpointModal.empty')}</p>
          ) : (
            <div className="max-h-56 overflow-y-auto space-y-2">
              {checkpoints.map((cp) => (
                <div key={cp.id} className="space-y-1 border-t border-border-subtle py-3 text-body">
                  <div className="flex items-center justify-between">
                    {cp.last_sequence_num != null && (
                      <span className="font-bold text-accent">#{cp.last_sequence_num}</span>
                    )}
                    <span className="text-muted tabular-nums">{formatDateTime(i18n.language, cp.created_at)}</span>
                  </div>
                  <div className="text-caption text-muted truncate">
                    {t('checkpointModal.signature')}: <CodeText>{cp.signature}</CodeText>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Dialog>

      {/* 3. SIEM Destinations Modal */}
      <Dialog
        open={siemModalOpen}
        onOpenChange={setSiemModalOpen}
        title={t('siemModal.title')}
        hint={t('siemModal.subtitle')}
        size="lg"
        footer={
          <Button variant="secondary" onClick={() => setSiemModalOpen(false)}>
            {t('actions.close')}
          </Button>
        }
      >
        <div className="py-2 space-y-6">
          {/* Add SIEM Target Form */}
          <form onSubmit={handleAddSiem} className="space-y-3">
            <h3 className="text-body font-bold text-ink">{t('siemModal.addTitle')}</h3>
            {siemError && <div className="p-2 rounded-control bg-danger/10 text-danger text-caption">{siemError}</div>}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <FormField label={t('siemModal.nameLabel')} required>
                <Input
                  value={siemName}
                  onChange={(e) => setSiemName(e.target.value)}
                  placeholder={t('siemModal.namePlaceholder')}
                  required
                />
              </FormField>
              <FormField label={t('siemModal.endpointLabel')} required>
                <Input
                  value={siemEndpoint}
                  onChange={(e) => setSiemEndpoint(e.target.value)}
                  placeholder={siemProto === 'webhook' ? 'https://log.example.org' : '10.0.0.50:514'}
                  required
                />
              </FormField>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <FormField label={t('siemModal.protoLabel')} required>
                <Select
                  value={siemProto}
                  onValueChange={setSiemProto}
                  options={[
                    { value: 'udp', label: 'UDP' },
                    { value: 'tcp', label: 'TCP' },
                    { value: 'tls', label: 'TLS' }
                  ]}
                />
              </FormField>
              <FormField label={t('siemModal.formatLabel')} required>
                <Select
                  value={siemFormat}
                  onValueChange={setSiemFormat}
                  options={[
                    { value: 'rfc5424', label: t('siemModal.formatRfc5424') },
                    { value: 'cef', label: t('siemModal.formatCef') },
                    { value: 'leef', label: t('siemModal.formatLeef') },
                    { value: 'json_nd', label: t('siemModal.formatJson') }
                  ]}
                />
              </FormField>
            </div>
            <OwnPasswordField value={siemPassword} onChange={setSiemPassword} optional error={createSiem.error} />
            <Button
              variant="primary"
              onClick={handleAddSiem}
              loading={createSiem.isPending}
              data-testid="add-siem-submit"
            >
              <Plus className="w-4 h-4 mr-2" />
              <span>{t('siemModal.addAction')}</span>
            </Button>
          </form>

          {/* Active Targets List */}
          <div className="space-y-2">
            <h3 className="text-body font-bold text-ink">
              {t('siemModal.activeTargets')} ({siemDestinations.length})
            </h3>
            {siemDestinations.length === 0 ? (
              <p className="text-body text-ink-muted">{t('siemModal.noTargets')}</p>
            ) : (
              <div className="space-y-2">
                {siemDestinations.map((dest) => (
                  <div
                    key={dest.id}
                    className="flex items-center justify-between gap-4 border-t border-border-subtle py-3 text-body"
                  >
                    <div>
                      <div className="font-bold text-content">{dest.name}</div>
                      <div className="text-muted text-caption">
                        <CodeText>{`${dest.protocol.toUpperCase()}://${dest.endpoint}`}</CodeText> •{' '}
                        {dest.format.toUpperCase()}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => setSiemRemoveTarget({ id: dest.id, name: dest.name })}
                      aria-label={t('aria.removeTarget', { name: dest.name })}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </Dialog>

      {/* 4. Export Modal */}
      <Dialog
        open={exportModalOpen}
        onOpenChange={setExportModalOpen}
        title={t('exportModal.title')}
        hint={t('exportModal.description')}
        size="md"
        footer={
          <Button variant="secondary" onClick={() => setExportModalOpen(false)}>
            {t('actions.close')}
          </Button>
        }
      >
        <div className="py-2 space-y-4">
          <p className="text-caption text-muted leading-relaxed">{t('exportModal.complianceSeal')}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
            <Button
              variant="secondary"
              onClick={handleExportCsv}
              className="w-full justify-center"
              data-testid="export-csv-button"
            >
              <Download className="w-4 h-4 mr-2" />
              <span>{t('exportModal.csvAction')}</span>
            </Button>
            <Button
              variant="primary"
              onClick={handleExportJson}
              className="w-full justify-center"
              data-testid="export-json-button"
            >
              <Download className="w-4 h-4 mr-2" />
              <span>{t('exportModal.jsonAction')}</span>
            </Button>
          </div>
        </div>
      </Dialog>

      {/* 5. Detail Modal */}
      {detailEvent && (
        <Dialog
          open={Boolean(detailEvent)}
          onOpenChange={(open) => !open && setDetailEvent(null)}
          title={nameOf('detailModal.title', detailEvent)}
          size="lg"
          footer={
            <Button variant="secondary" onClick={() => setDetailEvent(null)}>
              {t('actions.close')}
            </Button>
          }
        >
          <div className="space-y-4 py-2 text-body">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <span className="text-muted block text-caption">{t('columns.timestamp')}</span>
                <span className="text-content font-bold tabular-nums">
                  {formatDateTime(i18n.language, detailEvent.created_at, { seconds: true })}
                </span>
              </div>
              <div>
                <span className="text-muted block text-caption">{t('columns.eventType')}</span>
                <p className="text-content">{what(detailEvent.event_type)}</p>
                <Badge tone="neutral">{detailEvent.event_type}</Badge>
              </div>
            </div>

            <div>
              <span className="text-muted block text-caption">{t('detailModal.technical')}</span>
              <p lang="en" className="mt-0.5 [overflow-wrap:anywhere] text-body text-ink">
                {detailEvent.message}
              </p>
            </div>

            <div className="space-y-3 border-y border-border-subtle py-3">
              <div>
                <span className="text-muted block text-caption">{t('detailModal.entryHash')}</span>
                <div className="flex items-center justify-between gap-2 mt-0.5">
                  <span className="min-w-0 break-all font-mono text-caption text-ink">
                    {detailEvent.entry_hash || detailEvent.chain_hash || '—'}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => handleCopy(detailEvent.entry_hash || detailEvent.chain_hash || '')}
                    aria-label={t('aria.copyHash')}
                  >
                    {copiedHash ? <Check className="w-3.5 h-3.5 text-success" /> : <Copy className="w-3.5 h-3.5" />}
                  </Button>
                </div>
              </div>
              {detailEvent.prev_hash && (
                <div>
                  <span className="text-muted block text-caption">{t('detailModal.prevHash')}</span>
                  <span className="mt-0.5 block break-all font-mono text-caption text-ink-muted">
                    {detailEvent.prev_hash}
                  </span>
                </div>
              )}
            </div>

            <div>
              <span className="text-muted block text-caption">{t('detailModal.ipAddress')}</span>
              <span className="text-content">{detailEvent.ip_address || '—'}</span>
            </div>

            {Object.keys(detailEvent.details ?? {}).length > 0 && (
              <div>
                <span className="text-muted block text-caption mb-1">{t('detailModal.metadata')}</span>
                <pre className="overflow-x-auto rounded-control bg-surface-sunken p-3 font-mono text-caption text-ink">
                  {JSON.stringify(detailEvent.details, null, 2)}
                </pre>
              </div>
            )}
          </div>
        </Dialog>
      )}
      <ConfirmDialog
        open={Boolean(siemRemoveTarget)}
        onOpenChange={(open) => {
          if (open) return;
          setSiemRemoveTarget(null);
          deleteSiem.reset();
        }}
        title={t('siemModal.removeTitle')}
        description={t('siemModal.removeBody')}
        confirmLabel={t('siemModal.deleteAction')}
        tone="danger"
        askPassword
        passwordError={deleteSiem.error}
        busy={deleteSiem.isPending}
        onConfirm={async (password) => {
          if (!siemRemoveTarget) return;
          try {
            await deleteSiem.mutateAsync({ id: siemRemoveTarget.id, password });
            setSiemRemoveTarget(null);
          } catch (err) {
            if (isAboutPassword(err)) return;
            setSiemRemoveTarget(null);
            setSiemError(because(t('errors.siemRemove'), err));
          }
        }}
      />
    </div>
  );
}
