import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { QrCode } from '../../devices/QrCode';
import type { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import {
  useAnswerLink,
  useMaking,
  useSetBot,
  useStartMaking,
  useTakeMade,
  useStartLink,
  useTelegramLink,
  type BotOf
} from '../../services/queries/alerts';
import { Button, Dialog, FormField, Input, useLayoutSize } from '../../ui';
import { FormDialog, Refusal, codeOf, useProof } from './FormDialog';

const BOT_FATHER = 'https://t.me/BotFather';
const TROUBLES = ['telegram_token_refused', 'telegram_same_bot', 'telegram_bot_in_use', 'telegram_no_answer'];

function ToTelegram({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      className="font-medium text-content underline underline-offset-4 focus-visible:outline-focus"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
    </a>
  );
}

/** The two bots, when another one stands in the place already. */
const otherBot = (error: unknown) =>
  codeOf(error) === 'telegram_other_bot'
    ? (error as ApiError & { details?: { bots?: { now: string; next: string } } }).details?.bots
    : undefined;

function OtherBot({ now, next }: { now: string; next: string }) {
  const { t } = useTranslation('alerts');
  return (
    <p role="alert" className="border-l-2 border-warning pl-3">
      {t('bots.other', { now: `@${now}`, next: `@${next}` })}
    </p>
  );
}

/** `device` is the name of the one outside, for the bot that it gets for itself. */
export function BotDialog({
  codes,
  name,
  renew,
  device,
  onClose
}: {
  codes: boolean;
  name: string;
  renew: boolean;
  device?: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation(['settings', 'alerts']);
  const size = useLayoutSize();
  const save = useSetBot(device === undefined ? '/alerts' : '/server-watch');
  const [token, setToken] = useState('');
  const reason = codeOf(save.error);
  const trouble = TROUBLES.find((known) => known === reason);
  // Another bot stands here: it goes, with every chat linked to it, only after a yes.
  const other = otherBot(save.error);
  const proof = useProof(save.error, codes);

  return (
    <FormDialog
      title={t(renew ? 'alerts:bots.replaceFor' : 'alerts:bots.addFor', { name })}
      action={t(other ? 'alerts:bots.replace' : 'telegram.save')}
      busy={save.isPending}
      ready={Boolean(token.trim())}
      variant={other ? 'danger' : 'primary'}
      onSubmit={() =>
        save.mutate({ token: token.trim(), ...proof.sent, ...(other && { replace: true }) }, { onSuccess: onClose })
      }
      onClose={onClose}
    >
      {device !== undefined && (
        <p className="border-l-2 border-warning pl-3">{t('watch.botGiven', { name: device ?? '' })}</p>
      )}
      <ol className="list-decimal space-y-1.5 pl-5">
        <li>
          <ToTelegram href={BOT_FATHER}>
            {t(
              device !== undefined
                ? renew
                  ? 'watch.botRenew'
                  : 'watch.botOpen'
                : renew
                  ? 'telegram.makeRenew'
                  : 'telegram.makeOpen'
            )}
          </ToTelegram>
        </li>
        {!renew && <li>{t(device === undefined ? 'telegram.makeName' : 'watch.botName')}</li>}
        <li>{t('telegram.makeToken')}</li>
      </ol>
      {size !== 'phone' && <QrCode value={BOT_FATHER} label={t('telegram.makeCode')} size={144} />}
      <FormField
        label={t('telegram.tokenField')}
        hint={t('telegram.tokenHint')}
        error={trouble === 'telegram_token_refused' ? t(`telegram.error.${trouble}`) : null}
        required
      >
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(e) => {
            // The yes was for the bot of the token before.
            if (other) save.reset();
            setToken(e.target.value);
          }}
        />
      </FormField>
      {proof.fields}
      {other && <OtherBot {...other} />}
      {save.isError && !other && !proof.told && trouble !== 'telegram_token_refused' && (
        <Refusal>{trouble ? t(`telegram.error.${trouble}`) : because(t('failed'), save.error)}</Refusal>
      )}
    </FormDialog>
  );
}

export function LinkDialog({ of, onClose }: { of: BotOf; onClose: (outcome?: string) => void }) {
  const { t, i18n } = useTranslation(['settings', 'ui']);
  const size = useLayoutSize();
  const { mutate: begin, data: link, error: refused } = useStartLink(of);
  const { data, error } = useTelegramLink(of, link?.url);
  const answer = useAnswerLink(of);
  const { language } = i18n;
  useEffect(() => begin(language), [begin, language]);

  const trouble = TROUBLES.find((known) => known === data?.trouble);
  const failure = refused ?? answer.error ?? error;
  const close = () => {
    // The code is worth nothing once nobody waits for it.
    if (link && !answer.isPending) answer.mutate(false);
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && close()} title={t('telegram.link')}>
      <div className="space-y-4 text-body text-content">
        {data?.state === 'came' ? (
          <>
            <p>{t('telegram.came')}</p>
            <div className="break-words">
              <p className="font-medium text-ink">
                {data.username ? t('telegram.username', { name: `@${data.username}` }) : t('telegram.noUsername')}
              </p>
              <p>{t('telegram.name', { name: data.name })}</p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Button
                variant="primary"
                loading={answer.isPending && answer.variables}
                onClick={() => answer.mutate(true, { onSuccess: ({ outcome }) => onClose(outcome) })}
              >
                {t('telegram.mine')}
              </Button>
              <Button variant="secondary" disabled={answer.isPending} onClick={close}>
                {t('telegram.notMine')}
              </Button>
            </div>
          </>
        ) : data?.state === 'none' ? (
          <>
            <p>{t('telegram.over')}</p>
            <Button variant="primary" onClick={() => begin(language)}>
              {t('telegram.again')}
            </Button>
          </>
        ) : (
          link && (
            <>
              <p>{t(size === 'phone' ? 'telegram.linkPhone' : 'telegram.linkSteps')}</p>
              <p>{t('telegram.reads')}</p>
              {size !== 'phone' && <QrCode value={link.url} label={t('telegram.linkCode')} size={208} />}
              <p>
                <ToTelegram href={link.url}>{t('telegram.linkOpen')}</ToTelegram>
              </p>
              {!trouble && (
                <p role="status" className="text-ink-muted">
                  {t('telegram.waiting')}
                </p>
              )}
            </>
          )
        )}
        {trouble ? (
          <Refusal>{t(`telegram.error.${trouble}`)}</Refusal>
        ) : (
          failure && (
            <Refusal>
              {codeOf(failure) === 'not_a_member' ? t('alerts.notMember') : because(t('failed'), failure)}
            </Refusal>
          )
        )}
      </div>
    </Dialog>
  );
}

