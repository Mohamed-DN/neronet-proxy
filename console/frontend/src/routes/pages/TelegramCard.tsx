import { useEffect, useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { QrCode } from '../../devices/QrCode';
import { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import {
  useAlerts,
  useAnswerLink,
  useRemoveBot,
  useSetBot,
  useStartLink,
  useTelegramLink,
  useTryAlert,
  useTurnOffAlerts,
  type BotOf
} from '../../services/queries/alerts';
import {
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  Dialog,
  FormField,
  Input,
  OwnPasswordField,
  isAboutPassword,
  useLayoutSize
} from '../../ui';

const BOT_FATHER = 'https://t.me/BotFather';
const TROUBLES = ['telegram_token_refused', 'telegram_same_bot', 'telegram_bot_in_use', 'telegram_no_answer'];
const codeOf = (error: unknown) => (error instanceof ApiError ? (error.code ?? '') : '');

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

export function Refusal({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-body text-danger">
      {children}
    </p>
  );
}

/** `device` is the name of the one outside, for the bot that it gets for itself. */
export function BotDialog({
  codes,
  renew,
  device,
  onClose
}: {
  codes: boolean;
  renew: boolean;
  device?: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation(['settings', 'ui', 'access']);
  const formId = useId();
  const size = useLayoutSize();
  const save = useSetBot(device === undefined ? '/alerts' : '/server-watch');
  const [token, setToken] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const reason = codeOf(save.error);
  const trouble = TROUBLES.find((known) => known === reason);
  const aboutCode = /^second_factor_(required|invalid)$/.test(reason);
  const aboutPassword = isAboutPassword(save.error);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !save.isPending && onClose()}
      title={t(renew ? 'telegram.token' : 'telegram.add')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={save.isPending}>
            {t('ui:dialog.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={save.isPending} disabled={!token.trim()}>
            {t('telegram.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4 text-body text-content"
        onSubmit={(event) => {
          event.preventDefault();
          if (!token.trim() || save.isPending) return;
          save.mutate(
            {
              token: token.trim(),
              current_password: password,
              ...(code.trim() && { totp_code: code.replace(/\s+/g, '') })
            },
            { onSuccess: onClose }
          );
        }}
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
            onChange={(e) => setToken(e.target.value)}
          />
        </FormField>
        <OwnPasswordField optional value={password} onChange={setPassword} error={save.error} />
        {(codes || aboutCode) && (
          <FormField label={t('access:member.code')} error={aboutCode ? t('access:app.wrongCode') : null} required>
            <Input
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </FormField>
        )}
        {save.isError && !aboutPassword && !aboutCode && trouble !== 'telegram_token_refused' && (
          <Refusal>{trouble ? t(`telegram.error.${trouble}`) : because(t('failed'), save.error)}</Refusal>
        )}
      </form>
    </Dialog>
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

/** The alerts in a chat with the server's own bot (ADR 0086). Who runs the platform sets the bot, everybody links their own chat. */
export function TelegramCard({ mayManage, codes }: { mayManage: boolean; codes: boolean }) {
  const { t } = useTranslation('settings');
  const { data } = useAlerts();
  const turnOff = useTurnOffAlerts();
  const trial = useTryAlert();
  const remove = useRemoveBot('/alerts');
  const [open, setOpen] = useState<'bot' | 'link' | 'remove' | null>(null);
  const [linked, setLinked] = useState<string>();
  // An older control plane has none.
  if (!data?.may_turn_on || data.bot === undefined || (!data.bot && !mayManage)) return null;
  const { bot, chat } = data;
  const outcome = trial.isError ? 'failed' : (trial.data?.outcome ?? linked);
  const close = () => setOpen(null);

  return (
    <Card>
      <CardHeader
        as="h2"
        title={t('telegram.title')}
        hint={
          <>
            <span className="block">{t('telegram.hint')}</span>
            <span className="mt-1.5 block">{t('telegram.privacy')}</span>
          </>
        }
      />
      <div className="space-y-4 text-body text-content">
        {bot && (
          <div className="flex flex-wrap items-center gap-3">
            <p className="mr-auto min-w-0">
              <span className="block break-words font-medium">{`@${bot.username}`}</span>
              {chat && (
                <span className="block text-caption text-ink-muted">
                  {t(chat.failed_at ? 'alerts.lastFailed' : 'telegram.on')}
                </span>
              )}
            </p>
            {chat && (
              <>
                <Button variant="secondary" size="sm" loading={trial.isPending} onClick={() => trial.mutate(chat.id)}>
                  {t('alerts.trial')}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label={t('alerts.offFor', { name: 'Telegram' })}
                  loading={turnOff.isPending}
                  onClick={() => {
                    trial.reset();
                    setLinked(undefined);
                    turnOff.mutate({ id: chat.id, here: false });
                  }}
                >
                  {t('alerts.off')}
                </Button>
              </>
            )}
          </div>
        )}
        {bot?.refused && <Refusal>{t('telegram.error.telegram_token_refused')}</Refusal>}
        {turnOff.isError && <Refusal>{because(t('alerts.failed'), turnOff.error)}</Refusal>}
        {!bot?.refused && outcome && outcome !== 'sent' && <Refusal>{t('telegram.trialFailed')}</Refusal>}
        {outcome === 'sent' && <p role="status">{t('telegram.trialSent')}</p>}
        <div className="flex flex-wrap items-center gap-3">
          {bot && !chat && (
            <Button
              variant="primary"
              onClick={() => {
                trial.reset();
                setOpen('link');
              }}
            >
              {t('telegram.link')}
            </Button>
          )}
          {mayManage && (
            <Button
              variant={bot ? 'ghost' : 'primary'}
              size={bot ? 'sm' : undefined}
              onClick={() => {
                remove.reset();
                setOpen('bot');
              }}
            >
              {t(bot ? 'telegram.token' : 'telegram.add')}
            </Button>
          )}
          {mayManage && bot && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                remove.reset();
                setOpen('remove');
              }}
            >
              {t('telegram.remove')}
            </Button>
          )}
        </div>
      </div>
      {open === 'bot' && <BotDialog codes={codes} renew={Boolean(bot)} onClose={close} />}
      {open === 'link' && (
        <LinkDialog
          of="/alerts"
          onClose={(result) => {
            setLinked(result);
            close();
          }}
        />
      )}
      <ConfirmDialog
        open={open === 'remove'}
        onOpenChange={(next) => !next && !remove.isPending && close()}
        title={t('telegram.removeTitle', { name: bot?.username })}
        description={t('telegram.removeBody')}
        confirmLabel={t('telegram.remove')}
        tone="danger"
        busy={remove.isPending}
        askPassword
        passwordError={remove.error}
        onConfirm={(password) => remove.mutate(password, { onSuccess: close })}
      >
        {remove.isError && !isAboutPassword(remove.error) && <Refusal>{because(t('failed'), remove.error)}</Refusal>}
      </ConfirmDialog>
    </Card>
  );
}
