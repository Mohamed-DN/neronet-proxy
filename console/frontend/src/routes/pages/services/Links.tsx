import { useId, useRef, useState } from 'react';
import { AlertTriangle, Globe, Share2, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { QrCode } from '../../../devices/QrCode';
import { formatDateTime, formatRelativeTime } from '../../../i18n/format';
import { ApiError } from '../../../services/apiClient';
import { policyTestFailuresOf } from '../../../services/queries';
import {
  useChooseEntrance,
  useLinks,
  useMakeLink,
  useTakeBackLink,
  type Links,
  type NewLink,
  type PageLink
} from '../../../services/queries/links';
import type { NetworkService } from '../../../services/queries/services';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CodeText,
  ConfirmDialog,
  Dialog,
  ErrorState,
  ReloadFailed,
  FormField,
  OwnPasswordField,
  Select,
  Skeleton,
  isAboutPassword
} from '../../../ui';
import { Hint } from '../../../ui/Hint';
import { EndFields } from '../nodes/EndFields';
import { FIRST_END, minutesTo } from '../nodes/passModel';
import { Records } from './CertificatePart';
import { Refusal } from './Refusal';
import { ENTRANCE_CARD, nameIsKnown, placeOf, reasonText, refusalText, troubleOf } from './linkModel';
import { linkTo, makeLinkSecret } from './linkSecret';

function LinkRefusal({ error }: { error: unknown }) {
  const { t } = useTranslation(['links', 'portal']);
  if (!error || isAboutPassword(error)) return null;
  if (policyTestFailuresOf(error)) return <Refusal error={error} />;
  return (
    <p role="alert" className="text-body text-danger">
      {refusalText(t, error)}
    </p>
  );
}

const WARNING = 'rounded-control border border-warning/40 bg-warning-subtle p-3 text-body text-content';

/** What only this browser has now: the link. */
function Handover({ made, url, record }: { made: NewLink; url: string; record: boolean }) {
  const { t, i18n } = useTranslation('links');
  const links = useLinks();
  const [failed, setFailed] = useState(false);
  const { link, dns } = made;
  const name = link.service.name;
  return (
    <div className="space-y-5 text-body text-content">
      <p className="flex items-start gap-2 font-medium">
        <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        {t('once')}
      </p>
      <CodeText copyable>{url}</CodeText>
      {typeof navigator.share === 'function' && (
        <Button
          icon={Share2}
          // Closing the sheet of the phone is no failure, and the link stands above.
          onClick={() => void navigator.share({ title: name, url }).catch(() => undefined)}
        >
          {t('share')}
        </Button>
      )}
      <div className="flex justify-center [&_img]:h-auto [&_img]:max-w-full">
        {failed ? (
          <p role="alert" className="text-danger">
            {t('noCode')}
          </p>
        ) : (
          <QrCode value={url} label={t('code', { name })} size={232} onError={() => setFailed(true)} />
        )}
      </div>
      <p className="text-muted">{t('endsAt', { when: formatDateTime(i18n.language, link.ends_at) })}</p>
      {record && (
        <section className="space-y-3 border-t border-border-subtle pt-4">
          <h3 className="text-lead font-semibold">{t('record')}</h3>
          <p>
            {t('recordHow')} {t('recordPublic')}
          </p>
          <Records
            records={[
              {
                type: dns.type,
                name: dns.name,
                value: dns.value ?? t('recordValue', { device: links.data?.entrance?.name ?? t('entrance.title') })
              }
            ]}
          />
        </section>
      )}
    </div>
  );
}

