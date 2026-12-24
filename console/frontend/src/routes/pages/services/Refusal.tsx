import { useTranslation } from 'react-i18next';

import { ApiError } from '../../../services/apiClient';
import { policyTestFailuresOf } from '../../../services/queries';
import { PolicyTestFailures } from '../PolicyTestsCard';
import { refusalText } from './serviceModel';

/** A refusal that the field for one's own password says already. */
export const isAboutPassword = (error: unknown): boolean =>
  error instanceof ApiError && /^own_password_|^sign_in_again$/.test(error.code ?? '');

/** Why a change was not made. Nothing while there is no error. */
export function Refusal({ error }: { error: unknown }) {
  const { t } = useTranslation('services');
  if (!error) return null;
  const failures = policyTestFailuresOf(error);
  if (failures) return <PolicyTestFailures failures={failures} title={t('errors.policyTests')} />;
  return (
    <p role="alert" className="rounded-control border border-danger/40 bg-danger-subtle p-3 text-body text-danger">
      {refusalText(t, error)}
    </p>
  );
}
