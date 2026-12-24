import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { because } from '../../services/because';
import { formatDate } from '../../i18n/format';
import { useChangePrivacy, usePrivacy, type HistoryDays, type PrivacyData } from '../../services/queries/privacy';
import { AlertsCard } from './AlertsCard';
import {
  Card,
  CardHeader,
  ConfirmDialog,
  ErrorState,
  PageHeader,
  Segmented,
  Skeleton,
  Switch,
  useToast
} from '../../ui';

const TERMS = { d30: 30, d90: 90, d365: 365, forever: null } as const satisfies Record<string, HistoryDays>;
type Term = keyof typeof TERMS;
const TERM_KEYS = Object.keys(TERMS) as Term[];
const termOf = (days: HistoryDays) => TERM_KEYS.find((key) => TERMS[key] === days) ?? 'forever';

/** One thing the server keeps, and until when. */
function Kept({ what, detail, term }: { what: string; detail?: string; term: string }) {
  return (
    <li className="flex flex-col gap-x-6 py-2 sm:flex-row sm:items-baseline sm:justify-between">
      <div className="min-w-0">
        <p className="text-body text-content">{what}</p>
        {detail && <p className="text-caption text-ink-muted">{detail}</p>}
      </div>
      <p className="shrink-0 text-body text-ink-muted">{term}</p>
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

/** The log's end and whether it holds addresses. Only who runs the server gets controls. */
function LogSettings({ data, readOnly }: { data: PrivacyData; readOnly: boolean }) {
  const { t, i18n } = useTranslation('privacy');
  const { notify } = useToast();
  const change = useChangePrivacy();
  const [shorter, setShorter] = useState<Term | null>(null);
  const now = termOf(data.history_days);

  const save = (next: Partial<Pick<PrivacyData, 'history_days' | 'record_addresses'>>) =>
    change.mutate(
      { history_days: data.history_days, record_addresses: data.record_addresses, ...next },
      {
        onSuccess: () => {
          setShorter(null);
          notify(t('saved'), { tone: 'success' });
        }
      }
    );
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
      <CardHeader as="h2" title={t('history.title')} description={t('history.body')} />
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
                {t('history.count', {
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
            description={t('history.addressesBody')}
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
      <PageHeader title={t('title')} description={t('description')} />
      {query.isPending ? (
        <Skeleton lines={6} />
      ) : query.isError ? (
        <ErrorState title={t('loadFailed')} error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <div className="space-y-4">
          <AlertsCard leftOver />
          <LogSettings data={query.data} readOnly={readOnly} />
          <Card>
            <CardHeader as="h2" title={t('keeps.title')} />
            <ul className="divide-y divide-border-subtle">
              <Kept what={t('keeps.person')} detail={t('keeps.personBody')} term={t('keeps.personTerm')} />
              <Kept what={t('keeps.device')} detail={t('keeps.deviceBody')} term={t('keeps.deviceTerm')} />
              <Kept
                what={t('keeps.traffic')}
                detail={t('keeps.trafficBody')}
                term={days(query.data.keeps.traffic_days)}
              />
              <Kept
                what={t('keeps.session')}
                term={t('keeps.sessionTerm', { count: query.data.keeps.sessions_days })}
              />
              <Kept what={t('keeps.apps')} detail={t('keeps.appsBody')} term={t('keeps.appsTerm')} />
              <Kept
                what={t('keeps.requests')}
                term={t('keeps.requestsTerm', { count: query.data.keeps.requests_days })}
              />
              <Kept what={t('keeps.decoys')} term={days(query.data.keeps.decoys_days)} />
              <Kept
                what={t('keeps.log')}
                term={query.data.history_days === null ? t('keeps.forever') : days(query.data.history_days)}
              />
              <Kept what={t('keeps.server')} detail={t('keeps.serverBody')} term={t('keeps.serverTerm')} />
            </ul>
          </Card>
          <Lines title={t('never.title')}>
            <li>{t('never.content')}</li>
            <li>{t('never.authors')}</li>
          </Lines>
          <Lines title={t('outside.title')}>
            <li>{t('outside.backup')}</li>
            <li>{t('outside.alerts')}</li>
            <li>{t('outside.exported')}</li>
            <li>{t('outside.names')}</li>
            {!!query.data.history?.copies && <li>{t('outside.copies', { count: query.data.history.copies })}</li>}
          </Lines>
        </div>
      )}
    </div>
  );
}
