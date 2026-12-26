import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import type { GroupUses } from '../../../services/queries/groups';
import { ROUTES } from '../../paths';

/** Where a group counts: the services that let it in and the rules that name it. */
export function UsedBy({ uses }: { uses: GroupUses }) {
  const { t } = useTranslation('groups');
  if (uses.services.length + uses.rules.length === 0 && !uses.unseen) {
    return <p className="mt-3 text-caption text-ink-muted">{t('uses.none')}</p>;
  }
  const link = 'underline underline-offset-4';
  return (
    <dl className="mt-3 space-y-1 text-caption text-ink-muted">
      {uses.services.length > 0 && (
        <div>
          <dt className="inline">
            <Link to={ROUTES.services} className={link}>
              {t('uses.services')}
            </Link>
            {': '}
          </dt>
          <dd className="inline text-content">{uses.services.map((s) => s.name).join(', ')}</dd>
        </div>
      )}
      {uses.rules.length > 0 && (
        <div>
          <dt className="inline">
            <Link to={ROUTES.acls} className={link}>
              {t('uses.rules')}
            </Link>
            {': '}
          </dt>
          <dd className="inline text-content">{uses.rules.map((r) => r.description || r.id).join(', ')}</dd>
        </div>
      )}
      {uses.unseen && <div>{t('uses.unseen')}</div>}
    </dl>
  );
}
