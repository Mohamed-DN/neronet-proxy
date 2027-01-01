import { useState, type ReactNode } from 'react';
import { Ellipsis } from '../../ui/icons';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { because } from '../../services/because';
import {
  useAlerts,
  useDoubleAlerts,
  useDropChat,
  useDropSender,
  useJoinBot,
  useProgramBots,
  useRemoveBot,
  useRenameBot,
  useTryAlert,
  useTryBot,
  useTurnOffAlerts,
  type AlertsData,
  type BotOf,
  type ProgramBot
} from '../../services/queries/alerts';
import { useChangeServerWatch, useServerWatch, type ServerWatch } from '../../services/queries/serverWatch';
import {
  Button,
  Card,
  CardHeader,
  Checkbox,
  ConfirmDialog,
  Disclosure,
  MENU_CONTENT,
  MENU_ITEM,
  Row,
  RowList,
  StatusBadge,
  Switch,
  cn,
  isAboutPassword,
  useToast
} from '../../ui';
import { BotDrawing } from './BotDrawing';
import { AddDialog, BotDialog, LinkDialog, MakeDialog, NameField } from './botDialogs';
import { CommandsDialog, SenderDialog } from './commandDialogs';
import { FormDialog, Refusal, codeOf, useProof } from './FormDialog';

type State = 'none' | 'refused' | 'unlinked' | 'failed' | 'on';
type Open = 'add' | 'make' | 'token' | 'link' | 'name' | 'remove' | 'commands' | 'sender';

interface Bot {
  of: BotOf;
  kind: 'home' | 'watch' | 'programs';
  name: string;
  username?: string;
  state: State;
  /** Of a bot for programs: the API keys that end with it. */
  keys?: number;
  /** And whether they write through the first bot, called so, and may pass addresses on. */
  through?: string;
  links?: boolean;
  /** Another bot that writes there too. */
  sender?: string;
}

/**
 * One bot with the one step that is next, and the rest in its menu. `manage` is for who may change the bot itself, `link`
 * for who may connect the own chat.
 */
