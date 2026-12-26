import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useWhoHears } from '../../../services/queries/alerts';
import { formatDateTime } from '../../../i18n/format';
import { useErasesAt, useServerDisk, useServerStop, useWatchBrief } from '../../../services/queries/storage';
import { cn } from '../../../ui/cn';
import { Hint } from '../../../ui/Hint';
import { ROUTES } from '../../paths';
import { AlertsHere } from './AlertsHere';

const roomOf = (bytes: number, language: string) =>
  `${(bytes / 2 ** 30).toLocaleString(language, { maximumFractionDigits: 1 })} GB`;

/** What whoever runs the network has to see to, or nobody will: the disk of the server, and alerts that reach nobody (ADR 0056). */
export function TakeCare() {
  const { t, i18n } = useTranslation('overview');
  const { anybody, phone } = useWhoHears();
  const { data: watch } = useWatchBrief();
  const { data: disk } = useServerDisk();
  const { data: stop } = useServerStop();
  const { data: erasesAt } = useErasesAt();
  const reach = anybody === false ? 'nobody' : 'noPhone';
  return (
    <>
      {erasesAt && (
        <div role="alert" className="border-l-2 border-danger pl-3 text-body text-ink">
          <p className="font-medium">{t('care.erases', { date: formatDateTime(i18n.language, erasesAt) })}</p>
          <Link
            to={`${ROUTES.nuke}?tab=countdown`}
            className="underline underline-offset-4 focus-visible:outline-focus"
          >
            {t('care.erasesAction')}
          </Link>
        </div>
      )}
      {disk && (
        <div
          role="alert"
          className={cn(
            'border-l-2 pl-3 text-body text-ink',
            disk.level === 'full' ? 'border-danger' : 'border-warning'
          )}
        >
          <p className="font-medium">
            {t(`care.${disk.level}`)}{' '}
            {t('care.room', {
              free: roomOf(disk.free_bytes, i18n.language),
              total: roomOf(disk.total_bytes, i18n.language)
            })}
          </p>
          <p className="max-w-[70ch] text-ink-muted">{t('care.diskBody')}</p>
        </div>
      )}
      {stop && (
        <div className="border-l-2 border-line pl-3 text-body text-ink">
          <p>
            {t(stop.seen_by ? 'care.wasAway' : 'care.wasOff', {
              name: stop.seen_by,
              from: formatDateTime(i18n.language, stop.stopped_at),
              to: formatDateTime(i18n.language, stop.back_at)
            })}
          </p>
          {watch === null && (
            <Link to={ROUTES.settings} className="underline underline-offset-4 focus-visible:outline-focus">
              {t('care.watchAction')}
            </Link>
          )}
        </div>
      )}
      {watch?.ended && (
        <div className="border-l-2 border-warning pl-3 text-body text-ink">
          <p className="font-medium">{t('care.watchEnded', { name: watch.name })}</p>
          <Link to={ROUTES.settings} className="underline underline-offset-4 focus-visible:outline-focus">
            {t('care.watchAgain')}
          </Link>
        </div>
      )}
      {(anybody === false || phone === false) && (
        <div className={cn('border-l-2 pl-3 text-body text-ink', anybody ? 'border-line' : 'border-warning')}>
          <p className="font-medium">
            {t(`care.${reach}`)} <Hint about={t(`care.${reach}`)}>{t(`care.${reach}Body`)}</Hint>
          </p>
          <AlertsHere />
        </div>
      )}
    </>
  );
}
