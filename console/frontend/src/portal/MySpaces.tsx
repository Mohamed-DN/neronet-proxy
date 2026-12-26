import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { labelOf } from '../routes/pages/services/serviceModel';
import { because } from '../services/because';
import {
  useAskForSpace,
  useCloseSpace,
  useMySpaces,
  useNewSpacePassword,
  useSpacePassword,
  useTakeBackSpace,
  type MySpace,
  type SpaceOffer
} from '../services/queries/spaces';
import { useMyServices } from '../services/queries/services';
import {
  NAME,
  failureText,
  nameFor,
  spaceAddress,
  spaceRefusal,
  spaceSize,
  usedOf,
  wholeGib
} from '../services/spaceWords';
import { Button } from '../ui/Button';
import { CodeText } from '../ui/CodeText';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Dialog } from '../ui/Dialog';
import { FormField } from '../ui/FormField';
import { WithHint } from '../ui/Hint';
import { Input } from '../ui/Input';
import { OwnPasswordField } from '../ui/OwnPasswordField';
import { RowList } from '../ui/RowList';
import { Segmented } from '../ui/Segmented';
import { Select } from '../ui/Select';
import { useToast } from '../ui/Toast';
import { PLATFORMS, detectPlatform, type Platform } from './platform';

function Problem({ error }: { error: unknown }) {
  const { t } = useTranslation('spaces');
  if (!error) return null;
  return (
    <p role="alert" className="text-body text-danger">
      {spaceRefusal(t, error)}
    </p>
  );
}

function AskDialog({ offers, onClose }: { offers: readonly SpaceOffer[]; onClose: () => void }) {
  const { t, i18n } = useTranslation('spaces');
  const { user } = useAuth();
  const { notify } = useToast();
  const formId = useId();
  const ask = useAskForSpace();
  const [offerId, setOfferId] = useState(offers[0]!.id);
  const offer = offers.find((o) => o.id === offerId) ?? offers[0]!;
  const [name, setName] = useState(() => nameFor(labelOf(user?.username ?? '')));
  const [size, setSize] = useState(String(Math.min(50, offer.max_gib)));
  const [reason, setReason] = useState('');
  const gib = wholeGib(size, offer.max_gib);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !ask.isPending && onClose()}
      title={t('mine.askTitle')}
      hint={t('mine.askBody')}
      description={offer.at_once ? t('mine.atOnce') : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={ask.isPending}>
            {t('cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={ask.isPending}
            disabled={!gib || !NAME.test(name)}
          >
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
          if (ask.isPending || !gib) return;
          ask.mutate(
            { provider_id: offer.id, name, size_gib: gib, reason: reason.trim() },
            {
              onSuccess: ({ status }) => {
                onClose();
                notify(t(status === 'making' ? 'mine.beingMade' : 'mine.sent'), { tone: 'success' });
              }
            }
          );
        }}
      >
        {offers.length > 1 && (
          <FormField label={t('mine.where')} required>
            <Select
              value={offer.id}
              onValueChange={(next) => next && setOfferId(next)}
              options={offers.map((o) => ({ value: o.id, label: o.name }))}
            />
          </FormField>
        )}
        <FormField label={t('mine.name')} note={t('mine.nameHint')} required>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase())}
            maxLength={20}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
          />
        </FormField>
        <FormField
          label={t('sizeLabel')}
          hint={t('mine.sizeHint', { size: spaceSize(i18n.language, offer.max_gib) })}
          required
        >
          <Input inputMode="numeric" value={size} onChange={(e) => setSize(e.target.value)} maxLength={7} />
        </FormField>
        {!offer.at_once && (
          <FormField label={t('mine.reason')}>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
          </FormField>
        )}
        <Problem error={ask.error} />
      </form>
    </Dialog>
  );
}

/** Address, name, password and the steps, for the device in the person's hand or another one. */
function OpenDialog({ space, onClose }: { space: MySpace; onClose: () => void }) {
  const { t } = useTranslation(['spaces', 'portal']);
  const [platform, setPlatform] = useState<Platform>(() => detectPlatform() ?? 'windows');
  const show = useSpacePassword();
  const lost = useNewSpacePassword();
  const { data: services = [] } = useMyServices();
  const way = services.find((s) => s.granted && s.for_spaces?.includes(space.provider_id));
  const [own, setOwn] = useState('');
  // Only here, and gone with the dialog.
  const password = show.data?.password;
  const line = (label: string, value: string) => (
    <div>
      <dt className="text-caption text-muted">{label}</dt>
      <dd>
        <CodeText copyable>{value}</CodeText>
      </dd>
    </div>
  );

  return (
    <Dialog
      open
      // The password is shown once: a tap beside the dialog must not lose it.
      closable={!password && !show.isPending}
      onOpenChange={(open) => !open && onClose()}
      title={t('open.title', { name: space.name })}
      footer={
        <Button variant={password ? 'primary' : 'ghost'} onClick={onClose} disabled={show.isPending}>
          {t(password ? 'open.saved' : 'close')}
        </Button>
      }
    >
      <div className="space-y-5">
        <Segmented
          label={t('open.device')}
          value={platform}
          onChange={setPlatform}
          options={PLATFORMS.map((p) => ({ value: p, label: t(`add.platform.${p}`, { ns: 'portal' }) }))}
        />
        <dl className="space-y-3">
          {line(t('open.address'), spaceAddress(space, platform))}
          {line(t('open.user'), space.name)}
          {password && line(t('open.password'), password)}
        </dl>
        {password ? (
          <p role="status" className="rounded-control bg-warning-subtle p-3 text-body text-content">
            {t('open.once')}
          </p>
        ) : space.password === 'given' && !show.isPending ? (
          <div className="space-y-3">
            <p className="text-body text-content">{t(space.password_asked_at ? 'open.asked' : 'open.given')}</p>
            <Button
              loading={lost.isPending}
              onClick={() => lost.mutate({ id: space.id, wanted: !space.password_asked_at })}
            >
              {t(space.password_asked_at ? 'mine.takeBack' : 'open.askNew')}
            </Button>
            <Problem error={lost.error} />
          </div>
        ) : (
          <form
            className="space-y-4 rounded-card border border-border-subtle p-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!show.isPending) {
                show.mutate({ id: space.id, current_password: own }, { onSettled: () => setOwn('') });
              }
            }}
          >
            <p className="text-body text-content">{t('open.askPassword')}</p>
            <OwnPasswordField optional value={own} onChange={setOwn} error={show.error} />
            <Button type="submit" variant="primary" loading={show.isPending} loadingLabel={t('open.making')}>
              {t('open.show')}
            </Button>
          </form>
        )}
        {!/^(own_password_|sign_in_again)/.test((show.error as { code?: string } | null)?.code ?? '') && (
          <Problem error={show.error} />
        )}
        <ol className="list-decimal space-y-2 ps-5 text-body text-content">
          {(['first', 'second', 'third'] as const).map((step) => (
            <li key={step}>{t(`steps.${platform}.${step}`)}</li>
          ))}
        </ol>
        <p className="text-caption text-muted">
          {t(!way?.granted || way.available ? 'open.away' : way.needs_device ? 'open.noDevice' : 'open.shut')}
        </p>
      </div>
    </Dialog>
  );
}

