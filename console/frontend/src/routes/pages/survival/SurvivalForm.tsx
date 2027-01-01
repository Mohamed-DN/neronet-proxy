import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { changeFailed } from '../../../services/because';
import { useChangeStandIn, type StandIn } from '../../../services/queries/standIn';
import { Button, CodeText, FormField, Input, Unsaved, WithHint } from '../../../ui';
import { ALERTS_WHERE_PATH, ROUTES } from '../../paths';
import { codeOf, Refusal, useProof } from '../FormDialog';
import { Notice } from '../../../ui/Notice';

const KEY = /^[0-9a-f]{64}$/;
const isAddress = (text: string) => /^https:\/\/[^\s/?#@]+/.test(text) && URL.canParse(text);
/** A key as it is meant, however it was copied. */
const keyOf = (text: string) => text.replace(/\s/g, '').toLowerCase();

/** What the other computer shows for the same key (KeyFingerprint in pkg/control). */
async function printOf(key: string): Promise<string> {
  const bytes = Uint8Array.from(key.match(/../g) ?? [], (two) => parseInt(two, 16));
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(sum.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return hex.match(/.{4}/g)!.join('-');
}

function Print({ of: key }: { of: string }) {
  const { t } = useTranslation('survival');
  const [print, setPrint] = useState('');
  useEffect(() => {
    let here = true;
    setPrint('');
    // Not there on a page without https, which is shown without it.
    if (KEY.test(key))
      printOf(key).then(
        (text) => here && setPrint(text),
        () => undefined
      );
    return () => {
      here = false;
    };
  }, [key]);
  return print ? <p className="break-words font-mono text-caption">{t('print', { print })}</p> : null;
}

const PARTNERS = ['judge', 'stand_in'] as const;
const NAMES = { judge: 'witness', stand_in: 'standby' } as const;

/** The addresses and keys of the two other servers, all at once: nothing half done is kept. */
export function SurvivalForm({ view, codes, onClose }: { view: StandIn; codes: boolean; onClose: () => void }) {
  const { t } = useTranslation('survival');
  const save = useChangeStandIn<object>('PUT');
  const proof = useProof(save.error, codes);
  const [before] = useState(() => ({
    judge_url: view.judge?.url ?? '',
    judge_key: view.judge?.key ?? '',
    stand_in_url: view.stand_in?.url ?? '',
    stand_in_key: view.stand_in?.key ?? '',
    days: String(view.backup_days ?? 30)
  }));
  const [values, setValues] = useState(before);
  const set = (name: keyof typeof values) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setValues((was) => ({ ...was, [name]: event.target.value }));

  const keys = { judge: keyOf(values.judge_key), stand_in: keyOf(values.stand_in_key) };
  const days = Number(values.days);
  const daysFit = Number.isInteger(days) && days >= 1 && days <= 90;
  const same =
    KEY.test(keys.judge) && (keys.judge === keys.stand_in || keys.judge === view.home?.key)
      ? true
      : KEY.test(keys.stand_in) && keys.stand_in === view.home?.key;
  const ready =
    PARTNERS.every((one) => isAddress(values[`${one}_url`].trim()) && KEY.test(keys[one])) && daysFit && !same;
  const changed = (Object.keys(values) as (keyof typeof values)[]).some((name) => values[name] !== before[name]);
  const code = codeOf(save.error);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready || save.isPending) return;
    save.mutate(
      {
        judge_url: values.judge_url.trim(),
        judge_key: keys.judge,
        stand_in_url: values.stand_in_url.trim(),
        stand_in_key: keys.stand_in,
        backup_days: days,
        ...proof.sent
      },
      { onSuccess: onClose }
    );
  };

  return (
    <form onSubmit={submit} className="space-y-6">
      {/* While the mode is on this speaks of the chat of whoever switched it on, and saving takes one's own. */}
      {!view.on && view.telegram === false && (
        <Notice role="alert">
          {t('noChat')} <Way to={ALERTS_WHERE_PATH}>{t('toChannels')}</Way>
        </Notice>
      )}
      {view.home && (
        <div className="space-y-1.5">
          <WithHint about={t('homeKey')} hint={t('homeKeyHint')}>
            <h3 className="text-body font-bold">{t('homeKey')}</h3>
          </WithHint>
          <CodeText copyable>{view.home.key}</CodeText>
          <Print of={view.home.key} />
        </div>
      )}
      {PARTNERS.map((one) => {
        const url = values[`${one}_url`];
        return (
          <fieldset
            key={one}
            className="border-t border-border pt-5 [&>:not(legend)]:clear-both [&>:not(legend)+*]:mt-4"
          >
            <legend className="float-left mb-4 w-full">
              <WithHint about={t(NAMES[one])} hint={t(`${NAMES[one]}Hint`)}>
                <span className="text-body font-bold">{t(NAMES[one])}</span>
              </WithHint>
            </legend>
            <FormField label={t('address')} error={url && !isAddress(url.trim()) ? t('addressInvalid') : null} required>
              <Input
                value={url}
                onChange={set(`${one}_url`)}
                placeholder="https://"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                maxLength={512}
              />
            </FormField>
            <FormField label={t('key')} error={keys[one] && !KEY.test(keys[one]) ? t('keyInvalid') : null} required>
              <Input
                value={values[`${one}_key`]}
                onChange={set(`${one}_key`)}
                mono
                autoComplete="off"
                spellCheck={false}
              />
            </FormField>
            <Print of={keys[one]} />
          </fieldset>
        );
      })}
      {same && <Refusal>{t('sameKey')}</Refusal>}
      <FormField label={t('days')} hint={t('daysHint')} error={daysFit ? null : t('daysInvalid')} required>
        <Input type="number" min={1} max={90} value={values.days} onChange={set('days')} />
      </FormField>
      {/* The same for everybody, whether hidden segments exist or not (ADR 0097, point 8). */}
      <p>{t('hidden')}</p>
      {KEY.test(before.stand_in_key) && KEY.test(keys.stand_in) && keys.stand_in !== before.stand_in_key && (
        <p role="alert" className="border-l-2 border-warning pl-3">
          {t('newKey')} <OnlyThere names={view.list?.left} />
        </p>
      )}
      {proof.fields}
      {save.isError && !proof.told && (
        <Refusal>
          {code === 'no_telegram_chat' ? (
            <>
              {t('noChat')} <Way to={ALERTS_WHERE_PATH}>{t('toChannels')}</Way>
            </>
          ) : code === 'second_factor_setup' ? (
            <>
              {t('noApp')} <Way to={ROUTES.account}>{t('toAccount')}</Way>
            </>
          ) : code === 'stand_in_commands' ? (
            t('isActive')
          ) : (
            changeFailed(t('failed'), save.error)
          )}
        </Refusal>
      )}
      <Unsaved when={changed && !save.isSuccess} what={t('title')} />
      <div className="flex flex-wrap gap-3">
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!ready}>
          {t(view.on ? 'save' : 'turnOn')}
        </Button>
        <Button variant="ghost" disabled={save.isPending} onClick={onClose}>
          {t('cancel')}
        </Button>
      </div>
    </form>
  );
}

/** Who is blocked on the standby server and not here, as far as it is known. */
export function OnlyThere({ names = [] }: { names?: string[] }) {
  const { t } = useTranslation('survival');
  return names.length > 0 ? (
    <strong className="break-words">{t('onlyThere', { names: names.join(', ') })}</strong>
  ) : null;
}

export function Way({ to, children }: { to: string; children: React.ReactNode }) {
  return (
    <Link to={to} className="underline underline-offset-4 focus-visible:outline-focus">
      {children}
    </Link>
  );
}