const MAKING_TROUBLES = [...TROUBLES, 'telegram_may_not_make', 'telegram_link_first', 'watch_cannot_write'];

/** The bot of the device outside, made in Telegram from the server's own (ADR 0100): no token passes through anybody's hands. */
export function MakeDialog({
  codes,
  device,
  name: called,
  maker,
  onByHand,
  onMade,
  onClose
}: {
  codes: boolean;
  device: string | null;
  name: string;
  maker: string;
  onByHand: () => void;
  onMade: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(['alerts', 'settings']);
  const size = useLayoutSize();
  const { start, stop } = useStartMaking();
  const url = start.data?.url;
  const { data } = useMaking(url);
  const [name, setName] = useState(called);
  const take = useTakeMade();
  const other = otherBot(take.error);

  const reason = codeOf(start.error);
  const trouble = MAKING_TROUBLES.find(
    (known) => known === (url ? (take.error ? codeOf(take.error) : data?.trouble) : reason)
  );
  const proof = useProof(start.error, codes);
  const close = () => {
    if (!take.isPending) stop.mutate();
    onClose();
  };
  const told = trouble && (
    <Refusal>
      {trouble === 'telegram_may_not_make'
        ? t('bots.mayNotMake', { name: `@${maker}` })
        : trouble === 'telegram_link_first' || trouble === 'watch_cannot_write'
          ? t(`bots.${trouble === 'telegram_link_first' ? 'linkFirst' : 'cannotWrite'}`)
          : t(`settings:telegram.error.${trouble}`)}
    </Refusal>
  );
  const title = t('bots.addFor', { name: called });
  if (!url) {
    return (
      <FormDialog
        title={title}
        action={t('bots.make')}
        busy={start.isPending}
        ready={Boolean(name.trim())}
        other={{ label: t('bots.byHand'), act: onByHand }}
        onSubmit={() => start.mutate({ name: name.trim(), ...proof.sent })}
        onClose={onClose}
      >
        <p className="border-l-2 border-warning pl-3">{t('settings:watch.botGiven', { name: device ?? called })}</p>
        <FormField
          label={t('bots.name')}
          hint={t('bots.nameHint')}
          error={reason === 'invalid_name' ? t('bots.nameWrong') : null}
          required
        >
          <Input value={name} maxLength={64} autoComplete="off" onChange={(e) => setName(e.target.value)} />
        </FormField>
        {proof.fields}
        {told ||
          (start.isError && !proof.told && reason !== 'invalid_name' && (
            <Refusal>{because(t('bots.failed'), start.error)}</Refusal>
          ))}
      </FormDialog>
    );
  }
  return (
    <Dialog open onOpenChange={(open) => !open && close()} title={title}>
      <div className="space-y-4 text-body text-content">
        {data?.state === 'came' && codeOf(take.error) !== 'telegram_making_over' ? (
          <>
            <p>{t('bots.came')}</p>
            <p className="break-words font-medium text-ink">{`@${data.username}`}</p>
            <div className="flex flex-wrap gap-3">
              <Button
                variant={other ? 'danger' : 'primary'}
                loading={take.isPending}
                onClick={() => take.mutate(Boolean(other), { onSuccess: onMade })}
              >
                {t(other ? 'bots.replace' : 'bots.yes')}
              </Button>
              <Button variant="secondary" disabled={take.isPending} onClick={close}>
                {t('settings:telegram.notMine')}
              </Button>
            </div>
            {other ? (
              <OtherBot {...other} />
            ) : (
              take.isError && (told || <Refusal>{because(t('bots.failed'), take.error)}</Refusal>)
            )}
          </>
        ) : data?.state === 'none' || take.isError ? (
          <>
            <p>{t('settings:telegram.over')}</p>
            <Button
              variant="primary"
              onClick={() => {
                take.reset();
                start.reset();
              }}
            >
              {t('bots.again')}
            </Button>
          </>
        ) : (
          <>
            <p>{t(size === 'phone' ? 'bots.makePhone' : 'bots.makeSteps')}</p>
            {size !== 'phone' && <QrCode value={url} label={t('bots.makeCode')} size={208} />}
            <p>
              <ToTelegram href={url}>{t('settings:telegram.linkOpen')}</ToTelegram>
            </p>
            {told || (
              <p role="status" className="text-ink-muted">
                {t('bots.waiting')}
              </p>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