/** Opens one page to somebody who installs nothing (ADR 0092). */
export function NewLinkDialog({ service, onClose }: { service: NetworkService; onClose: () => void }) {
  const { t } = useTranslation(['links', 'services', 'portal']);
  const formId = useId();
  const links = useLinks();
  const make = useMakeLink();
  const [until, setUntil] = useState(FIRST_END);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // The secret is in here and nowhere else: it goes with the dialog.
  const [result, setResult] = useState<{ made: NewLink; url: string; record: boolean } | null>(null);
  const back = useRef(document.activeElement as HTMLElement | null);

  const minutes = minutesTo(until);
  const place = placeOf(links.data?.reason);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !minutes) return;
    setBusy(true);
    setError(null);
    try {
      const { secret, sha256 } = await makeLinkSecret();
      const made = await make.mutateAsync({ service_id: service.id, secret_sha256: sha256, minutes, password });
      setResult({ made, url: linkTo(made.link.name, secret), record: !nameIsKnown(links.data, made.link.name) });
      setPassword('');
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={t('for', { name: service.name })}
      hint={result ? undefined : t('makeHint')}
      closable={!result}
      returnFocus={() => back.current}
      footer={
        result ? (
          <Button variant="primary" onClick={onClose}>
            {t('done')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t(links.data?.can_make ? 'cancel' : 'close')}
            </Button>
            {links.data?.can_make && (
              <Button type="submit" form={formId} variant="primary" loading={busy} disabled={!minutes}>
                {t('create')}
              </Button>
            )}
            {links.data && !links.data.can_make && place && (
              <Button
                variant="primary"
                onClick={() => {
                  back.current = document.getElementById(place);
                  onClose();
                }}
              >
                {t('goTo', {
                  title: place === ENTRANCE_CARD ? t('entrance.title') : t('services:door.title')
                })}
              </Button>
            )}
          </>
        )
      }
    >
      {!result && links.isError && links.data && (
        <ReloadFailed title={t('loadFailed')} error={links.error} onRetry={() => void links.refetch()} />
      )}
      {result ? (
        <Handover {...result} />
      ) : links.isError && !links.data ? (
        <ErrorState title={t('loadFailed')} error={links.error} onRetry={() => void links.refetch()} />
      ) : !links.data ? (
        <Skeleton lines={4} />
      ) : !links.data.can_make ? (
        <p className="text-body text-content">{reasonText(t, links.data)}</p>
      ) : (
        <form id={formId} className="space-y-4" onSubmit={(event) => void submit(event)}>
          <EndFields value={until} onChange={setUntil} />
          <p className={WARNING}>
            {t('warning')} {t('look')}
          </p>
          <OwnPasswordField optional value={password} onChange={setPassword} error={error} />
          <LinkRefusal error={error} />
        </form>
      )}
    </Dialog>
  );
}

/** Whoever is inside is removed; a link that nobody used is taken back. */
const endOf = (link: PageLink | null) => (link?.last_used_at ? 'remove' : 'takeBack');

