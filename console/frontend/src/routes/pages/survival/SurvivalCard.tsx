import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { CommandBlock } from '../../../devices/CommandBlock';
import { formatDateTime, formatTime } from '../../../i18n/format';
import { because, changeFailed } from '../../../services/because';
import {
  standInState,
  standsIn,
  useChangeStandIn,
  useMakeStandInCodes,
  useStandIn,
  type Partner,
  type StandIn,
  type StandInState
} from '../../../services/queries/standIn';
import type { ConsoleUser } from '../../../services/session';
import {
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  Dialog,
  ErrorState,
  isAboutPassword,
  ReloadFailed,
  Skeleton,
  StatusBadge,
  WithHint,
  type Status
} from '../../../ui';
import { ALERTS_WHERE_PATH, ROUTES } from '../../paths';
import { codeOf, FormDialog, Refusal, useProof } from '../FormDialog';
import { AfterSurvival } from './AfterSurvival';
import { OnlyThere, SurvivalForm, Way } from './SurvivalForm';

const TONE: Record<StandInState, Status> = {
  off: 'not-measured',
  test: 'unknown',
  settingUp: 'unknown',
  ready: 'ok',
  question: 'warning',
  active: 'warning',
  returning: 'warning',
  notReady: 'warning'
};

/** What is refused with a code of its own; anything else by its kind. */
function Refused({ error }: { error: unknown }) {
  const { t } = useTranslation('survival');
  const code = codeOf(error);
  return (
    <Refusal>
      {code === 'second_factor_setup' ? (
        <>
          {t('noApp')} <Way to={ROUTES.account}>{t('toAccount')}</Way>
        </>
      ) : code === 'stand_in_commands' ? (
        t('isActive')
      ) : (
        changeFailed(t('failed'), error)
      )}
    </Refusal>
  );
}

/** New codes, or a test: both want the own password and a code. */
function ProofDialog({ what, codes, onClose }: { what: 'codes' | 'test'; codes: boolean; onClose: () => void }) {
  const { t } = useTranslation('survival');
  const make = useMakeStandInCodes();
  const test = useChangeStandIn<object>('POST', '/drill');
  const { error, isPending } = what === 'codes' ? make : test;
  const proof = useProof(error, codes);
  if (make.data)
    return (
      <Dialog
        open
        closable={false}
        onOpenChange={() => {}}
        title={t('codes')}
        description={t('madeBody')}
        footer={<Button onClick={onClose}>{t('saved')}</Button>}
      >
        <CommandBlock label={t('codes')}>{make.data.join('\n')}</CommandBlock>
      </Dialog>
    );
  return (
    <FormDialog
      title={t(what === 'codes' ? 'makeCodes' : 'startTest')}
      action={t(what === 'codes' ? 'makeCodes' : 'startTest')}
      busy={isPending}
      ready
      onSubmit={() => (what === 'codes' ? make.mutate(proof.sent) : test.mutate(proof.sent, { onSuccess: onClose }))}
      onClose={onClose}
    >
      <p>{t(what === 'codes' ? 'makeCodesBody' : 'startTestBody')}</p>
      {proof.fields}
      {error && !proof.told ? <Refused error={error} /> : null}
    </FormDialog>
  );
}

/** One of the lines of the card: what it is, how it is, and what can be done about it. */
function Line({ name, hint, children }: { name: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 py-3">
      <dt className="w-full font-medium md:w-56">
        {hint ? (
          <WithHint about={name} hint={hint}>
            {name}
          </WithHint>
        ) : (
          name
        )}
      </dt>
      <dd className="flex min-w-0 flex-1 flex-wrap items-center gap-3">{children}</dd>
    </div>
  );
}