/** The person's own places on the file servers, and the way to ask for one (ADR 0071). */
export default function MySpaces() {
  const { t, i18n } = useTranslation('spaces');
  const mine = useMySpaces();
  const takeBack = useTakeBackSpace();
  const close = useCloseSpace();
  const [open, setOpen] = useState<'ask' | { what: 'open' | 'close'; id: string } | null>(null);

  if (mine.isPending || (!mine.isError && mine.data.providers.length + mine.data.spaces.length === 0)) return null;
  const chosen = typeof open === 'object' && mine.data?.spaces.find((space) => space.id === open?.id);
  const shut = () => setOpen(null);

  return (
    <section aria-labelledby="my-spaces" className="mt-10 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="my-spaces" className="text-heading font-semibold text-content">
          {t('mine.title')}
        </h2>
        {mine.data && mine.data.providers.length > 0 && (
          <Button size="lg" onClick={() => setOpen('ask')}>
            {t('mine.ask')}
          </Button>
        )}
      </div>
      {mine.isError ? (
        <p className="flex flex-wrap items-center gap-3 text-body text-muted">
          {because(t('mine.failed'), mine.error)}
          <Button onClick={() => void mine.refetch()}>{t('retry')}</Button>
        </p>
      ) : mine.data.spaces.length === 0 ? (
        <p className="text-body text-muted">{t('mine.none')}</p>
      ) : (
        <RowList label={t('mine.title')}>
          {mine.data.spaces.map((space) => (
            <li key={space.id} className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="break-words text-body font-medium text-content">{space.name}</p>
                <p className="mt-1 text-caption text-muted">
                  {space.provider_name} · {usedOf(t, i18n.language, space)}
                </p>
                {space.status !== 'open' && (
                  <p className="mt-1 text-body text-muted">
                    {space.status === 'failed' ? (
                      failureText(t, space.failure)
                    ) : space.status === 'waiting' || space.status === 'closed' || space.stuck ? (
                      <WithHint
                        about={space.name}
                        hint={t(
                          `mine.statusHint.${space.stuck ? 'stuck' : space.missing ? 'missing' : (space.status as 'closed')}`
                        )}
                      >
                        {t(`mine.status.${space.status}`)}
                      </WithHint>
                    ) : (
                      t(`mine.status.${space.status}`)
                    )}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 gap-2">
                {/^(waiting|denied|failed)$/.test(space.status) && (
                  <Button size="lg" disabled={takeBack.isPending} onClick={() => takeBack.mutate(space.id)}>
                    {t(space.status === 'waiting' ? 'mine.takeBack' : 'putAway')}
                  </Button>
                )}
                {space.status === 'open' && (
                  <>
                    <Button
                      size="lg"
                      variant="primary"
                      aria-label={t('open.title', { name: space.name })}
                      onClick={() => setOpen({ what: 'open', id: space.id })}
                    >
                      {t('mine.open')}
                    </Button>
                    <Button
                      size="lg"
                      variant="ghost"
                      aria-label={t('closeNamed', { name: space.name })}
                      onClick={() => {
                        close.reset();
                        setOpen({ what: 'close', id: space.id });
                      }}
                    >
                      {t('closeSpace')}
                    </Button>
                  </>
                )}
              </div>
            </li>
          ))}
        </RowList>
      )}
      <Problem error={takeBack.error} />
      {open === 'ask' && <AskDialog offers={mine.data!.providers} onClose={shut} />}
      {chosen && typeof open === 'object' && open?.what === 'open' && <OpenDialog space={chosen} onClose={shut} />}
      {chosen && typeof open === 'object' && open?.what === 'close' && (
        <ConfirmDialog
          open
          onOpenChange={(next) => !next && !close.isPending && shut()}
          title={t('closeTitle', { name: chosen.name })}
          description={t('closeBody')}
          confirmLabel={t('closeSpace')}
          tone="danger"
          busy={close.isPending}
          onConfirm={() => close.mutate(chosen.id, { onSuccess: shut })}
        >
          <Problem error={close.error} />
        </ConfirmDialog>
      )}
    </section>
  );
}