function BotRow({
  bot,
  busy,
  onTry,
  onOpen,
  onUnlink,
  onDropSender,
  manage,
  link,
  commands
}: {
  bot: Bot;
  busy: boolean;
  onTry: () => void;
  onOpen: (what: Open) => void;
  onUnlink: () => void;
  onDropSender: () => void;
  manage: boolean;
  link: boolean;
  /** Whether the person may ask it for something. */
  commands: boolean;
}) {
  const { t } = useTranslation('alerts');
  const { name, state } = bot;
  const linked = state === 'on' || state === 'failed';
  const about = (what: string) => ({ 'aria-label': `${what}: ${name}` });
  const items: Array<[string, () => void]> = [
    ...(bot.kind === 'home' && linked && commands
      ? ([[t('commands.open'), () => onOpen('commands')]] as Array<[string, () => void]>)
      : []),
    ...(manage
      ? ([[t(bot.kind === 'programs' ? 'bots.edit' : 'bots.rename'), () => onOpen('name')]] as Array<
          [string, () => void]
        >)
      : []),
    ...(manage && state !== 'refused' && !bot.through
      ? ([[t('bots.replace'), () => onOpen('token')]] as Array<[string, () => void]>)
      : []),
    ...(manage && bot.through
      ? ([
          bot.sender
            ? [t('sender.drop', { name: bot.sender }), onDropSender]
            : [t('sender.open'), () => onOpen('sender')]
        ] as Array<[string, () => void]>)
      : []),
    ...(linked ? ([[t('bots.unlink'), onUnlink]] as Array<[string, () => void]>) : []),
    ...(manage ? ([[t('bots.remove'), () => onOpen('remove')]] as Array<[string, () => void]>) : [])
  ];
  return (
    <Row
      title={name}
      meta={
        <>
          <span className="block">{t(`bots.of.${bot.kind}`)}</span>
          {bot.username && <span className="block">{`@${bot.username}`}</span>}
          {bot.sender && <span className="block">{`@${bot.sender}`}</span>}
          {bot.through && <span className="block">{t('bots.through', { name: bot.through })}</span>}
          {bot.keys === 0 && !bot.sender && link && (
            <Link
              to="/settings/programs"
              className="block font-medium text-content underline underline-offset-4 focus-visible:outline-focus"
            >
              {t('bots.key')}
            </Link>
          )}
        </>
      }
      status={
        <StatusBadge
          status={
            state === 'on' ? 'ok' : state === 'none' ? 'not-measured' : state === 'refused' ? 'critical' : 'warning'
          }
          label={t(`bots.state.${state}`)}
        />
      }
      actions={
        <>
          {state === 'none' && (
            <Button variant="primary" size="sm" onClick={() => onOpen('make')} {...about(t('bots.add'))}>
              {t('bots.add')}
            </Button>
          )}
          {state === 'refused' && manage && (
            <Button variant="primary" size="sm" onClick={() => onOpen('token')} {...about(t('bots.replace'))}>
              {t('bots.replace')}
            </Button>
          )}
          {state === 'unlinked' && link && (
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              onClick={() => onOpen('link')}
              {...about(t('bots.link'))}
            >
              {t('bots.link')}
            </Button>
          )}
          {linked && (
            <Button variant="secondary" size="sm" loading={busy} onClick={onTry} {...about(t('bots.try'))}>
              {t('bots.try')}
            </Button>
          )}
          {state !== 'none' && items.length > 0 && (
            <Disclosure
              align="end"
              triggerLabel={t('bots.more', { name })}
              trigger={<Ellipsis aria-hidden="true" />}
              triggerClassName="inline-flex h-9 w-9 items-center justify-center rounded-control text-muted hover:bg-surface-hover hover:text-content focus-visible:outline-focus max-xl:h-11 max-xl:w-11"
              panelClassName={MENU_CONTENT}
            >
              {items.map(([label, act]) => (
                <button key={label} type="button" className={cn(MENU_ITEM, 'w-full text-start')} onClick={act}>
                  {label}
                </button>
              ))}
            </Disclosure>
          )}
        </>
      }
    />
  );
}

function NameDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const { t } = useTranslation('alerts');
  const { notify } = useToast();
  const rename = useRenameBot(bot.of);
  const [name, setName] = useState(bot.name);
  const [links, setLinks] = useState(bot.links === true);
  const reason = codeOf(rename.error);
  const submit = () =>
    rename.mutate(
      { name: name.trim(), ...(bot.kind === 'programs' && { links }) },
      {
        onSuccess: ({ renamed_there: there }) => {
          if (!there) notify(t('bots.nameHere'), { tone: 'info' });
          onClose();
        }
      }
    );
  return (
    <FormDialog
      title={t(bot.kind === 'programs' ? 'bots.edit' : 'bots.rename')}
      action={t('bots.save')}
      busy={rename.isPending}
      ready={Boolean(name.trim())}
      onSubmit={submit}
      onClose={onClose}
    >
      <NameField value={name} program={bot.kind === 'programs'} error={reason} onChange={setName} />
      {bot.kind === 'programs' && (
        <Checkbox
          label={t('bots.links')}
          hint={t('bots.linksHint')}
          checked={links}
          onChange={(e) => setLinks(e.target.checked)}
        />
      )}
      {rename.isError && reason !== 'invalid_name' && <Refusal>{because(t('bots.failed'), rename.error)}</Refusal>}
    </FormDialog>
  );
}

