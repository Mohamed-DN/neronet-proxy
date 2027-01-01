import { useTranslation } from 'react-i18next';

import { ApiError } from '../../../services/apiClient';
import { changeFailed } from '../../../services/because';
import { policyTestFailuresOf } from '../../../services/queries';
import { PolicyTestFailures } from '../PolicyTestsCard';

/** Why a change was not made: the sentence for its code, where groups.json has one. Nothing while there is no error. */
export function GroupRefusal({ error }: { error: unknown }) {
  const { t } = useTranslation('groups');
  if (!error) return null;
  const failures = policyTestFailuresOf(error);
  if (failures) return <PolicyTestFailures failures={failures} title={t('errors.policyTests')} />;
  const code = error instanceof ApiError ? error.code : null;
  return (
    <p role="alert" className="rounded-control border border-danger/40 bg-danger-subtle p-3 text-body text-danger">
      {(code && t(`errors.${code}`, '')) || changeFailed(t('errors.failed'), error)}
    </p>
  );
}
