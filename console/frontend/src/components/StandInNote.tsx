import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { settingsPath } from '../routes/pages/settings/cards';
import { standsIn, useStandIn } from '../services/queries/standIn';

/** On every page of the platform's administrators while another server commands, or while what it blocked is not known here. */
export default function StandInNote({ className = '' }: { className?: string }) {
  const { t } = useTranslation('survival');
  const { data } = useStandIn();
  if (!data?.on) return null;
  const note = standsIn(data)
    ? data.additions_wait
      ? 'noteWait'
      : 'noteActive'
    : data.additions_wait && 'noteMissing';
  if (!note) return null;
  return (
    <p role="status" className={`rounded-card bg-warning-subtle px-4 py-3 text-body text-content ${className}`}>
      {t(note)}{' '}
      <Link to={settingsPath('survival')} className="underline underline-offset-4 focus-visible:outline-focus">
        {t('title')}
      </Link>
    </p>
  );
}