/** Removing a bot for programs ends its keys, and asks for the code too. */
function RemoveDialog({ bot, codes, onClose }: { bot: Bot; codes: boolean; onClose: () => void }) {
  const { t } = useTranslation('alerts');
  const remove = useRemoveBot(bot.of);
  const proof = useProof(remove.error, codes);
  return (
    <FormDialog
      title={t('bots.removeTitle', { name: bot.name })}
      action={t('bots.remove')}
      variant="danger"
      busy={remove.isPending}
      ready
      onSubmit={() => remove.mutate(proof.sent, { onSuccess: onClose })}
      onClose={onClose}
    >
      {(Boolean(bot.keys) || !bot.through) && (
        <p>
          {Boolean(bot.keys) && `${t('bots.removeKeys', { count: bot.keys })} `}
          {!bot.through && t('bots.revoke', { name: bot.username })}
        </p>
      )}
      {proof.fields}
      {remove.isError && !proof.told && <Refusal>{because(t('bots.failed'), remove.error)}</Refusal>}
    </FormDialog>
  );
}

const stateOf = (bot: { refused: boolean } | null | undefined, linked: boolean, failed = false): State =>
  !bot ? 'none' : bot.refused ? 'refused' : !linked ? 'unlinked' : failed ? 'failed' : 'on';

/** Whether somebody gave the device its name: until then it is called by its key. */
const named = (device: string | null) => Boolean(device) && !/^Go-Node-/.test(device ?? '');

/** The bot of the device outside, while that device can write with one. */
const outsideOf = (data: ServerWatch | undefined): { watch: string | null; bot: ServerWatch['telegram'] } | null =>
  data?.watch && data.watch.state !== 'ended' && data.watch.can_write
    ? { watch: data.watch.name, bot: data.telegram }
    : null;

