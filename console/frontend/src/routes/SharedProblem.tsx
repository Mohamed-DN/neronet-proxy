import { useTranslation } from 'react-i18next';

import { sharedCode, sharedProblem } from '../services/sharedProblem';
import { cn } from '../ui/cn';

/** Why the shared sign-in or a passkey did not go, or why a session that came from it ended. */
export default function SharedProblem({ problem }: { problem: unknown }) {
  const { t } = useTranslation(['signin', 'ui']);
  // A question, or what was done: nothing went wrong.
  const asks = ['first_time', 'network_erased', 'account_deleted'].includes(sharedCode(problem) ?? '');
  return (
    <p
      role={asks ? 'status' : 'alert'}
      className={cn(
        'rounded-control p-3.5 text-body',
        asks ? 'bg-surface-sunken text-content' : 'bg-danger-subtle text-danger'
      )}
    >
      {sharedProblem(problem, t('failed'), t)}
    </p>
  );
}
