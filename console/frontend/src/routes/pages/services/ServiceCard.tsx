import { Link2, Pencil, Trash2, TriangleAlert, UserPlus, X } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { formatDateTime } from '../../../i18n/format';
import { hoursWords } from '../../../i18n/hours';
import type { NetworkService, ServiceAccess } from '../../../services/queries/services';
import { Badge, Button, Card, CardHeader, CodeText, IconButton } from '../../../ui';
import { HomeDetails } from './HomeDetails';
import { isHome } from './homeModel';
import { PageState } from './PageState';
import { SameAddress } from './SameAddress';
import { Hint } from '../../../ui/Hint';

export const accessName = (t: TFunction<'services'>, access: ServiceAccess): string =>
  access.subject === 'everyone'
    ? t('access.everyone')
    : access.subject === 'group'
      ? t('access.group', { name: access.group_name })
      : ((access.username ?? access.device_name) as string);

/** Why somebody on the list still does not get in, or null when at least one device of theirs does. */
function troubleOf(t: TFunction<'services'>, access: ServiceAccess): string | null {
  if (access.devices_open > 0) return null;
  if (access.devices === 0) {
    return t(
      access.subject === 'group'
        ? 'trouble.emptyGroup'
        : access.subject === 'user'
          ? 'trouble.noDevice'
          : 'trouble.noOther'
    );
  }
  if (access.outside_hours) return null;
  if (access.kept_out_by_rule) {
    return access.kept_out_by_rule.description
      ? t('trouble.namedRule', { rule: access.kept_out_by_rule.description })
      : t('trouble.rule');
  }
  if (access.outdated?.length) return t('trouble.outdated', { devices: access.outdated.join(', ') });
  return t(access.other_subnet ? 'trouble.subnet' : 'trouble.blocked');
}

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

/** One service: what it is, where it runs, and everybody who may use it. */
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
  const { t, i18n } = useTranslation(['services', 'links']);
  return (
    <Card data-testid={`service-${service.id}`}>
      <CardHeader
        as="h2"
        title={service.name}
        description={service.description || undefined}
        actions={
          mayDecide && (
            <>
              <IconButton icon={Pencil} label={t('card.edit', { name: service.name })} size="sm" onClick={onEdit} />
              <IconButton
                icon={Trash2}
                label={t('card.remove', { name: service.name })}
                variant="danger"
                size="sm"
                onClick={onRemove}
              />
            </>
          )
        }
      />
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-muted">
        <Badge>{t(`kind.${service.kind}`)}</Badge>
        {!isHome(service) && (
          <>
            <span>
              {service.lan_host
                ? t('card.behind', { device: service.device_name, address: `${service.lan_host}:${service.lan_port}` })
                : t('card.on', { device: service.device_name })}
            </span>
            {service.host && (
              <CodeText copyable>{service.page?.open ? `https://${service.host}` : service.host}</CodeText>
            )}
            <CodeText>{`${service.address ?? '?'}:${service.port}${service.protocol === 'UDP' ? '/udp' : ''}`}</CodeText>
          </>
        )}
        {service.requestable && <span>{t('card.requestable')}</span>}
      </p>
      {isHome(service) && <HomeDetails home={service} mayDecide={mayDecide} />}
      {service.lan_state === 'no_answer' && service.wake === 'ready' && (
        <p className="mt-2 text-body text-ink-muted">
          {t('card.asleep')} <Hint about={t('card.asleep')}>{t('card.sleeps')}</Hint>
        </p>
      )}
      {(service.wake === 'unknown' || service.wake === 'unable') && (
        <p className="mt-2 flex items-center gap-2 text-body text-warning">
          <TriangleAlert aria-hidden="true" className="h-4 w-4 shrink-0" />
          {t(`card.wake.${service.wake}`, { device: service.device_name })}
        </p>
      )}
      {service.lan_state &&
        service.lan_state !== 'answers' &&
        !(service.lan_state === 'no_answer' && service.wake === 'ready') && (
          <p className="mt-2 flex items-center gap-2 text-body text-warning">
            <TriangleAlert aria-hidden="true" className="h-4 w-4 shrink-0" />
            {t(`card.lan.${service.lan_state}`, { device: service.device_name })}
          </p>
        )}
      {service.home_address && <SameAddress service={service} />}
      {service.home_address && Boolean(service.home_address_waits?.length) && (
        <p className="mt-2 flex items-center gap-2 text-body text-warning">
          <TriangleAlert aria-hidden="true" className="h-4 w-4 shrink-0" />
          {t('card.sameAddressWaits', { devices: service.home_address_waits?.join(', ') })}
        </p>
      )}
      {service.sign_again && (
        <p className="mt-2 flex items-center gap-2 text-body text-warning">
          <TriangleAlert aria-hidden="true" className="h-4 w-4 shrink-0" />
          {service.sign_again.waits.length > 0
            ? t('card.signAfterUpdate', { devices: service.sign_again.waits.join(', ') })
            : t('card.signAgain')}
        </p>
      )}
      <PageState service={service} mayDecide={mayDecide} />
      {service.device_blocked && (
        <p className="mt-2 flex items-center gap-2 text-body text-danger">
          <TriangleAlert aria-hidden="true" className="h-4 w-4 shrink-0" />
          {t('card.deviceBlocked')}
        </p>
      )}

      <h3 className="mt-4 text-label font-medium text-content">{t('card.who')}</h3>
      {service.access.length === 0 ? (
        <p className="py-2 text-body text-ink-muted">{t('card.nobody')}</p>
      ) : (
        <ul className="divide-y divide-border-subtle">
          {service.access.map((access) => {
            const name = accessName(t, access);
            const trouble = service.device_blocked ? null : troubleOf(t, access);
            return (
              <li key={access.id} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <p className="break-words text-body text-content">
                    {name}
                    <span className="ml-2 text-caption text-ink-muted">
                      {access.expires_at
                        ? t('card.until', { when: formatDateTime(i18n.language, access.expires_at) })
                        : t('card.noEnd')}
                    </span>
                  </p>
                  {access.hours && (
                    <p className="flex flex-wrap items-center gap-2 text-caption text-ink-muted">
                      {hoursWords(i18n.language, access.hours)}
                      {access.outside_hours && <Badge>{t('hours.closed')}</Badge>}
                    </p>
                  )}
                  {trouble && (
                    <p className="mt-0.5 flex items-start gap-1.5 text-caption text-warning">
                      <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      {trouble}
                      {access.devices === 0 && access.subject === 'user' && (
                        <Hint about={trouble} className="-my-0.5">
                          {t('trouble.noDeviceBody')}
                        </Hint>
                      )}
                    </p>
                  )}
                </div>
                {mayDecide && (
                  <IconButton
                    icon={X}
                    label={t('card.withdraw', { who: name, name: service.name })}
                    size="sm"
                    onClick={() => onWithdraw(access)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {mayDecide && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" icon={UserPlus} onClick={onGive}>
            {t('access.give')}
            <span className="sr-only">: {service.name}</span>
          </Button>
          {onLink && service.page?.open && (
            <Button size="sm" icon={Link2} onClick={onLink}>
              {t('make', { ns: 'links' })}
              <span className="sr-only">: {service.name}</span>
            </Button>
          )}
        </div>
      )}
      {links}
    </Card>
  );
}
