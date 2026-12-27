import { useTranslation } from 'react-i18next';

import { ApiError } from '../../../services/apiClient';
import { changeFailed } from '../../../services/because';
import { policyTestFailuresOf } from '../../../services/queries';
import { PolicyTestFailures } from '../PolicyTestsCard';

const KNOWN = [
  'invalid_name',
  'name_taken',
  'too_many_groups',
  'too_many_members',
  'group_too_large',
  'group_in_use',
  'no_such_group',
  'no_such_member',
  'no_such_person',
  'no_such_device',
  'group_from_provider',
  'group_not_empty',
  'provider_group_taken',
  'provider_group_blocks',
  'invalid_provider_group',
  'not_enabled',
  'local_sign_in_needed'
] as const;

/** Why a change was not made. Nothing while there is no error. */
export function GroupRefusal({ error }: { error: unknown }) {
  const { t } = useTranslation('groups');
  if (!error) return null;
  const failures = policyTestFailuresOf(error);
  if (failures) return <PolicyTestFailures failures={failures} title={t('errors.policyTests')} />;
  const code = error instanceof ApiError ? error.code : null;
  const known = KNOWN.find((one) => one === code);
  return (
    <p role="alert" className="rounded-control border border-danger/40 bg-danger-subtle p-3 text-body text-danger">
      {known ? t(`errors.${known}`) : changeFailed(t('errors.failed'), error)}
    </p>
  );
}
