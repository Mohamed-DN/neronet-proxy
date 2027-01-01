import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDate } from '../../i18n/format';
import { because } from '../../services/because';
import {
  useBotCommands,
  useChangeCommands,
  useMaking,
  useStartSender,
  useTakeMade,
  type BotCommands,
  type BotOf
} from '../../services/queries/alerts';
import { Button, Checkbox, CodeText, Dialog, FormField, Input, Select } from '../../ui';
import { FormDialog, Refusal, codeOf, useProof } from './FormDialog';

const READS = ['status', 'devices', 'alerts'];
const DAYS = [30, 90, 180, 365];

function CommandsForm({
  name,
  codes,
  data: { mine, computers, others = [] },
  onClose
}: {
  name: string;
  codes: boolean;
  data: BotCommands;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation(['alerts', 'settings']);
  const change = useChangeCommands();
  const [ticked, setTicked] = useState([...(mine?.may ?? []), ...(mine?.wake ?? [])]);
  const [days, setDays] = useState('90');
  const proof = useProof(change.error, codes);
  const wake = computers.filter(({ id }) => ticked.includes(id)).map(({ id }) => id);
  const may = READS.filter((one) => ticked.includes(one));
  const box = (key: string, label: string) => (
    <Checkbox
      key={key}
      label={label}
      checked={ticked.includes(key)}
      onChange={({ target }) =>
        setTicked((was) => (target.checked ? [...was, key] : was.filter((other) => other !== key)))
      }
    />
  );
  const end = (everybody: boolean) => change.mutate({ end: everybody ? '/everybody' : '' }, { onSuccess: onClose });
  return (
    <FormDialog
      title={t('commands.title', { name })}
      action={t('bots.save')}
      busy={change.isPending}
      ready={may.length + wake.length > 0}
      other={mine ? { label: t('commands.off'), act: () => end(false) } : undefined}
      onSubmit={() => change.mutate({ set: { may, wake, days: Number(days), ...proof.sent } }, { onSuccess: onClose })}
      onClose={onClose}
    >
      <p>{t('commands.about', { name })}</p>
      <fieldset className="space-y-1">
        <legend className="text-label font-semibold text-content">{t('commands.may')}</legend>
        {READS.map((one) => box(one, t(`commands.can.${one}`)))}
        {computers.map((one) => box(one.id, t('commands.can.wake', { name: one.name })))}
      </fieldset>
      <FormField
        label={t('settings:programs.days')}
        note={mine ? t('commands.until', { date: formatDate(i18n.language, mine.expires_at) }) : undefined}
      >
        <Select
          value={days}
          onValueChange={setDays}
          options={DAYS.map((count) => ({ value: String(count), label: t('settings:programs.dayCount', { count }) }))}
        />
      </FormField>
      {proof.fields}
      {others.length > 0 && (
        <p>
          {t('commands.others', { names: others.join(', ') })}{' '}
          <Button variant="secondary" size="sm" disabled={change.isPending} onClick={() => end(true)}>
            {t('commands.offAll')}
          </Button>
        </p>
      )}
      {change.isError && !proof.told && <Refusal>{because(t('bots.failed'), change.error)}</Refusal>}
    </FormDialog>
  );
}

/** What the person at the page may ask the first bot for in their own chat (ADR 0103). */
export function CommandsDialog(props: { name: string; codes: boolean; onClose: () => void }) {
  const { t } = useTranslation('alerts');
  const { data, error } = useBotCommands();
  if (data) return <CommandsForm {...props} data={data} />;
  return (
    <Dialog open={Boolean(error)} onOpenChange={props.onClose} title={t('commands.title', { name: props.name })}>
      <Refusal>{because('', error)}</Refusal>
    </Dialog>
  );
}

/** Lets a bot that is there already write through the first one: it proves itself with a code that it sends. */
export function SenderDialog({
  of,
  name,
  codes,
  onClose
}: {
  of: BotOf;
  name: string;
  codes: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation(['alerts', 'settings']);
  const at = `${of}/telegram/sender`;
  const start = useStartSender(at);
  const take = useTakeMade(at);
  const [username, setUsername] = useState('');
  const proof = useProof(start.error, codes);
  const { data } = useMaking(at, start.data?.code);
  const reason = codeOf(start.error);
  const title = t('sender.title', { name });
  const same = (error: unknown) =>
    codeOf(error) === 'telegram_same_bot' ? t('bots.inUse') : because(t('bots.failed'), error);

  if (!start.data) {
    return (
      <FormDialog
        title={title}
        action={t('sender.next')}
        busy={start.isPending}
        ready={Boolean(username.trim())}
        onSubmit={() => start.mutate({ username: username.trim(), ...proof.sent })}
        onClose={onClose}
      >
        <FormField
          label={t('sender.username')}
          error={reason === 'invalid_bot_name' ? t('sender.wrong') : null}
          hint={t('sender.hint')}
          required
        >
          <Input
            value={username}
            autoComplete="off"
            placeholder="@…_bot"
            onChange={(e) => setUsername(e.target.value)}
          />
        </FormField>
        {proof.fields}
        {start.isError && !proof.told && reason !== 'invalid_bot_name' && <Refusal>{same(start.error)}</Refusal>}
      </FormDialog>
    );
  }
  const names = { from: `@${username.trim().replace(/^@/, '')}`, to: `@${start.data.to}` };
  return (
    <Dialog open onOpenChange={onClose} title={title}>
      <div className="space-y-4 text-body text-content">
        {data?.state === 'came' ? (
          <>
            <p>{t('sender.came')}</p>
            <p className="break-words font-medium text-ink">{`@${data.username} (${data.number})`}</p>
            <Button
              variant="primary"
              loading={take.isPending}
              onClick={() => take.mutate(false, { onSuccess: onClose })}
            >
              {t('bots.yes')}
            </Button>
            {take.isError && <Refusal>{same(take.error)}</Refusal>}
          </>
        ) : data?.state === 'none' ? (
          <>
            <p>{t('settings:telegram.over')}</p>
            <Button variant="primary" onClick={() => start.reset()}>
              {t('bots.again')}
            </Button>
          </>
        ) : (
          <>
            <ol className="list-decimal space-y-1.5 pl-5">
              <li>{t('sender.mode', names)}</li>
              <li>{t('sender.send', names)}</li>
            </ol>
            <CodeText copyable>{start.data.code}</CodeText>
            {data?.trouble ? (
              <Refusal>{t('settings:telegram.error.telegram_no_answer')}</Refusal>
            ) : (
              <p role="status" className="text-ink-muted">
                {t('sender.waiting')}
              </p>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