/** The running links of one service, and the way to take one back. */
export function ServiceLinks({ service, links }: { service: NetworkService; links: Links }) {
  const { t, i18n } = useTranslation(['links', 'portal']);
  const takeBack = useTakeBackLink();
  const [leaving, setLeaving] = useState<PageLink | null>(null);
  const own = links.links.filter((link) => link.service.id === service.id);
  if (own.length === 0) return null;
  const leavingBy = endOf(leaving);

  return (
    <>
      <h3 className="mt-4 text-label font-medium text-content">{t('title')}</h3>
      <ul className="divide-y divide-border-subtle">
        {own.map((link) => {
          const trouble = troubleOf(t, link, links);
          const end = endOf(link);
          return (
            <li key={link.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="break-words text-body text-content">
                  {link.name}{' '}
                  <span className="ml-1 text-caption text-ink-muted">
                    {t('ends', { when: formatRelativeTime(i18n.language, link.ends_at) })}
                  </span>
                </p>
                <p className="flex flex-wrap items-center gap-x-3 text-caption text-ink-muted">
                  {link.created_by && <span>{t('by', { name: link.created_by.name })}</span>}
                  <span>
                    {link.last_used_at
                      ? t('used', { when: formatRelativeTime(i18n.language, link.last_used_at) })
                      : t('unused')}
                  </span>
                </p>
                {trouble && (
                  <p className="mt-1 flex items-center gap-1.5">
                    <Badge tone="warning">{t('closed')}</Badge>
                    <Hint about={t('closed')}>{trouble}</Hint>
                  </p>
                )}
              </div>
              <Button
                size="sm"
                className="shrink-0"
                aria-label={t(`${end}Named`, {
                  name: service.name,
                  when: formatDateTime(i18n.language, link.ends_at)
                })}
                onClick={() => {
                  takeBack.reset();
                  setLeaving(link);
                }}
              >
                {t(end)}
              </Button>
            </li>
          );
        })}
      </ul>
      <ConfirmDialog
        open={leaving !== null}
        onOpenChange={(next) => !next && !takeBack.isPending && setLeaving(null)}
        title={t(`${leavingBy}Title`, { name: service.name })}
        description={t(`${leavingBy}Body`)}
        confirmLabel={t(leavingBy)}
        tone="danger"
        busy={takeBack.isPending}
        onConfirm={() => leaving && takeBack.mutate(leaving.id, { onSuccess: () => setLeaving(null) })}
      >
        <LinkRefusal error={takeBack.error} />
      </ConfirmDialog>
    </>
  );
}

const NOBODY = 'nobody';

function EntranceDialog({ links, onClose }: { links: Links; onClose: () => void }) {
  const { t } = useTranslation(['links', 'portal']);
  const formId = useId();
  const choose = useChooseEntrance();
  const [chosen, setChosen] = useState('');
  const [password, setPassword] = useState('');
  const { entrance, can_be_entrance: devices } = links;
  const device = devices.find(({ node_id: id }) => id === chosen);
  const running = links.links.length;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !choose.isPending && onClose()}
      title={t('entrance.title')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={choose.isPending}>
            {t('cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={choose.isPending} disabled={!chosen}>
            {t('entrance.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!chosen || choose.isPending) return;
          choose.mutate({ node_id: chosen === NOBODY ? null : chosen, password }, { onSuccess: onClose });
        }}
      >
        <FormField label={t('entrance.device')} required>
          <Select
            value={chosen || undefined}
            onValueChange={(next) => next && setChosen(next)}
            placeholder={t('entrance.placeholder')}
            options={[
              ...devices
                .filter(({ node_id: id }) => id !== entrance?.node_id)
                .map(({ node_id: value, name: label }) => ({ value, label })),
              ...(entrance ? [{ value: NOBODY, label: t('entrance.nobody') }] : [])
            ]}
          />
        </FormField>
        {chosen && (
          <p className={WARNING}>
            {device && t('entrance.loses', { device: device.name })}{' '}
            {entrance && t('entrance.blocks', { device: entrance.name ?? t('entrance.hidden') })}{' '}
            {running > 0 && t('entrance.ends', { count: running })}
          </p>
        )}
        <OwnPasswordField optional value={password} onChange={setPassword} error={choose.error} />
        <LinkRefusal error={choose.error} />
      </form>
    </Dialog>
  );
}

/** Which device takes the visitors from the Internet. Off is how it ordinarily is, and nothing is wrong then. */
export function EntranceCard() {
  const { t } = useTranslation(['links', 'portal']);
  const links = useLinks();
  const [choosing, setChoosing] = useState(false);
  const { data, error } = links;
  if (error && !data) {
    // An older server has no links.
    if (error instanceof ApiError && error.status === 404) return null;
    return (
      <Card>
        <ErrorState title={t('loadFailed')} error={error} onRetry={() => void links.refetch()} />
      </Card>
    );
  }
  if (!data) return null;
  const { entrance, reason } = data;
  // Without the padlock there is no page to share, and the card above has that step.
  if (!entrance && (reason === 'no_door' || reason === 'signed_list')) return null;
  const trouble = !entrance
    ? null
    : reason
      ? reasonText(t, data)
      : entrance.online === false
        ? t('entrance.away')
        : null;
  const unsure = entrance?.node_id && (entrance.same_as_door === null || entrance.same_as_console === null);
  const none = !entrance && data.can_be_entrance.length === 0;

  return (
    <Card id={ENTRANCE_CARD} tabIndex={-1} data-testid="entrance">
      <CardHeader as="h2" title={t('entrance.title')} hint={t('entrance.opens')} />
      <div className="space-y-3 text-body text-content">
        {error && <ReloadFailed title={t('loadFailed')} error={error} onRetry={() => void links.refetch()} />}
        {entrance ? (
          <p className="flex items-center gap-2">
            <Globe aria-hidden="true" className="h-4 w-4 shrink-0" />
            {entrance.name ?? t('entrance.hidden')}
          </p>
        ) : (
          <p>{t('entrance.off')}</p>
        )}
        {(trouble ?? unsure) && (
          <p className="flex items-start gap-2 text-warning">
            <TriangleAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            {trouble ?? t('entrance.unsure')}
          </p>
        )}
        {none ? (
          <p className="text-ink-muted">
            {t('entrance.none')} <Hint about={t('entrance.title')}>{t('entrance.noneHint')}</Hint>
          </p>
        ) : (
          <Button onClick={() => setChoosing(true)}>{t(entrance ? 'entrance.change' : 'entrance.choose')}</Button>
        )}
      </div>
      {choosing && <EntranceDialog links={data} onClose={() => setChoosing(false)} />}
    </Card>
  );
}
