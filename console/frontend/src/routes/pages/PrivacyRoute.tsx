import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { because } from '../../services/because';
import { formatDate } from '../../i18n/format';
import {
  useChangePrivacy,
  usePrivacy,
  type HistoryDays,
  type PrivacyData,
  type PrivacySettings
} from '../../services/queries/privacy';
import { AlertsCard } from './AlertsCard';
import {
  Card,
  CardHeader,
  ConfirmDialog,
  ErrorState,
  ReloadFailed,
  PageHeader,
  Segmented,
  Skeleton,
  Switch,
  useToast
} from '../../ui';
import { Hint } from '../../ui/Hint';

const TERMS = { d30: 30, d90: 90, d365: 365, forever: null } as const satisfies Record<string, HistoryDays>;
type Term = keyof typeof TERMS;
const TERM_KEYS = Object.keys(TERMS) as Term[];
const termOf = (days: HistoryDays) => TERM_KEYS.find((key) => TERMS[key] === days) ?? 'forever';

/** One thing the server keeps, and until when. */
function Kept({ what, detail, term }: { what: string; detail?: string; term: string }) {
  return (
    <li className="flex flex-col gap-x-6 py-2 sm:flex-row sm:items-baseline sm:justify-between">
      <div className="min-w-0">
        <p className="flex items-center gap-1 text-body text-content">
          {what}
          {detail && <Hint about={what}>{detail}</Hint>}
        </p>
      </div>
      <p className="shrink-0 text-body text-ink-muted">{term}</p>
    </li>
  );
}

function Line({ what, detail }: { what: string; detail?: string }) {
  return (
    <li className="flex items-center gap-1">
      {what}
      {detail && <Hint about={what}>{detail}</Hint>}
    </li>
  );
}

function Lines({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader as="h2" title={title} />
      <ul className="space-y-1 text-body text-content">{children}</ul>
    </Card>
  );
}

/** Sends the settings as they are, with what is new in them. */
function useSave(data: PrivacyData) {
  const { t } = useTranslation('privacy');
  const { notify } = useToast();
  const change = useChangePrivacy();
  const { history_days, record_addresses, show_past } = data;
  return {
    ...change,
    save: (next: Partial<PrivacySettings>, done?: () => void) =>
      change.mutate(
        { history_days, record_addresses, show_past, ...next },
        {
          onSuccess: () => {
            done?.();
            notify(t('saved'), { tone: 'success' });
          }
        }
      )
  };
}

/** Whether the map shows when each device was connected (ADR 0094). Everybody else reads it under "Kept". */
function MapSettings({ data }: { data: PrivacyData }) {
  const { t } = useTranslation('privacy');
  const change = useSave(data);
  return (
    <Card>
      <CardHeader as="h2" title={t('map.title')} />
      <Switch
        label={t('map.past')}
        hint={t('map.pastBody')}
        checked={data.show_past}
        disabled={change.isPending}
        onCheckedChange={(on) => change.save({ show_past: on })}
      />
      {change.isError && (
        <p role="alert" className="mt-2 text-body text-danger">
          {because(t('errors.failed'), change.error)}
        </p>
      )}
    </Card>
  );
}

/** The log's end and whether it holds addresses. Only who runs the server gets controls. */
function LogSettings({ data, readOnly }: { data: PrivacyData; readOnly: boolean }) {
  const { t, i18n } = useTranslation('privacy');
  const change = useSave(data);
  const [shorter, setShorter] = useState<Term | null>(null);
  const now = termOf(data.history_days);

  const save = (next: Partial<PrivacySettings>) => change.save(next, () => setShorter(null));
  // Fewer days delete entries at once, so they are confirmed; more days take nothing away.
  const pick = (term: Term) => {
    change.reset();
    const days = TERMS[term];
    if (days !== null && (data.history_days === null || days < data.history_days)) setShorter(term);
    else if (term !== now) save({ history_days: days });
  };
  const stopped = data.history?.on_hold ? 'legal_hold' : data.stopped ? 'other' : null;
  const refusal = change.isError && (
    <p role="alert" className="text-body text-danger">
      {because(t('errors.failed'), change.error)}
    </p>
  );

  return (
    <Card>
      <CardHeader as="h2" title={t('history.title')} hint={t('history.body')} />
      {data.may_change && !readOnly ? (
        <div className="space-y-4">
          <div className="space-y-2">
            <p className="text-body font-medium text-content">{t('history.term')}</p>
            <Segmented
              label={t('history.term')}
              value={now}
              onChange={pick}
              options={TERM_KEYS.map((key) => ({ value: key, label: t(`history.${key}`) }))}
            />
            {data.history?.oldest && (
              <p className="text-caption text-ink-muted">
                {t(data.history.events === undefined ? 'history.since' : 'history.count', {
                  count: data.history.events,
                  date: formatDate(i18n.language, data.history.oldest)
                })}
              </p>
            )}
            {stopped && data.history_days !== null && (
              <p className="text-body text-warning">{t(`history.stopped.${stopped}`)}</p>
            )}
          </div>
          <Switch
            label={t('history.addresses')}
            hint={t('history.addressesBody')}
            checked={data.record_addresses}
            disabled={change.isPending}
            onCheckedChange={(on) => save({ record_addresses: on })}
          />
          {!shorter && refusal}
        </div>
      ) : (
        <p className="text-body text-ink-muted">{t('history.onlyOwner')}</p>
      )}
      <ConfirmDialog
        open={shorter !== null}
        onOpenChange={(open) => !open && !change.isPending && setShorter(null)}
        title={t('confirm.title')}
        description={t('confirm.body', { term: shorter ? t(`history.${shorter}`) : '' })}
        confirmLabel={t('confirm.button', { term: shorter ? t(`history.${shorter}`) : '' })}
        tone="danger"
        busy={change.isPending}
        onConfirm={() => shorter && save({ history_days: TERMS[shorter] })}
      >
        {refusal}
      </ConfirmDialog>
    </Card>
  );
}

