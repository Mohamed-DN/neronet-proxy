import { useState } from 'react';
import { Link2, Pencil, Trash2, TriangleAlert, UserPlus, X } from '../../../ui/icons';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { formatDateTime } from '../../../i18n/format';
import { hoursWords } from '../../../i18n/hours';
import type { NetworkService, ServiceAccess } from '../../../services/queries/services';
import { Badge, Button, CodeText, IconButton, cn } from '../../../ui';
import { HomeDetails } from './HomeDetails';
import { isHome } from './homeModel';
import { PageState } from './PageState';
import { SameAddress } from './SameAddress';
import { troubleOf } from './accessTrouble';
import { Hint } from '../../../ui/Hint';

export const accessName = (t: TFunction<'services'>, access: ServiceAccess): string =>
  access.subject === 'everyone'
    ? t('access.everyone')
    : access.subject === 'group'
      ? t('access.group', { name: access.group_name })
      : ((access.username ?? access.device_name) as string);

export interface ServiceCardProps {
  service: NetworkService;
  mayDecide: boolean;
  onGive: () => void;
  onEdit: () => void;
  onRemove: () => void;
  onWithdraw: (access: ServiceAccess) => void;
  /** Opens the page to somebody with a link; absent where that is not this person's, or not known to the server. */
  onLink?: () => void;
  /** The links that run (ADR 0092). */
  links?: React.ReactNode;
}

/** So many people are on the row; the others come when asked for, but whoever cannot get in is always there. */
const FEW = 3;

/** The same columns in every row and in the heads above them. */
export const SERVICE_COLUMNS =
  'xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1.5fr)_minmax(0,1.3fr)_15.5rem] xl:gap-x-6 grid gap-y-3';

