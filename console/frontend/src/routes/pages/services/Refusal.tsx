import { useTranslation } from 'react-i18next';

import { policyTestFailuresOf } from '../../../services/queries';
import { PolicyTestFailures } from '../PolicyTestsCard';
import { refusalOf } from './serviceModel';

/** Why a change was not made. Nothing while there is no error. */
export function Refusal({ error }: { error: unknown }) {
  const { t } = useTranslation('services');
  if (!error) return null;
  const failures = policyTestFailuresOf(error);
  if (failures) return <PolicyTestFailures failures={failures} title={t('errors.policyTests')} />;
  return (
    <p role="alert" className="rounded-control border border-danger/40 bg-danger-subtle p-3 text-body text-danger">
      {t(`errors.${refusalOf(error)}`)}
    </p>
  );
}
