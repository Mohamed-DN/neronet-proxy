import { House } from '../../../ui/icons';
import { useTranslation } from 'react-i18next';

import type { NetworkService } from '../../../services/queries/services';
import type { MeshNode } from '../../../services/types';
import { Button, Card, CardHeader } from '../../../ui';
import { deviceName } from '../acl/ruleModel';
import { offersOf, type Offer } from './homeModel';

export interface HomeNetworksProps {
  nodes: readonly MeshNode[];
  services: readonly NetworkService[];
  onOpen: (offer: Offer) => void;
}

/** For each device that agreed to it: only the device, or the whole network it is in as well (ADR 0061). */
export function HomeNetworks({ nodes, services, onOpen }: HomeNetworksProps) {
  const { t } = useTranslation('services');
  const offers = offersOf(nodes, services);
  return (
    <Card data-testid="home-networks">
      <CardHeader
        as="h2"
        title={t('home.title')}
        hint={t(offers.length > 0 ? 'home.body' : 'home.none')}
        description={offers.length > 0 ? undefined : t('home.noneYet')}
      />
      {offers.length > 0 && (
        <ul className="divide-y divide-border-subtle">
          {offers.map((offer) => (
            <li
              key={`${offer.node.id} ${offer.network}`}
              className="flex flex-wrap items-center justify-between gap-3 py-3"
            >
              <div className="min-w-0">
                <p className="break-words text-body font-medium text-content">{deviceName(offer.node)}</p>
                <p className="text-caption text-ink-muted">
                  {offer.home
                    ? t('home.isOpen', { network: offer.network, name: offer.home.name })
                    : t('home.isClosed', { network: offer.network })}
                </p>
              </div>
              {!offer.home && (
                <Button
                  icon={House}
                  onClick={() => onOpen(offer)}
                  aria-label={t('home.openNamed', { device: deviceName(offer.node), network: offer.network })}
                >
                  {t('home.openWhole')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