/** Who may use it, until when, and what keeps somebody out. */
function Who({ service, mayDecide, onWithdraw }: Pick<ServiceCardProps, 'service' | 'mayDecide' | 'onWithdraw'>) {
  const { t, i18n } = useTranslation('services');
  const [all, setAll] = useState(false);
  const people = service.access.map((access) => ({
    access,
    name: accessName(t, access),
    trouble: service.device_blocked ? null : troubleOf(t, access)
  }));
  const shown = all || people.length <= FEW + 1 ? people : people.filter((p, i) => i < FEW || p.trouble);
  return (
    <div className="min-w-0">
      <h3 className="text-label font-medium text-content xl:sr-only">{t('card.who')}</h3>
      {people.length === 0 ? (
        <p className="text-body text-content">{t('card.nobody')}</p>
      ) : (
        <ul>
          {shown.map(({ access, name, trouble }) => (
            <li key={access.id} className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="flex flex-wrap items-center gap-x-2 text-caption text-ink-muted">
                  <span className="min-w-0 break-words text-body text-content">{name}</span>
                  <span>
                    {access.expires_at
                      ? t('card.until', { when: formatDateTime(i18n.language, access.expires_at) })
                      : t('card.noEnd')}
                  </span>
                  {trouble && (
                    <span className="flex items-start gap-1.5 text-warning">
                      <TriangleAlert aria-hidden="true" className="symbol-line" />
                      {trouble}
                      {access.devices === 0 && access.subject === 'user' && (
                        <Hint about={trouble} className="-my-0.5">
                          {t('trouble.noDeviceBody')}
                        </Hint>
                      )}
                    </span>
                  )}
                </p>
                {access.hours && (
                  <p className="flex flex-wrap items-center gap-2 text-caption text-ink-muted">
                    {hoursWords(i18n.language, access.hours)}
                    {access.outside_hours && <Badge>{t('hours.closed')}</Badge>}
                  </p>
                )}
              </div>
              {mayDecide && (
                <IconButton
                  icon={X}
                  label={t('card.withdraw', { who: name, name: service.name })}
                  size="sm"
                  className="xl:-my-0.5"
                  onClick={() => onWithdraw(access)}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {(all || shown.length < people.length) && (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll(!all)}
          className="rounded-control text-caption text-ink underline underline-offset-4 focus-visible:outline-focus max-xl:min-h-11"
        >
          {all ? t('card.fewer') : t('card.all', { count: people.length })}
        </button>
      )}
      {service.requestable && <p className="text-caption text-ink-muted">{t('card.requestable')}</p>}
    </div>
  );
}

/** One service on one row: what it is, where it runs, and who may use it; under it only what is not as it should be. */
export function ServiceCard({
  service,
  mayDecide,
  onGive,
  onEdit,
  onRemove,
  onWithdraw,
  onLink,
  links
}: ServiceCardProps) {
  const { t } = useTranslation(['services', 'links']);
  const home = isHome(service);
  return (
    <li data-testid={`service-${service.id}`} className={cn(SERVICE_COLUMNS, 'items-start py-3 max-xl:py-5')}>
      <div className="min-w-0">
        <h2 className="break-words text-lead font-bold text-content">{service.name}</h2>
        {service.description && <p className="break-words text-body text-content">{service.description}</p>}
        <p className="text-caption text-ink-muted">
          {[
            t(`kind.${service.kind}`),
            !home &&
              (service.lan_host
                ? t('card.behind', { device: service.device_name, address: `${service.lan_host}:${service.lan_port}` })
                : t('card.on', { device: service.device_name }))
          ]
            .filter(Boolean)
            .join(', ')}
        </p>
      </div>
      <div className="min-w-0">
        {home ? (
          <HomeDetails home={service} mayDecide={mayDecide} />
        ) : (
          <>
            {service.host && (
              <CodeText copyable>{service.page?.open ? `https://${service.host}` : service.host}</CodeText>
            )}
            <p className="font-mono text-caption text-ink-muted">
              {`${service.address ?? '?'}:${service.port}${service.protocol === 'UDP' ? '/udp' : ''}`}
            </p>
          </>
        )}
      </div>
      <Who service={service} mayDecide={mayDecide} onWithdraw={onWithdraw} />
      {mayDecide && (
        <div className="flex flex-wrap items-center gap-x-1 gap-y-2 xl:justify-end">
          <Button size="sm" icon={UserPlus} onClick={onGive}>
            {t('access.give')}
            <span className="sr-only">: {service.name}</span>
          </Button>
          <IconButton
            icon={Pencil}
            label={t('card.edit', { name: service.name })}
            size="sm"
            className="ml-1"
            onClick={onEdit}
          />
          <IconButton
            icon={Trash2}
            label={t('card.remove', { name: service.name })}
            variant="danger"
            size="sm"
            onClick={onRemove}
          />
          {onLink && service.page?.open && (
            <Button size="sm" icon={Link2} onClick={onLink}>
              {t('make', { ns: 'links' })}
              <span className="sr-only">: {service.name}</span>
            </Button>
          )}
        </div>
      )}
      {/* Empty while all is well: then the row has no second part. */}
      <div className="col-span-full empty:hidden [&>:first-child]:mt-0">
        {service.lan_state === 'no_answer' && service.wake === 'ready' && (
          <p className="mt-2 text-body text-ink-muted">
            {t('card.asleep')} <Hint about={t('card.asleep')}>{t('card.sleeps')}</Hint>
          </p>
        )}
        {(service.wake === 'unknown' || service.wake === 'unable') && (
          <p className="mt-2 flex items-center gap-2 text-body text-warning">
            <TriangleAlert aria-hidden="true" />
            {t(`card.wake.${service.wake}`, { device: service.device_name })}
          </p>
        )}
        {service.lan_state &&
          service.lan_state !== 'answers' &&
          !(service.lan_state === 'no_answer' && service.wake === 'ready') && (
            <p className="mt-2 flex items-center gap-2 text-body text-warning">
              <TriangleAlert aria-hidden="true" />
              {t(`card.lan.${service.lan_state}`, { device: service.device_name })}
            </p>
          )}
        {service.home_address && <SameAddress service={service} />}
        {service.home_address && Boolean(service.home_address_waits?.length) && (
          <p className="mt-2 flex items-center gap-2 text-body text-warning">
            <TriangleAlert aria-hidden="true" />
            {t('card.sameAddressWaits', { devices: service.home_address_waits?.join(', ') })}
          </p>
        )}
        {service.sign_again && (
          <p className="mt-2 flex items-center gap-2 text-body text-warning">
            <TriangleAlert aria-hidden="true" />
            {service.sign_again.waits.length > 0
              ? t('card.signAfterUpdate', { devices: service.sign_again.waits.join(', ') })
              : t('card.signAgain')}
          </p>
        )}
        <PageState service={service} mayDecide={mayDecide} />
        {service.device_blocked && (
          <p className="mt-2 flex items-center gap-2 text-body text-danger">
            <TriangleAlert aria-hidden="true" />
            {t('card.deviceBlocked')}
          </p>
        )}
        {links}
      </div>
    </li>
  );
}