function Bots({
  data,
  watching,
  programs,
  mayManage,
  codes
}: {
  data: AlertsData;
  watching: ServerWatch | undefined;
  /** Undefined with an older server. */
  programs: { bots: ProgramBot[]; may_manage: boolean; may_link: boolean } | undefined;
  mayManage: boolean;
  codes: boolean;
}) {
  const { t } = useTranslation(['alerts', 'settings']);
  const turnOff = useTurnOffAlerts();
  const drop = useDropChat();
  const join = useJoinBot();
  const dropSender = useDropSender();
  const trial = useTryAlert();
  const tryBot = useTryBot();
  const tryOutside = useChangeServerWatch('POST');
  const double = useDoubleAlerts();
  // Without `of` it is about one more bot.
  const [open, setOpen] = useState<{ what: Open; of?: BotOf } | null>(null);
  const [tried, setTried] = useState<BotOf | null>(null);
  const [linked, setLinked] = useState<string>();

  const { chat } = data;
  const outside = outsideOf(watching);
  const home: Bot = {
    of: '/alerts',
    kind: 'home',
    name: data.bot?.name || t('bots.home'),
    username: data.bot?.username,
    state: stateOf(data.bot, Boolean(chat), Boolean(chat?.failed_at))
  };
  const far: Bot | null = outside && {
    of: '/server-watch',
    kind: 'watch',
    name: outside.bot?.name || (named(outside.watch) ? t('bots.ofDevice', { name: outside.watch }) : t('bots.outside')),
    username: outside.bot?.username,
    state: stateOf(outside.bot, Boolean(outside.bot?.linked))
  };
  const bots: Bot[] = [
    // Who may not set it up is not told that it is missing.
    ...(data.bot || mayManage ? [home] : []),
    ...(far ? [far] : []),
    ...(programs?.bots ?? []).map(
      (bot): Bot => ({
        of: `/bots/${bot.id}`,
        kind: 'programs',
        name: bot.name,
        username: bot.username ?? undefined,
        keys: bot.keys,
        through: bot.through_home ? home.name : undefined,
        links: bot.links,
        sender: bot.sender_name ?? undefined,
        state: stateOf(bot, bot.linked, bot.failed)
      })
    )
  ];
  const chosen = bots.find((bot) => bot.of === open?.of);
  const remove = useRemoveBot(open?.of ?? '/alerts');

  const clear = () => {
    [turnOff, drop, join, dropSender, trial, tryBot, tryOutside, remove].forEach((each) => each.reset());
    setLinked(undefined);
    setTried(null);
  };
  const close = () => setOpen(null);
  const outsideTrial = watching?.watch?.trial;
  const outcome =
    tried === '/server-watch'
      ? tryOutside.isError
        ? 'failed'
        : outsideTrial && !outsideTrial.waiting
          ? outsideTrial.sent
            ? 'sent'
            : 'failed'
          : undefined
      : trial.isError || tryBot.isError
        ? 'failed'
        : (trial.data?.outcome ?? tryBot.data?.outcome ?? join.data?.outcome ?? linked);
  const failure = turnOff.error ?? drop.error ?? join.error ?? dropSender.error;

  // From the first bot, once Telegram knows who is asking. Until then with a token, as the first one itself.
  const canMake = Boolean(data.bot && !data.bot.refused && chat);
  const added = (id?: string) => setOpen(id && programs?.may_link ? { what: 'link', of: `/bots/${id}` } : null);

  let dialog: ReactNode = null;
  if (open?.what === 'add') {
    dialog = <AddDialog home={home.name} onOwn={() => setOpen({ what: 'make' })} onClose={close} />;
  } else if (open && !open.of) {
    dialog =
      open.what === 'make' && canMake ? (
        <MakeDialog
          codes={codes}
          maker={data.bot?.username ?? ''}
          onByHand={() => setOpen({ what: 'token' })}
          onMade={added}
          onClose={close}
        />
      ) : (
        <BotDialog codes={codes} onMade={added} onClose={close} />
      );
  } else if (open?.what === 'link') {
    // Also for a bot so new that the list does not have it yet.
    dialog = (
      <LinkDialog
        of={open.of!}
        onClose={(result) => {
          setLinked(result);
          close();
        }}
      />
    );
  } else if (open && chosen) {
    const device = chosen.of === '/server-watch' ? (outside?.watch ?? null) : undefined;
    if (open.what === 'make' && canMake && chosen.of === '/server-watch') {
      dialog = (
        <MakeDialog
          codes={codes}
          of={chosen.of}
          device={device ?? null}
          name={chosen.name}
          maker={data.bot?.username ?? ''}
          onByHand={() => setOpen({ what: 'token', of: chosen.of })}
          onMade={() => setOpen({ what: 'link', of: chosen.of })}
          onClose={close}
        />
      );
    } else if (open.what === 'make' || open.what === 'token') {
      dialog = (
        <BotDialog
          codes={codes}
          of={chosen.of}
          name={chosen.name}
          renew={chosen.state !== 'none'}
          device={device}
          onClose={close}
        />
      );
    } else if (open.what === 'commands') {
      dialog = <CommandsDialog name={chosen.name} codes={codes} onClose={close} />;
    } else if (open.what === 'sender') {
      dialog = <SenderDialog of={chosen.of} name={chosen.name} codes={codes} onClose={close} />;
    } else if (open.what === 'name') dialog = <NameDialog bot={chosen} onClose={close} />;
    else if (open.what === 'remove' && chosen.kind === 'programs') {
      dialog = <RemoveDialog bot={chosen} codes={codes} onClose={close} />;
    }
  }

  return (
    <>
      <div className="flex gap-4">
        <BotDrawing />
        <CardHeader
          className="min-w-0 flex-1"
          as="h2"
          title={t('bots.title')}
          hint={
            <>
              <span className="block">{t('settings:telegram.hint')}</span>
              <span className="mt-1.5 block">{t('settings:telegram.privacy')}</span>
            </>
          }
          actions={
            programs?.may_manage && (
              <Button
                size="sm"
                onClick={() => {
                  clear();
                  setOpen({ what: data.bot && !data.bot.refused ? 'add' : 'make' });
                }}
              >
                {t('bots.new')}
              </Button>
            )
          }
        />
      </div>
      <div className="space-y-4 text-body text-content">
        <RowList label={t('bots.title')} className="-mx-5">
          {bots.map((bot) => (
            <BotRow
              key={bot.of}
              bot={bot}
              manage={bot.kind === 'programs' ? Boolean(programs?.may_manage) : mayManage}
              link={bot.kind !== 'programs' || Boolean(programs?.may_link)}
              commands={Boolean(programs?.may_link)}
              busy={
                bot.kind === 'home'
                  ? trial.isPending
                  : bot.kind === 'programs'
                    ? (tryBot.isPending && tryBot.variables === bot.of) || (join.isPending && join.variables === bot.of)
                    : tryOutside.isPending || (tried === bot.of && Boolean(outsideTrial?.waiting))
              }
              onOpen={(what) => {
                clear();
                if (what === 'link' && bot.through) join.mutate(bot.of);
                else setOpen({ what, of: bot.of });
              }}
              onTry={() => {
                clear();
                setTried(bot.of);
                if (bot.kind === 'watch') tryOutside.mutate();
                else if (bot.kind === 'programs') tryBot.mutate(bot.of);
                else if (chat) trial.mutate(chat.id);
              }}
              onDropSender={() => {
                clear();
                dropSender.mutate(bot.of);
              }}
              onUnlink={() => {
                clear();
                if (bot.kind !== 'home') drop.mutate(bot.of);
                else if (chat) turnOff.mutate({ id: chat.id, here: false });
              }}
            />
          ))}
        </RowList>
        {failure && (
          <Refusal>
            {codeOf(failure) === 'telegram_link_first' ? t('bots.linkFirst') : because(t('bots.failed'), failure)}
          </Refusal>
        )}
        {outcome === 'sent' ? (
          <p role="status">{t('settings:telegram.trialSent')}</p>
        ) : (
          outcome && <Refusal>{t('settings:telegram.trialFailed')}</Refusal>
        )}
        {chat && outside?.bot?.linked && (
          <Switch
            label={t('bots.double')}
            hint={t('bots.doubleHint', { first: home.name, second: far?.name })}
            checked={outside.bot.doubled === true}
            disabled={double.isPending}
            onCheckedChange={(on) => double.mutate(on)}
          />
        )}
        {double.isError && <Refusal>{because(t('bots.failed'), double.error)}</Refusal>}
        {dialog}
        <ConfirmDialog
          open={open?.what === 'remove' && chosen?.kind !== 'programs'}
          onOpenChange={(next) => !next && !remove.isPending && close()}
          title={t('bots.removeTitle', { name: chosen?.name })}
          description={
            chosen?.kind === 'watch'
              ? `${t('bots.removeWatch', { name: chosen.name })} ${t('settings:watch.botRevoke', { name: chosen.username })}`
              : `${t('settings:telegram.removeBody')} ${t('bots.revokeHome', { name: chosen?.username })}`
          }
          confirmLabel={t('bots.remove')}
          tone="danger"
          busy={remove.isPending}
          askPassword
          passwordError={remove.error}
          onConfirm={(password) => remove.mutate({ current_password: password }, { onSuccess: close })}
        >
          {remove.isError && !isAboutPassword(remove.error) && (
            <Refusal>{because(t('bots.failed'), remove.error)}</Refusal>
          )}
        </ConfirmDialog>
      </div>
    </>
  );
}

/** Every bot in one list, each with its name, where it belongs and whether it reaches the person at the page (ADR 0100). */
export function BotsCard({ mayManage, codes }: { mayManage: boolean; codes: boolean }) {
  const { data } = useAlerts();
  const { data: watching } = useServerWatch(mayManage);
  const { data: programs } = useProgramBots(Boolean(data?.may_turn_on));
  // An older control plane has none.
  if (!data?.may_turn_on || data.bot === undefined || (!data.bot && !mayManage && !programs?.bots.length)) return null;
  return (
    <Card>
      <Bots data={data} watching={watching} programs={programs} mayManage={mayManage} codes={codes} />
    </Card>
  );
}
