import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDateTime } from '../../../i18n/format';
import { changeFailed } from '../../../services/because';
import { useApprovePlan, useManagePlans, useRejectPlan, type ManagePlan } from '../../../services/queries/manageKeys';
import { Badge, Button, Card, CardHeader, ConfirmDialog, ErrorState, Row, RowList, useToast } from '../../../ui';
import { Refusal, codeOf } from '../FormDialog';
import { planWords } from './planWords';

/** What programs with a management key prepared, one press for each list (ADR 0108). Nothing stands here when nothing waits. */
export function PlansCard() {
  const { t } = useTranslation('manage');
  const plans = useManagePlans();
  // Why a list was not done stays in sight when the list itself is gone.
  const [refused, setRefused] = useState<string | null>(null);

  if (plans.isError && plans.data === undefined) {
    return <ErrorState title={t('plans.loadError')} error={plans.error} onRetry={() => void plans.refetch()} />;
  }
  const waiting = plans.data ?? [];
  if (waiting.length === 0) return refused && <Refusal>{refused}</Refusal>;
  return (
    <Card>
      <CardHeader
        as="h2"
        title={t('plans.title')}
        actions={<Badge tone="warning">{waiting.reduce((sum, plan) => sum + plan.steps.length, 0)}</Badge>}
      />
      <div className="space-y-6">
        {refused && <Refusal>{refused}</Refusal>}
        {waiting.map((plan) => (
          <Plan key={plan.id} plan={plan} onRefused={setRefused} />
        ))}
      </div>
    </Card>
  );
}

function Plan({ plan, onRefused }: { plan: ManagePlan; onRefused: (why: string | null) => void }) {
  const { t, i18n } = useTranslation(['manage', 'services', 'glossary', 'groups', 'settings']);
  const { notify } = useToast();
  const approve = useApprovePlan();
  const reject = useRejectPlan();
  const [revoking, setRevoking] = useState(false);
  const busy = approve.isPending || reject.isPending;
  const words = planWords(t, i18n.language);

  const then = (done: string) => ({
    onSuccess: () => {
      onRefused(null);
      notify(t(`plans.${done}`), { tone: 'success' as const });
    },
    onError: (error: unknown) =>
      onRefused(t(`plans.errors.${codeOf(error)}`, '') || changeFailed(t('settings:failed'), error)),
    onSettled: () => setRevoking(false)
  });
  const say = { name: plan.key.name };

  return (
    <section aria-label={plan.key.name}>
      <p className="mb-2 text-caption text-muted">
        {t('plans.asked', {
          ...say,
          when: formatDateTime(i18n.language, plan.created_at),
          until: formatDateTime(i18n.language, plan.ends_at)
        })}
      </p>
      <RowList label={`${t('plans.title')}: ${plan.key.name}`}>
        {plan.steps.map((step, at) => {
          const { title, lines } = words(step);
          return (
            <Row
              // The order of a list never changes.
              key={at}
              title={<span className="whitespace-normal break-words">{title}</span>}
              meta={lines.filter(Boolean).map((line, n) => (
                <span key={n} className="block whitespace-normal break-words">
                  {line}
                </span>
              ))}
            />
          );
        })}
      </RowList>
      {/* On a phone one under the other, what is asked for first and what cannot be undone last. */}
      <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="ghost" disabled={busy} onClick={() => setRevoking(true)}>
          {t('plans.rejectRevoke')}
        </Button>
        <Button
          variant="secondary"
          disabled={busy}
          loading={reject.isPending && !revoking}
          onClick={() => reject.mutate({ id: plan.id, revoke: false }, then('rejected'))}
        >
          {t('plans.reject')}
        </Button>
        <Button
          variant="primary"
          disabled={busy}
          loading={approve.isPending}
          onClick={() => approve.mutate({ id: plan.id, mark: plan.mark }, then('done'))}
        >
          {t(plan.steps.length > 1 ? 'plans.approve' : 'plans.approveOne')}
        </Button>
      </div>
      <ConfirmDialog
        open={revoking}
        onOpenChange={setRevoking}
        title={t('plans.revokeTitle', say)}
        description={t('plans.revokeBody')}
        confirmLabel={t('plans.rejectRevoke')}
        tone="danger"
        busy={reject.isPending}
        onConfirm={() => reject.mutate({ id: plan.id, revoke: true }, then('rejected'))}
      />
    </section>
  );
}
