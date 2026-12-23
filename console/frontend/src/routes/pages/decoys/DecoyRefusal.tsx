import { useTranslation } from 'react-i18next';

import { ApiError } from '../../../services/apiClient';

const KNOWN = [
  'device_cannot',
  'port_has_service',
  'port_has_decoy',
  'too_many_decoys',
  'invalid_port',
  'port_in_passing',
  'no_such_device',
  'no_such_decoy',
  'no_such_touch'
] as const;

/** Why a change was not made. Nothing while there is no error. */
export function DecoyRefusal({ error }: { error: unknown }) {
  const { t } = useTranslation('decoys');
  if (!error) return null;
  const code = error instanceof ApiError ? error.code : null;
  return (
    <p role="alert" className="rounded-control border border-danger/40 bg-danger-subtle p-3 text-body text-danger">
      {t(`errors.${KNOWN.find((known) => known === code) ?? 'failed'}`)}
    </p>
  );
}
