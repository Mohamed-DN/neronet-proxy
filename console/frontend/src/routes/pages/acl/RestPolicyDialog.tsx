import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { because } from '../../../services/because';
import { policyTestFailuresOf, useUpdateAclDefaultPolicy } from '../../../services/queries';
import { ConfirmDialog } from '../../../ui';
import { PolicyTestFailures } from '../PolicyTestsCard';
import { ImpactPanel, useImpact } from './ImpactPanel';

export interface RestPolicyDialogProps {
  /** What the traffic without a rule would become. */
  next: 'open' | 'deny';
  onClose: () => void;
  onSaved?: () => void;
}

/**
 * The one way to change what happens to the traffic no rule covers, for every page that offers it:
 * who would lose what is shown first, and a refusal stays beside the question. Rendered only while it is asked.
 */
export function RestPolicyDialog({ next, onClose, onSaved }: RestPolicyDialogProps) {
  const { t } = useTranslation('acl');
  const update = useUpdateAclDefaultPolicy();
  const impact = useImpact(useMemo(() => ({ default_policy: next }), [next]));
  const failures = policyTestFailuresOf(update.error);
  const opens = next === 'open';
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !update.isPending && onClose()}
      title={t(opens ? 'defaultPolicyCard.confirmTitleAllow' : 'defaultPolicyCard.confirmTitleDeny')}
      description={t(opens ? 'defaultPolicyCard.confirmDescAllow' : 'defaultPolicyCard.confirmDescDeny')}
      confirmLabel={t(opens ? 'defaultPolicyCard.confirmAllow' : 'defaultPolicyCard.confirmDeny')}
      tone={opens ? 'primary' : 'danger'}
      busy={update.isPending}
      disabled={impact.checking}
      onConfirm={() =>
        update.mutate(next, {
          onSuccess: () => {
            onSaved?.();
            onClose();
          }
        })
      }
    >
      <ImpactPanel state={impact} />
      {failures ? (
        <PolicyTestFailures failures={failures} title={t('policyTests.refusedTitle')} />
      ) : (
        update.isError && (
          <p role="alert" className="text-body text-danger">
            {because(t('errors.policyChange'), update.error)}
          </p>
        )
      )}
    </ConfirmDialog>
  );
}