/** Privacy (ADR 0052): what the server keeps about people and devices, and until when. The portal shows it to read. */
export default function PrivacyRoute({ readOnly = false }: { readOnly?: boolean }) {
  const { t } = useTranslation('privacy');
  const query = usePrivacy();
  const days = (count: number) => t('keeps.days', { count });

  return (
    <div className="space-y-6">
      <PageHeader title={t('title')} hint={t('description')} />
      {query.isError && query.data && (
        <ReloadFailed title={t('loadFailed')} error={query.error} onRetry={() => void query.refetch()} />
      )}
      {query.isPending ? (
        <Skeleton lines={6} />
      ) : !query.data ? (
        <ErrorState title={t('loadFailed')} error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <div className="space-y-4">
          <AlertsCard leftOver />
          <LogSettings data={query.data} readOnly={readOnly} />
          {query.data.may_change && !readOnly && <MapSettings data={query.data} />}
          <Card>
            <CardHeader as="h2" title={t('keeps.title')} />
            <ul className="divide-y divide-border-subtle">
              <Kept what={t('keeps.person')} detail={t('keeps.personBody')} term={t('keeps.whileThere')} />
              <Kept what={t('keeps.device')} detail={t('keeps.deviceBody')} term={t('keeps.whileThere')} />
              <Kept
                what={t('keeps.traffic')}
                detail={`${t('keeps.trafficBody')} ${t(query.data.show_past ? 'keeps.pastShown' : 'keeps.pastHidden')}`}
                term={days(query.data.keeps.traffic_days)}
              />
              <Kept
                what={t('keeps.session')}
                detail={t('keeps.sessionBody')}
                term={days(query.data.keeps.sessions_days)}
              />
              <Kept what={t('keeps.apps')} detail={t('keeps.appsBody')} term={days(query.data.keeps.apps_days)} />
              <Kept
                what={t('keeps.requests')}
                detail={t('keeps.requestsBody')}
                term={days(query.data.keeps.requests_days)}
              />
              <Kept what={t('keeps.decoys')} term={days(query.data.keeps.decoys_days)} />
              <Kept what={t('keeps.alerts')} detail={t('keeps.alertsBody')} term={days(query.data.keeps.alerts_days)} />
              <Kept what={t('keeps.spaces')} detail={t('keeps.spacesBody')} term={t('keeps.whileThere')} />
              <Kept
                what={t('keeps.log')}
                term={query.data.history_days === null ? t('keeps.forever') : days(query.data.history_days)}
              />
              <Kept what={t('keeps.server')} detail={t('keeps.serverBody')} term={t('keeps.serverTerm')} />
            </ul>
          </Card>
          <Lines title={t('never.title')}>
            <Line what={t('never.content')} />
            <Line what={t('never.authors')} />
          </Lines>
          <Lines title={t('outside.title')}>
            <Line what={t('outside.backup')} detail={t('outside.backupBody')} />
            <Line what={t('outside.alerts')} detail={t('outside.alertsBody')} />
            <Line what={t('outside.exported')} detail={t('outside.exportedBody')} />
            <Line what={t('outside.names')} detail={t('outside.namesBody')} />
            {!!query.data.history?.copies && <Line what={t('outside.copies', { count: query.data.history.copies })} />}
          </Lines>
        </div>
      )}
    </div>
  );
}
