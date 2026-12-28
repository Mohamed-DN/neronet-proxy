import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { QrCode } from '../../devices/QrCode';
import type { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import {
  useAddThroughHome,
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
const TROUBLES = [
  'telegram_token_refused',
  'telegram_same_bot',
  'telegram_bot_in_use',
  'telegram_stand_in_reads',
  'telegram_no_answer'
];

/** `program` for a bot of programs, whose names have one more rule. */
export function NameField({
  value,
  program,
  hint,
  error,
  onChange
}: {
  value: string;
  program: boolean;
  hint?: string;
  error: string;
  onChange: (name: string) => void;
}) {
  const { t } = useTranslation('alerts');
  return (
    <FormField
      label={t('bots.name')}
      hint={hint ?? t('bots.nameHint')}
      error={error === 'invalid_name' ? t(program ? 'bots.programName' : 'bots.nameWrong') : null}
      required
    >
      <Input value={value} maxLength={64} autoComplete="off" onChange={(e) => onChange(e.target.value)} />
    </FormField>
  );
}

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

/**
 * `device` is the name of the one outside, for the bot that it gets for itself. Without `of` it adds a bot for programs,
 * which gets its name here.
 */
export function BotDialog({
  codes,
  of,
  name,
  renew,
  device,
  onMade,
  onClose
}: {
  codes: boolean;
  of?: BotOf;
  name?: string;
  renew?: boolean;
  device?: string | null;
  onMade?: (id?: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(['settings', 'alerts']);
  const size = useLayoutSize();
  const save = useSetBot(of);
  const [token, setToken] = useState('');
  const [called, setCalled] = useState('');
  const program = of !== '/alerts' && of !== '/server-watch';
  const reason = codeOf(save.error);
  const trouble = TROUBLES.find((known) => known === reason);
  // Another bot stands here: it goes, with every chat linked to it, only after a yes.
  const other = otherBot(save.error);
  const proof = useProof(save.error, codes);

  return (
    <FormDialog
      title={of ? t(renew ? 'alerts:bots.replaceFor' : 'alerts:bots.addFor', { name }) : t('alerts:bots.new')}
      action={t(other ? 'alerts:bots.replace' : 'telegram.save')}
      busy={save.isPending}
      ready={Boolean(token.trim() && (of || called.trim()))}
      variant={other ? 'danger' : 'primary'}
      onSubmit={() =>
        save.mutate(
          { token: token.trim(), ...(!of && { name: called.trim() }), ...proof.sent, ...(other && { replace: true }) },
          { onSuccess: (made) => (onMade ? onMade(made.id) : onClose()) }
        )
      }
      onClose={onClose}
    >
      {device !== undefined && (
        <p className="border-l-2 border-warning pl-3">{t('watch.botGiven', { name: device ?? '' })}</p>
      )}
      {!of && <NameField value={called} program error={reason} onChange={setCalled} />}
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
      {save.isError && !other && !proof.told && reason !== 'invalid_name' && trouble !== 'telegram_token_refused' && (
        <Refusal>
          {program && trouble === 'telegram_same_bot'
            ? t('alerts:bots.inUse')
            : reason === 'too_many_bots'
              ? t('alerts:bots.tooMany')
              : trouble
                ? t(`telegram.error.${trouble}`)
                : because(t('failed'), save.error)}
        </Refusal>
      )}
    </FormDialog>
  );
}

/** Programs that write through the first bot, `home`. `onOwn` goes on with a bot of their own instead. */
export function AddDialog({ home, onOwn, onClose }: { home: string; onOwn: () => void; onClose: () => void }) {
  const { t } = useTranslation('alerts');
  const add = useAddThroughHome();
  const [name, setName] = useState('');
  const reason = codeOf(add.error);
  return (
    <FormDialog
      title={t('bots.new')}
      action={t('bots.addNow')}
      busy={add.isPending}
      ready={Boolean(name.trim())}
      other={{ label: t('bots.own'), act: onOwn }}
      onSubmit={() => add.mutate(name.trim(), { onSuccess: onClose })}
      onClose={onClose}
    >
      <NameField value={name} program hint={t('bots.throughHint', { name: home })} error={reason} onChange={setName} />
      {add.isError && reason !== 'invalid_name' && (
        <Refusal>{reason === 'too_many_bots' ? t('bots.tooMany') : because(t('bots.failed'), add.error)}</Refusal>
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

/**
 * A bot made in Telegram from the server's own (ADR 0100), so that no token passes through anybody's hands: the one of the
 * device outside, or without `of` one more for programs.
 */
export function MakeDialog({
  codes,
  of,
  device,
  name: called = '',
  maker,
  onByHand,
  onMade,
  onClose
}: {
  codes: boolean;
  of?: '/server-watch';
  device?: string | null;
  name?: string;
  maker: string;
  onByHand: () => void;
  onMade: (id?: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(['alerts', 'settings']);
  const size = useLayoutSize();
  const at = of ? `${of}/telegram/make` : '/bots/make';
  const { start, stop } = useStartMaking(at);
  const url = start.data?.url;
  const { data } = useMaking(at, url);
  const [name, setName] = useState(called);
  const take = useTakeMade(at);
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
          : !of && trouble === 'telegram_same_bot'
            ? t('bots.inUse')
            : t(`settings:telegram.error.${trouble}`)}
    </Refusal>
  );
  const title = of ? t('bots.addFor', { name: called }) : t('bots.new');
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
        {of && (
          <p className="border-l-2 border-warning pl-3">{t('settings:watch.botGiven', { name: device ?? called })}</p>
        )}
        <NameField value={name} program={!of} error={reason} onChange={setName} />
        {proof.fields}
        {told ||
          (start.isError && !proof.told && reason !== 'invalid_name' && (
            <Refusal>{reason === 'too_many_bots' ? t('bots.tooMany') : because(t('bots.failed'), start.error)}</Refusal>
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
                onClick={() => take.mutate(Boolean(other), { onSuccess: (made) => onMade(made.id) })}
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
