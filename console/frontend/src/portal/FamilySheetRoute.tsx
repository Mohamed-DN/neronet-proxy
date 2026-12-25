import type { ReactNode } from 'react';
import { ArrowLeft, Printer } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useAuth } from '../context/AuthContext';
import { ROUTES } from '../routes/paths';
import { useMyServices, type MyService } from '../services/queries/services';
import { useSharedAccount } from '../services/queries/sharedSignIn';
import { useMySpaces } from '../services/queries/spaces';
import { spaceAddress } from '../services/spaceWords';
import { Button } from '../ui/Button';
import { PageHeader } from '../ui/PageHeader';
import { ErrorState, Skeleton } from '../ui/States';
import { addressOf, pageOf } from './serviceAddress';

interface Line {
  id: string;
  name: string;
  addresses: string[];
}

const LOST = ['enter', 'remove', 'renew', 'back'] as const;
/** A sheet lives on a fridge door for years: names stay, an address in numbers would not, and says nothing to anybody. */
const isNamed = (host: string) => /[a-z]/i.test(host) && !host.includes(':');

function linesOf(service: MyService): Line[] {
  if (!service.granted || service.for_spaces?.length) return [];
  if (service.home) {
    return service.home.things
      .filter((thing) => isNamed(thing.host))
      .map((thing) => ({ id: `${service.id}/${thing.name}`, name: thing.name, addresses: [thing.host] }));
  }
  if (!isNamed(service.host)) return [{ id: service.id, name: service.name, addresses: [] }];
  const page = pageOf(service);
  const addresses = page ? [page] : [...new Set([addressOf(service, null), addressOf(service, 'windows')])];
  return [{ id: service.id, name: service.name, addresses }];
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="break-inside-avoid space-y-2 border-t border-on-signal pt-3">
      <h2 className="text-title font-bold">{title}</h2>
      {children}
    </section>
  );
}

/** Two lines to fill in by hand: the console does not know whom this person would really call. */
function Person({ label, name, phone }: { label: string; name: string; phone: string }) {
  return (
    <div className="space-y-4">
      <p>{label}</p>
      <div className="flex gap-6">
        {[name, phone].map((what) => (
          <p key={what} className="flex-1 border-b border-on-signal pb-1 text-caption">
            {what}
          </p>
        ))}
      </div>
    </div>
  );
}

/**
 * One page of paper for somebody who will not open the console the day it matters: what opens, what to do with a lost
 * phone, whom to call. It holds nothing that lets anybody in, because it hangs where everybody can read it.
 */
export default function FamilySheetRoute() {
  const { t } = useTranslation(['sheet', 'ui']);
  const { user } = useAuth();
  const services = useMyServices();
  const spaces = useMySpaces();
  const shared = useSharedAccount();
  const failed = services.isError ? services : spaces.isError ? spaces : null;

  const lines = [
    ...(services.data ?? []).flatMap(linesOf),
    ...(spaces.data?.spaces ?? [])
      .filter((space) => space.status === 'open' && space.host && isNamed(space.host))
      .map((space) => ({
        id: space.id,
        name: t('space', { name: space.name }),
        addresses: [spaceAddress(space, null), spaceAddress(space, 'windows')]
      }))
  ];

  return (
    <>
      <div className="print:hidden">
        <Link
          to={ROUTES.me}
          className="mb-4 inline-flex min-h-11 items-center gap-2 text-body text-muted focus-visible:outline-focus"
        >
          <ArrowLeft aria-hidden="true" className="h-4 w-4" />
          {t('back')}
        </Link>
        <PageHeader title={t('title')} description={t('description')} className="mb-7" />
      </div>
      {failed ? (
        <ErrorState title={t('failed')} error={failed.error} onRetry={() => void failed.refetch()} />
      ) : services.isPending || spaces.isPending || shared.isPending ? (
        <Skeleton lines={8} />
      ) : (
        <>
          <article className="space-y-5 rounded-card bg-paper p-6 text-body text-on-signal print:p-0">
            <header>
              <p className="text-display font-bold">{t('heading')}</p>
              <p>{t('who', { name: user?.username ?? '', host: window.location.host })}</p>
            </header>

            <Part title={t('open.title')}>
              <p>{t('open.body')}</p>
              {lines.length === 0 ? (
                <p>{t('open.none')}</p>
              ) : (
                <ul className="space-y-2">
                  {lines.map((line) => (
                    <li key={line.id} className="break-inside-avoid">
                      <span className="block font-medium">{line.name}</span>
                      {line.addresses.map((address, i) => (
                        <span key={address} className="block break-all font-mono text-caption">
                          {i === 0 ? address : t('open.windows', { address })}
                        </span>
                      ))}
                    </li>
                  ))}
                </ul>
              )}
            </Part>

            <Part title={t('lost.title')}>
              <ol className="list-decimal space-y-1 ps-5">
                {LOST.map((step) => (
                  <li key={step}>{t(`lost.${step}`, { host: window.location.host })}</li>
                ))}
              </ol>
              {shared.data?.connected && <p>{t('lost.neroid')}</p>}
              <p>{t('lost.cannot')}</p>
            </Part>

            <Part title={t('call.title')}>
              <Person label={t('call.first')} name={t('call.name')} phone={t('call.phone')} />
              <Person label={t('call.second')} name={t('call.name')} phone={t('call.phone')} />
            </Part>

            <p className="border-t border-on-signal pt-3 text-caption">{t('secrets')}</p>
          </article>
          <Button
            variant="primary"
            size="lg"
            className="mt-6 print:hidden"
            icon={Printer}
            onClick={() => window.print()}
          >
            {t('print')}
          </Button>
        </>
      )}
    </>
  );
}
