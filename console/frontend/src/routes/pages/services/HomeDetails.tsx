import { TriangleAlert, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useChangeCarrier } from '../../../services/queries/services';
import { CodeText, IconButton } from '../../../ui';
import { Refusal } from './Refusal';
import { mappedAddress, readable, type Home } from './homeModel';

/** On the card of a whole network: where its addresses are, what has a name, and which devices carry it. */
export function HomeDetails({ home, mayDecide }: { home: Home; mayDecide: boolean }) {
  const { t } = useTranslation('services');
  const change = useChangeCarrier();
  const carriers = home.carriers ?? [];
  const things = home.lan_names ?? [];
  return (
    <div className="mt-2 space-y-3">
      <p className="text-body text-content">{t('home.where', readable(home.lan_network, home.mapped_network))}</p>
      {things.length > 0 && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-body">
          {things.map((thing) => (
            <div key={thing.name} className="contents">
              <dt className="break-all text-content">{thing.name}</dt>
              <dd>
                <CodeText>{mappedAddress(home, thing.host)}</CodeText>
              </dd>
            </div>
          ))}
        </dl>
      )}
      <ul className="space-y-1">
        {carriers.map((carrier) => {
          const trouble = !carrier.offers
            ? 'notOffered'
            : !carrier.online
              ? 'offline'
              : !carrier.beside
                ? 'elsewhere'
                : null;
          return (
            <li key={carrier.node_id} className="flex items-center justify-between gap-3 text-caption">
              <span className={trouble ? 'flex items-start gap-1.5 text-warning' : 'text-ink-muted'}>
                {trouble && <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                {t(`home.carrier.${trouble ?? (carrier.active ? 'active' : 'ready')}`, { device: carrier.name })}
              </span>
              {mayDecide && carriers.length > 1 && (
                <IconButton
                  icon={X}
                  size="sm"
                  label={t('home.leave', { device: carrier.name, name: home.name })}
                  disabled={change.isPending}
                  onClick={() => change.mutate({ service: home.id, node: carrier.node_id, add: false })}
                />
              )}
            </li>
          );
        })}
      </ul>
      <Refusal error={change.error} />
    </div>
  );
}