function PartnerLine({ of: partner, name, hint }: { of: Partner; name: string; hint: string }) {
  const { t, i18n } = useTranslation('survival');
  const { trouble, heard_at: heard } = partner;
  return (
    <Line name={name} hint={hint}>
      <span className="mr-auto min-w-0">
        <span className="block break-all">{partner.url.replace(/^https:\/\//, '')}</span>
        <span className="block text-caption text-ink-muted">
          {heard ? t('heard', { when: formatDateTime(i18n.language, heard) }) : t('never')}
        </span>
      </span>
      {trouble ? (
        <StatusBadge status="warning" label={t(`trouble.${trouble}`)} />
      ) : (
        heard && <StatusBadge status="ok" label={t('connected')} />
      )}
    </Line>
  );
}

function On({
  view,
  state,
  act
}: {
  view: StandIn;
  state: StandInState;
  act: (what: 'codes' | 'test' | 'end') => void;
}) {
  const { t, i18n } = useTranslation('survival');
  const endTest = useChangeStandIn('DELETE', '/drill');
  const left = view.codes?.left ?? 0;
  return (
    <>
      <dl className="divide-y divide-border">
        {view.judge && <PartnerLine of={view.judge} name={t('witness')} hint={t('witnessHint')} />}
        {view.stand_in && <PartnerLine of={view.stand_in} name={t('standby')} hint={t('standbyHint')} />}
        {view.devices && (
          <Line name={t('devices')} hint={t('devicesHint')}>
            {t('of', { some: view.devices.able, all: view.devices.all })}
          </Line>
        )}
        <Line name={t('codes')} hint={t('codesHint')}>
          <span className="mr-auto min-w-0">
            {left > 0 ? t('codesLeft', { count: left }) : <span className="text-warning">{t('noCodes')}</span>}
          </span>
          {/* The standby server hears of new ones only while this server commands and speaks. */}
          {['ready', 'notReady', 'settingUp'].includes(state) && (
            <Button size="sm" variant="secondary" onClick={() => act('codes')}>
              {t('makeCodes')}
            </Button>
          )}
        </Line>
        {(state === 'ready' || state === 'test') && (
          <Line name={t('test')}>
            <span className="mr-auto">
              {state === 'test' && t('testUntil', { when: formatTime(i18n.language, view.drill_until) })}
            </span>
            {state === 'test' ? (
              <Button size="sm" variant="secondary" loading={endTest.isPending} onClick={() => endTest.mutate()}>
                {t('endTest')}
              </Button>
            ) : (
              <Button size="sm" variant="secondary" onClick={() => act('test')}>
                {t('startTest')}
              </Button>
            )}
          </Line>
        )}
      </dl>
      {endTest.isError && <Refusal>{because(t('failed'), endTest.error)}</Refusal>}
      {view.list?.trouble === 'other_judge' && (
        <p role="alert" className="border-l-2 border-warning pl-3">
          {t('oldBlocks')} <OnlyThere names={view.list.left} />
        </p>
      )}
      {view.telegram === false && (
        <p role="alert" className="border-l-2 border-warning pl-3">
          {t('chatGone')} <Way to={ALERTS_WHERE_PATH}>{t('toChannels')}</Way>
        </p>
      )}
    </>
  );
}

/** Another server keeps the network going while this one is dark (ADR 0097). For whoever runs the platform. */
export default function SurvivalCard({ user }: { user: ConsoleUser | null }) {
  const { t } = useTranslation('survival');
  const navigate = useNavigate();
  const read = useStandIn();
  const prepare = useChangeStandIn('POST', '/prepare');
  const turnOff = useChangeStandIn<object>('DELETE');
  const [open, setOpen] = useState<'form' | 'codes' | 'test' | 'end' | null>(null);
  const codes = Boolean(user?.totp_enabled);
  const view = read.data;

  if (!view)
    return (
      <Card>
        <CardHeader as="h2" title={t('title')} hint={t('hint')} />
        {read.isError ? (
          <ErrorState title={t('loadError')} error={read.error} onRetry={() => void read.refetch()} />
        ) : (
          <Skeleton lines={4} />
        )}
      </Card>
    );

  const state = standInState(view);
  const setUp = () =>
    view.prepared ? setOpen('form') : prepare.mutate(undefined, { onSuccess: () => setOpen('form') });
  // Switching on would be refused, so the first step is the only one offered.
  const noChat = !view.on && view.telegram === false;
  const ending = view.judge_still_on ? 'ignore' : 'turnOff';

  return (
    <div className="space-y-6">
      {read.isError && <ReloadFailed title={t('loadError')} error={read.error} onRetry={() => void read.refetch()} />}
      <Card>
        <CardHeader
          as="h2"
          title={t('title')}
          hint={t('hint')}
          // Without an answer it is not known how it stands now.
          actions={!read.isError && <StatusBadge status={TONE[state]} label={t(`state.${state}`)} />}
        />
        <div className="space-y-4 text-body text-content">
          {open === 'form' ? (
            <SurvivalForm view={view} codes={codes} onClose={() => setOpen(null)} />
          ) : (
            <>
              {view.on && <On view={view} state={state} act={setOpen} />}
              {view.judge_still_on && (
                <p role="alert" className="border-l-2 border-warning pl-3">
                  {t('stillOn')}
                </p>
              )}
              {noChat && <p>{t('noChat')}</p>}
              {prepare.isError && <Refusal>{changeFailed(t('failed'), prepare.error)}</Refusal>}
              <div className="flex flex-wrap gap-3">
                {noChat && (
                  <Button variant="primary" onClick={() => void navigate(ALERTS_WHERE_PATH)}>
                    {t('toChannels')}
                  </Button>
                )}
                {!noChat && !standsIn(view) && (
                  <Button variant={view.on ? 'secondary' : 'primary'} loading={prepare.isPending} onClick={setUp}>
                    {t(view.on ? 'edit' : 'setUp')}
                  </Button>
                )}
                {(view.on || view.judge_still_on) && !standsIn(view) && (
                  <Button
                    variant="secondary"
                    onClick={() => {
                      turnOff.reset();
                      setOpen('end');
                    }}
                  >
                    {t(ending)}
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      </Card>
      <AfterSurvival view={view} />
      {(open === 'codes' || open === 'test') && <ProofDialog what={open} codes={codes} onClose={() => setOpen(null)} />}
      <ConfirmDialog
        open={open === 'end'}
        onOpenChange={(next) => !next && !turnOff.isPending && setOpen(null)}
        title={t(`${ending}Title`)}
        description={t(`${ending}Body`)}
        confirmLabel={t(ending)}
        busy={turnOff.isPending}
        askPassword
        passwordError={turnOff.error}
        onConfirm={(password) => turnOff.mutate({ current_password: password }, { onSuccess: () => setOpen(null) })}
      >
        {ending === 'turnOff' && (view.list?.missing || view.list?.trouble) && (
          <p role="alert" className="border-l-2 border-warning pl-3">
            {t('offEnds')} <OnlyThere names={view.list.left} />
          </p>
        )}
        {turnOff.isError && !isAboutPassword(turnOff.error) && <Refused error={turnOff.error} />}
      </ConfirmDialog>
    </div>
  );
}
