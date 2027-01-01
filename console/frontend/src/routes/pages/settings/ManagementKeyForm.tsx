import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { changeFailed } from '../../../services/because';
import {
  MANAGE_AREAS,
  useLookAtProgram,
  useMakeManageKey,
  type ManageAbilities,
  type ManageArea,
  type ManageLevel
} from '../../../services/queries/manageKeys';
import { FormField, Input, Segmented, Select, WithHint, useToast } from '../../../ui';
import { ROUTES } from '../../paths';
import { Refusal, codeOf, useProof } from '../FormDialog';

const AREAS = Object.keys(MANAGE_AREAS) as ManageArea[];
const DAYS = ['1', '7', '30', '90', '365', 'none'] as const;
const CODE_LENGTH = 8;
const lettersOf = (code: string) => code.replace(/[\s-]/g, '');

/**
 * The form of a key for a program that manages the network: which program, for how long, and what it may prepare (ADR
 * 0108). What it gives goes into the dialog of every new key, which stays the same one when the kind is changed.
 */
export function useManagementKeyForm(codes: boolean, onClose: () => void) {
  const { t } = useTranslation(['manage', 'settings']);
  const { notify } = useToast();
  const look = useLookAtProgram();
  const make = useMakeManageKey();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [days, setDays] = useState<(typeof DAYS)[number]>('90');
  const [can, setCan] = useState<ManageAbilities>({});
  const proof = useProof(make.error, codes);

  const program = look.data;
  const reason = codeOf(make.error);
  const refusal = reason && t(`errors.${reason}`, '');
  const aboutCode = ['no_such_code', 'another_program'].includes(reason);
  const lookFailed =
    look.isError &&
    (codeOf(look.error) === 'no_such_code' ? t('errors.no_such_code') : changeFailed(t('settings:failed'), look.error));

  const typed = (next: string) => {
    setCode(next);
    make.reset();
    look.reset();
    if (lettersOf(next).length === CODE_LENGTH) look.mutate(next);
  };
  const choose = (area: ManageArea, level: ManageLevel | 'none') =>
    setCan(({ [area]: _was, ...rest }) => (level === 'none' ? rest : { ...rest, [area]: level }));

  return {
    busy: make.isPending,
    ready: Boolean(program) && name.trim() !== '' && Object.keys(can).length > 0,
    onSubmit: () =>
      program &&
      make.mutate(
        {
          name: name.trim(),
          can,
          days: days === 'none' ? null : Number(days),
          code,
          fingerprint: program.fingerprint,
          ...proof.sent
        },
        {
          onSuccess: () => {
            notify(t('made', { name: name.trim() }), { tone: 'success' });
            onClose();
          },
          // The code is over, or of another program: the words on the page are not to be trusted any more.
          onError: (error) => ['no_such_code', 'another_program'].includes(codeOf(error)) && look.reset()
        }
      ),
    fields: (
      <>
        <FormField label={t('code')} hint={t('codeHint')} error={aboutCode ? refusal : lookFailed || null} required>
          <Input
            value={code}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={16}
            onChange={(e) => typed(e.target.value)}
          />
        </FormField>
        <div role="status">
          {program && (
            <dl className="rounded-control bg-surface-sunken px-4 py-3">
              <dt className="text-label font-semibold text-content">{t('words')}</dt>
              <dd className="mt-1 font-mono text-h3 font-bold text-content">{program.words.join(' ')}</dd>
              <dd className="mt-1 text-body text-content">{t('compare')}</dd>
              <dd className="text-body text-muted">{t('from', { address: program.from })}</dd>
            </dl>
          )}
        </div>
        <FormField label={t('name')} required>
          <Input value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
        </FormField>
        <FormField label={t('expiry')} hint={t('expiryHint')}>
          <Select
            value={days}
            onValueChange={(next) => setDays(next as (typeof DAYS)[number])}
            options={DAYS.map((value) => ({ value, label: t(`days.${value}`) }))}
          />
        </FormField>
        <fieldset>
          <legend className="mb-1 text-label font-semibold text-content">
            <WithHint about={t('may')} hint={t('mayHint')}>
              {t('may')}
            </WithHint>
          </legend>
          <ul className="divide-y divide-border-subtle">
            {AREAS.map((area) => (
              <li key={area} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                <WithHint about={t(`area.${area}`)} hint={t(`areaHint.${area}`)}>
                  <span>{t(`area.${area}`)}</span>
                </WithHint>
                <Segmented<ManageLevel | 'none'>
                  label={t(`area.${area}`)}
                  value={can[area] ?? 'none'}
                  onChange={(level) => choose(area, level)}
                  options={(MANAGE_AREAS[area]
                    ? (['none', 'read', 'write'] as const)
                    : (['none', 'read'] as const)
                  ).map((value) => ({ value, label: t(`level.${value}`) }))}
                />
              </li>
            ))}
          </ul>
        </fieldset>
        <p className="rounded-control bg-surface-sunken p-3">
          {t('waits')} {name.trim() ? t('leaves', { name: name.trim() }) : t('leavesProgram')}
        </p>
        {proof.fields}
        {make.isError && !proof.told && !aboutCode && (
          <Refusal>
            {refusal || changeFailed(t('settings:failed'), make.error)}{' '}
            {reason === 'second_factor_setup' && (
              <Link to={ROUTES.account} className="underline underline-offset-4 focus-visible:outline-focus">
                {t('settings:programs.toAccount')}
              </Link>
            )}
          </Refusal>
        )}
      </>
    )
  };
}
