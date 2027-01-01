import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useWhoHears } from '../../../services/queries/alerts';
import { formatBytes, formatDateTime } from '../../../i18n/format';
import { useErasesAt, useServerDisk, useServerStop, useWatchBrief } from '../../../services/queries/storage';
import { Card } from '../../../ui/Card';
import { Hint } from '../../../ui/Hint';
import { Notice } from '../../../ui/Notice';
import { ALERTS_WHERE_PATH, ROUTES } from '../../paths';
import { AlertsHere } from './AlertsHere';

/** What whoever runs the network has to see to, or nobody will: the disk of the server, and alerts that reach nobody (ADR 0056). */
export function TakeCare() {
  const { t, i18n } = useTranslation('overview');
  const { anybody, phone } = useWhoHears();
  const { data: watch } = useWatchBrief();
  const { data: disk } = useServerDisk();
  const { data: stop } = useServerStop();
  const { data: erasesAt } = useErasesAt();
  const reach = anybody === false ? 'nobody' : 'noPhone';
  const silent = anybody === false || phone === false;
  if (!erasesAt && !disk && !stop && !watch?.ended && !silent) return null;
  const link = (to: string, words: string) => (
    <Link to={to} className="underline underline-offset-4 focus-visible:outline-focus">
      {words}
    </Link>
  );
  return (
    <Card className="divide-y divide-border-subtle py-1 md:py-1 [&>*]:py-3" data-testid="take-care">
      {erasesAt && (
        <Notice role="alert" tone="danger" action={link(`${ROUTES.nuke}?tab=countdown`, t('care.erasesAction'))}>
          <p className="font-medium">{t('care.erases', { date: formatDateTime(i18n.language, erasesAt) })}</p>
        </Notice>
      )}
      {disk && (
        <Notice role="alert" tone={disk.level === 'full' ? 'danger' : 'warning'}>
          <p className="font-medium">
            {t(`care.${disk.level}`)}{' '}
            {t('care.room', {
              free: formatBytes(i18n.language, disk.free_bytes),
              total: formatBytes(i18n.language, disk.total_bytes)
            })}
          </p>
          <p className="max-w-[70ch] text-ink-muted">{t('care.diskBody')}</p>
        </Notice>
      )}
      {stop && (
        <Notice tone="info" action={watch === null && link(ALERTS_WHERE_PATH, t('care.watchAction'))}>
          <p>
            {t(stop.seen_by ? 'care.wasAway' : 'care.wasOff', {
              name: stop.seen_by,
              from: formatDateTime(i18n.language, stop.stopped_at),
              to: formatDateTime(i18n.language, stop.back_at)
            })}
          </p>
        </Notice>
      )}
      {watch?.ended && (
        <Notice action={link(ALERTS_WHERE_PATH, t('care.watchAgain'))}>
          <p className="font-medium">{t('care.watchEnded')}</p>
        </Notice>
      )}
      {silent && (
        <Notice
          tone={anybody ? 'info' : 'warning'}
          action={
            <div>
              <AlertsHere />
            </div>
          }
        >
          <p className="font-medium">
            {t(`care.${reach}`)} <Hint about={t(`care.${reach}`)}>{t(`care.${reach}Body`)}</Hint>
          </p>
        </Notice>
      )}
    </Card>
  );
}
