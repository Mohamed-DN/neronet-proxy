import { useId, useState } from 'react';
import { Copy, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { because } from '../services/because';
import { formatDateTime } from '../i18n/format';
import { hoursWords } from '../i18n/hours';
import { readable } from '../routes/pages/services/homeModel';
import { LENGTHS, LENGTH_KEYS, refusalText, type Length } from '../routes/pages/services/serviceModel';
import { mayDecideAccess } from '../services/roles';
import { useAskOpen, useMyOpenRequest, useTakeBackOpen } from '../services/queries/openRequests';
import { useAskForService, useMyServices, useTakeBackService, type MyService } from '../services/queries/services';
import { Button } from '../ui/Button';
import { CodeText } from '../ui/CodeText';
import { cn } from '../ui/cn';
import { Dialog } from '../ui/Dialog';
import { FormField } from '../ui/FormField';
import { Input } from '../ui/Input';
import { RowList } from '../ui/RowList';
import { Select } from '../ui/Select';
import { useToast } from '../ui/Toast';
import { detectPlatform } from './platform';
import { HowToOpen } from './HowToOpen';
import NotOpening from './NotOpening';
import { addressOf, pageOf } from './serviceAddress';
import { Hint, WithHint } from '../ui/Hint';

const OPEN_LINK =
  'inline-flex h-11 items-center justify-center gap-2 rounded-control border border-border-strong bg-surface-raised px-4 text-body font-medium text-content hover:bg-surface-hover focus-visible:outline-focus';

type GrantedService = Extract<MyService, { granted: true }>;

/** A whole home (ADR 0061): there is no one address to open, but a way to write all of them. */
function GrantedHome({ service, home }: { service: GrantedService; home: NonNullable<GrantedService['home']> }) {
  const { t } = useTranslation('services');
  return (
    <div className="min-w-0">
      <Heading service={service} />
      <Where service={service} />
      {service.available ? (
        <>
          <p className="mt-1 text-body text-content">{t('mine.home', readable(home.network, home.mapped))}</p>
          {home.things.length > 0 && (
            <ul className="mt-2 space-y-2">
              {home.things.map((thing) => (
                <li key={thing.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body">
                  <CodeText copyable>{thing.host}</CodeText>
                  <CodeText copyable>{thing.address}</CodeText>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <Unavailable service={service} />
      )}
    </div>
  );
}

/** Closed only because of the time: nothing is wrong, so it says when it opens. */
const rests = (service: GrantedService) => !service.available && service.reason === 'hours';

function Where({ service }: { service: GrantedService }) {
  const { t, i18n } = useTranslation('services');
  return (
    <div className="mt-1 text-caption text-muted">
      {t(service.home ? 'home.carrier.active' : 'mine.on', { device: service.device_name })}
      {service.expires_at && ` · ${t('mine.until', { when: formatDateTime(i18n.language, service.expires_at) })}`}
      {service.hours && (service.available || rests(service)) && (
        <p className={cn(!service.available && 'mt-1 text-body font-medium text-content')}>
          {t('mine.opens', { when: hoursWords(i18n.language, service.hours) })}
        </p>
      )}
    </div>
  );
}

function Unavailable({ service }: { service: GrantedService }) {
  const { t } = useTranslation('services');
  if (rests(service)) return null;
  return (
    <p className="mt-1 flex items-center gap-1 text-caption text-warning">
      {t(service.needs_device ? 'mine.needsDevice' : 'mine.unavailable')}
      <Hint about={t(service.needs_device ? 'mine.needsDevice' : 'mine.unavailable')}>
        {t(service.needs_device ? 'mine.needsDeviceBody' : 'mine.unavailableBody')}
      </Hint>
    </p>
  );
}

function Granted({ service }: { service: GrantedService }) {
  const { t } = useTranslation(['services', 'ui', 'spaces']);
  const { notify } = useToast();
  const page = pageOf(service);
  const [open, setOpen] = useState(false);
  const [stuck, setStuck] = useState(false);
  const files = service.kind === 'files_smb' && service.port === 445;
  const address = page ?? addressOf(service, detectPlatform());

  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      notify(t('mine.copied'), { tone: 'success' });
    } catch {
      notify(t('code.copyFailed', { ns: 'ui' }), { tone: 'danger' });
    }
  }

  return (
    <>
      <div className="min-w-0">
        <Heading service={service} />
        <Where service={service} />
        {service.available ? (
          <>
            <p className="mt-1 min-w-0 break-all">
              <CodeText>{address}</CodeText>
              {service.wakes && !page && <Hint about={service.name}>{t('mine.wakes')}</Hint>}
            </p>
          </>
        ) : (
          <Unavailable service={service} />
        )}
        {!rests(service) && (
          <Button
            variant="ghost"
            className="-ml-3 mt-1"
            onClick={() => setStuck(true)}
            aria-label={t('check.askNamed', { name: service.name })}
          >
            {t('check.ask')}
          </Button>
        )}
        {stuck && <NotOpening service={service} onClose={() => setStuck(false)} />}
      </div>
      {service.available &&
        (page ? (
          <a
            href={page}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t('mine.openNamed', { name: service.name })}
            className={cn(OPEN_LINK, 'shrink-0')}
          >
            <ExternalLink aria-hidden="true" className="h-4 w-4" />
            {t('mine.open')}
          </a>
        ) : files ? (
          <Button
            size="lg"
            className="shrink-0"
            onClick={() => setOpen(true)}
            aria-label={t('open.title', { ns: 'spaces', name: service.name })}
          >
            {t('mine.open')}
          </Button>
        ) : (
          <Button
            size="lg"
            icon={Copy}
            className="shrink-0"
            onClick={() => void copy()}
            aria-label={t('mine.copyNamed', { name: service.name })}
          >
            {t('mine.copy')}
          </Button>
        ))}
      {open && (
        <Dialog
          open
          onOpenChange={setOpen}
          title={t('open.title', { ns: 'spaces', name: service.name })}
          footer={
            <Button variant="ghost" onClick={() => setOpen(false)}>
              {t('close', { ns: 'spaces' })}
            </Button>
          }
        >
          <HowToOpen addressFor={(platform) => addressOf(service, platform)}>
            <p className="text-body text-content">{t('mine.filesPassword')}</p>
          </HowToOpen>
        </Dialog>
      )}
    </>
  );
}

function Heading({ service }: { service: MyService }) {
  return (
    <>
      <p className="break-words text-body font-medium text-content">{service.name}</p>
      {service.description && <p className="break-words text-body text-muted">{service.description}</p>}
    </>
  );
}

type OtherService = Extract<MyService, { granted: false }>;

function AskDialog({ service, onClose }: { service: OtherService; onClose: () => void }) {
  const { t } = useTranslation(['services', 'ui']);
  const { notify } = useToast();
  const formId = useId();
  const ask = useAskForService();
  const [length, setLength] = useState<Length>('day');
  const [reason, setReason] = useState('');
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !ask.isPending && onClose()}
      title={t('mine.askTitle', { name: service.name })}
      description={service.at_once ? t('mine.atOnce') : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={ask.isPending}>
            {t('form.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={ask.isPending}>
            {t(service.at_once ? 'mine.enter' : 'mine.send')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ask.isPending) return;
          ask.mutate(
            { service: service.id, minutes: LENGTHS[length], reason: reason.trim() },
            {
              onSuccess: () => {
                onClose();
                // An administrator sees the row turn into the service itself.
                if (!service.at_once) notify(t('mine.sent'), { tone: 'success' });
              }
            }
          );
        }}
      >
        <FormField label={t('mine.askLength')} required>
          <Select
            value={length}
            onValueChange={(next) => next && setLength(next as Length)}
            options={LENGTH_KEYS.map((key) => ({ value: key, label: t(`length.${key}`) }))}
          />
        </FormField>
        {!service.at_once && (
          <FormField label={t('mine.askReason')}>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
          </FormField>
        )}
        {ask.error && (
          <p role="alert" className="text-body text-danger">
            {refusalText(t, ask.error)}
          </p>
        )}
      </form>
    </Dialog>
  );
}

/** For what is not in the list. It says nothing of whether the network has it. */
function AskOtherDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('services');
  const { notify } = useToast();
  const formId = useId();
  const ask = useAskOpen();
  const [wanted, setWanted] = useState('');
  const [reason, setReason] = useState('');
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !ask.isPending && onClose()}
      title={t('mine.askOtherTitle')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={ask.isPending}>
            {t('form.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={ask.isPending} disabled={!wanted.trim()}>
            {t('mine.send')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ask.isPending || !wanted.trim()) return;
          ask.mutate(
            { wanted: wanted.trim(), reason: reason.trim() },
            {
              onSuccess: () => {
                onClose();
                notify(t('mine.sent'), { tone: 'success' });
              }
            }
          );
        }}
      >
        <FormField label={t('mine.askOtherWhat')} required>
          <Input
            value={wanted}
            onChange={(e) => setWanted(e.target.value)}
            placeholder={t('mine.askOtherExample')}
            maxLength={100}
          />
        </FormField>
        <FormField label={t('mine.askReason')}>
          <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
        </FormField>
        {ask.error && (
          <p role="alert" className="text-body text-danger">
            {refusalText(t, ask.error)}
          </p>
        )}
      </form>
    </Dialog>
  );
}

/** What the person may open on other people's devices, and what they may ask for (ADR 0053). */
export default function MyServices() {
  const { t } = useTranslation('services');
  const services = useMyServices();
  const takeBack = useTakeBackService();
  // Whoever gives the accesses has nobody to ask.
  const asks = !mayDecideAccess(useAuth().user);
  const other = useMyOpenRequest(asks).data;
  const takeBackOther = useTakeBackOpen();
  const [askingOther, setAskingOther] = useState(false);
  const [asking, setAsking] = useState<OtherService | null>(null);

  // What came with a space is opened from the space.
  const list = services.data?.filter((service) => !(service.granted && service.for_spaces)) ?? [];
  if (services.isPending || (!services.isError && list.length === 0 && !asks)) return null;

  return (
    <section aria-labelledby="my-services" className="mt-10 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <WithHint about={t('mine.title')} hint={t('mine.titleHint')}>
          <h2 id="my-services" className="text-heading font-semibold text-content">
            {t('mine.title')}
          </h2>
        </WithHint>
        {asks && other?.status !== 'pending' && (
          <Button onClick={() => setAskingOther(true)}>{t('mine.askOther')}</Button>
        )}
      </div>
      {other && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border-subtle px-5 py-4">
          <div className="min-w-0">
            <p className="break-words text-body font-medium text-content">{other.wanted}</p>
            <p className="mt-1 text-caption text-muted">
              {t(other.status === 'pending' ? 'mine.asked' : 'mine.refusedOf')}
            </p>
          </div>
          {other.status === 'pending' && (
            <Button disabled={takeBackOther.isPending} onClick={() => takeBackOther.mutate(undefined)}>
              {t('mine.takeBack')}
            </Button>
          )}
        </div>
      )}
      {services.isError ? (
        <p className="flex flex-wrap items-center gap-3 text-body text-muted">
          {because(t('mine.failed'), services.error)}
          <Button onClick={() => void services.refetch()}>{t('mine.retry')}</Button>
        </p>
      ) : list.length === 0 ? (
        <p className="text-body text-muted">{t('mine.none')}</p>
      ) : (
        <RowList label={t('mine.title')}>
          {list.map((service) => (
            <li
              key={service.id}
              className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
            >
              {service.granted && service.home ? (
                <GrantedHome service={service} home={service.home} />
              ) : service.granted ? (
                <Granted service={service} />
              ) : (
                <>
                  <div className="min-w-0" id={`of-${service.id}`}>
                    <Heading service={service} />
                    {(service.asked || service.refused) && (
                      <p className="mt-1 text-caption text-muted">{t(service.asked ? 'mine.asked' : 'mine.refused')}</p>
                    )}
                  </div>
                  <Button
                    size="lg"
                    className="shrink-0"
                    disabled={takeBack.isPending}
                    onClick={() => (service.asked ? takeBack.mutate(service.id) : setAsking(service))}
                    aria-label={service.asked ? undefined : t('mine.askNamed', { name: service.name })}
                    aria-describedby={service.asked ? `of-${service.id}` : undefined}
                  >
                    {t(service.asked ? 'mine.takeBack' : 'mine.ask')}
                  </Button>
                </>
              )}
            </li>
          ))}
        </RowList>
      )}
      {(takeBack.error ?? takeBackOther.error) && (
        <p role="alert" className="text-body text-danger">
          {refusalText(t, takeBack.error ?? takeBackOther.error)}
        </p>
      )}
      {askingOther && <AskOtherDialog onClose={() => setAskingOther(false)} />}
      {asking && <AskDialog service={asking} onClose={() => setAsking(null)} />}
    </section>
  );
}
