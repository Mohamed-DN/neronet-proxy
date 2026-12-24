import { useTranslation } from 'react-i18next';

import { sharedProblem } from '../services/sharedProblem';

/** Why the shared sign-in did not go, or why a session that came from it ended. */
export default function SharedProblem({ problem }: { problem: unknown }) {
  const { t } = useTranslation(['signin', 'ui']);
  return (
    <p role="alert" className="rounded-control bg-danger-subtle p-3.5 text-body text-danger">
      {sharedProblem(problem, t('failed'), t)}
    </p>
  );
}
