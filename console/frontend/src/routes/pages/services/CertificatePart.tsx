import { useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { formatDate, formatDateTime } from '../../../i18n/format';
import { ApiError } from '../../../services/apiClient';
import { because } from '../../../services/because';
import {
  useCertificateLists,
  useCertificateTerms,
  useCheckCertificate,
  useDoorCertificate,
  useStartCertificate,
  useStopCertificate,
  type DoorCertificate
} from '../../../services/queries/services';
import { Button, Checkbox, CodeText, ConfirmDialog, FormField, Input, OwnPasswordField } from '../../../ui';
import { isAboutPassword } from './Refusal';
import { Hint, WithHint } from '../../../ui/Hint';

type Running = Extract<DoorCertificate, { on: true }>;

const PROBLEMS = [
  'no_cname',
  'no_caa',
  'open_caa',
  'other_caa',
  'private_ending',
  'dns_silent',
  'door_waits',
  'authority_silent',
  'authority_slow',
  'authority_answer',
  'authority_later',
  'authority_caa',
  'authority_terms',
  'authority_refused',
  'authority_account',
  'authority_name',
  'proof_unseen',
  'desec_silent',
  'desec_token',
  'desec_taken',
  'desec_rights',
  'desec_refused',
  'already_on',
  'terms'
] as const;

/** What only the person can end. Everything else is tried again without them. */
const THEIRS = [
  'no_cname',
  'no_caa',
  'open_caa',
  'other_caa',
  'private_ending',
  'authority_terms',
  'authority_account',
  'authority_name',
  'desec_refused'
];

const knownProblem = (code: string | null | undefined) => PROBLEMS.find((one) => one === code);

function Trouble({ error }: { error: unknown }) {
  const { t } = useTranslation('services');
  if (!error || isAboutPassword(error)) return null;
  const known = knownProblem(error instanceof ApiError ? error.code : null);
  return (
    <p role="alert" className="text-body text-danger">
      {known ? t(`certificate.problem.${known}`, { device: '' }) : because(t('errors.failed'), error)}
    </p>
  );
}

/** The certificate of the door (ADR 0066): how to have NeroNet get it, and how that stands. */
export function CertificatePart({ device }: { device: string }) {
  const { t, i18n } = useTranslation('services');
  const { data } = useDoorCertificate();
  const start = useStartCertificate();
  const stop = useStopCertificate();
  const [asking, setAsking] = useState(false);
  const [left, setLeft] = useState<Running['records'] | null>(null);
  const [stopping, setStopping] = useState(false);
  // An older control plane gets none.
  if (typeof data?.on !== 'boolean') return null;

  return (
    <section className="mt-6 space-y-4 border-t border-border-subtle pt-4" data-testid="certificate">
      <h3 className="text-lead font-semibold text-content">{t('certificate.title')}</h3>
      {data.on ? (
        <>
          {start.data?.on && start.data.token_forgotten === false && (
            <p role="alert" className="text-body text-danger">
              {t('certificate.forget')}
            </p>
          )}
          <State certificate={data} device={device} />
          {data.lists && <Lists lists={data.lists} />}
          <Button loading={stop.isPending} onClick={() => setStopping(true)}>
            {t('certificate.stop')}
          </Button>
          <ConfirmDialog
            open={stopping}
            onOpenChange={setStopping}
            tone="danger"
            title={t('certificate.stopTitle')}
            description={
              data.in_use && data.until
                ? t('certificate.stopBody', { date: formatDate(i18n.language, data.until) })
                : t('certificate.stopNone')
            }
            confirmLabel={t('certificate.stop')}
            onConfirm={() => {
              setStopping(false);
              stop.mutate(undefined, {
                onSuccess: () => {
                  setLeft(data.records);
                  setAsking(false);
                }
              });
            }}
          />
          <Trouble error={stop.error} />
        </>
      ) : asking ? (
        <Beginning start={start} onCancel={() => setAsking(false)} />
      ) : (
        <>
          {left ? (
            <>
              <p className="text-body text-content">{t('certificate.left')}</p>
              <Records records={left} />
              {stop.data?.token_forgotten === false && (
                <p role="alert" className="text-body text-danger">
                  {t('certificate.kept')}
                </p>
              )}
            </>
          ) : (
            <WithHint about={t('certificate.begin')} hint={t('certificate.off', { authority: data.authority, device })}>
              <Button onClick={() => setAsking(true)}>{t('certificate.begin')}</Button>
            </WithHint>
          )}
          {left && <Button onClick={() => setAsking(true)}>{t('certificate.begin')}</Button>}
        </>
      )}
    </section>
  );
}

function Beginning({ start, onCancel }: { start: ReturnType<typeof useStartCertificate>; onCancel: () => void }) {
  const { t } = useTranslation('services');
  const terms = useCertificateTerms();
  const [token, setToken] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [password, setPassword] = useState('');
  const link = 'text-body underline';
  return (
    <form
      className="max-w-xl space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate({ desec_token: token.trim(), agreed, current_password: password });
      }}
    >
      <p className="text-body text-content">{t('certificate.account')}</p>
      <a className={link} href="https://desec.io/signup" target="_blank" rel="noopener noreferrer">
        {t('certificate.open')}
      </a>
      <FormField label={t('certificate.token')} note={t('certificate.how')} required>
        <Input type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} />
      </FormField>
      {terms.data && (
        <div className="space-y-1">
          <Checkbox
            label={t('certificate.agree', { authority: terms.data.authority })}
            checked={agreed}
            onChange={(event) => setAgreed(event.target.checked)}
          />
          {terms.data.terms && (
            <a className={link} href={terms.data.terms} target="_blank" rel="noopener noreferrer">
              {t('certificate.terms')}
            </a>
          )}
        </div>
      )}
      <Trouble error={terms.error} />
      <OwnPasswordField optional value={password} onChange={setPassword} error={start.error} />
      <Trouble error={start.error} />
      <div className="flex gap-2">
        <Button type="submit" variant="primary" loading={start.isPending} disabled={!token.trim() || !agreed}>
          {t('certificate.go')}
        </Button>
        <Button onClick={onCancel}>{t('certificate.cancel')}</Button>
      </div>
    </form>
  );
}

function State({ certificate, device }: { certificate: Running; device: string }) {
  const { t, i18n } = useTranslation('services');
  const check = useCheckCertificate();
  const [password, setPassword] = useState('');
  const { problem, until, others, accepted } = certificate;
  const unseen = others.filter((r) => !accepted?.includes(r));
  const known = knownProblem(problem) ?? 'other';
  const next = certificate.next_try_at;
  const again =
    next && new Date(next) > new Date()
      ? t('certificate.later', { date: formatDateTime(i18n.language, next) })
      : t('certificate.again');
  return (
    <>
      {until && (
        <p className="text-body text-content">
          {certificate.in_use
            ? t('certificate.good', { date: formatDate(i18n.language, until) })
            : !certificate.other_key
              ? t('certificate.ready', { device })
              : certificate.door_asked
                ? t('certificate.other', { device, date: formatDateTime(i18n.language, certificate.next_try_at) })
                : t('certificate.asking', { device })}{' '}
          {certificate.in_use && <Hint about={t('certificate.title')}>{t('certificate.goodHint')}</Hint>}
        </p>
      )}
      {certificate.late && <p className="text-body text-content">{t('certificate.late', { device })}</p>}
      {problem ? (
        <p
          role="status"
          className="rounded-control border border-warning/40 bg-warning-subtle p-3 text-body text-content"
        >
          {t(`certificate.problem.${known}`, { device })}
          {certificate.detail && <> {t('certificate.said', { detail: certificate.detail })}</>}
          {!THEIRS.includes(problem) && <> {again}</>}
        </p>
      ) : (
        !until && (
          <p role="status" className="text-body text-content">
            {waitingText(t, certificate, device)}
          </p>
        )
      )}
      {(problem === 'other_caa' || (accepted && unseen.length > 0)) && (
        <div className="space-y-2 text-body text-content">
          {accepted && <p>{t('certificate.others')}</p>}
          <ul className="space-y-1">
            {unseen.map((r) => (
              <li key={r}>
                <CodeText>{r}</CodeText>
              </li>
            ))}
          </ul>
          <OwnPasswordField optional value={password} onChange={setPassword} error={check.error} />
          <Button
            loading={check.isPending}
            onClick={() => check.mutate({ accept_others: others, current_password: password })}
          >
            {t(accepted ? 'certificate.known' : 'certificate.accept')}
          </Button>
        </div>
      )}
      {(problem || !until) && (
        <>
          <p className="text-body text-content">
            {t('certificate.records')}{' '}
            <Hint about={certificate.name}>
              {t('certificate.public', { ending: certificate.name.replace(/^\*\./, '') })}
            </Hint>
          </p>
          <Records records={certificate.records} />
          <p className="text-body text-content">
            {t('certificate.below', { ending: certificate.name.replace(/^\*\./, '') })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" loading={check.isPending} onClick={() => check.mutate({})}>
              {t('certificate.check')}
            </Button>
          </div>
          <Trouble error={check.error} />
        </>
      )}
    </>
  );
}

/** Certificates for the names that somebody else got (ADR 0070). */
function Lists({ lists }: { lists: NonNullable<Running['lists']> }) {
  const { t, i18n } = useTranslation('services');
  const change = useCertificateLists();
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState('');
  const { on, seen_at: seen, strange } = lists;
  const send = (body: { watch?: boolean; known?: string[] }) =>
    change.mutate({ ...body, current_password: password }, { onSuccess: () => setAsking(false) });
  const found = on && strange.length > 0;
  return (
    <div className="space-y-2 text-body text-content" data-testid="certificate-lists">
      <WithHint about={t('certificate.lists.title')} hint={t('certificate.lists.off')}>
        <h4 className="font-semibold">{t('certificate.lists.title')}</h4>
      </WithHint>
      {found ? (
        <>
          <p role="alert" className="text-danger">
            {t('certificate.lists.found')}
          </p>
          <ul className="space-y-1">
            {strange.map((one) => (
              <li key={one.key}>
                <CodeText>{one.names.join(', ')}</CodeText>{' '}
                {t('certificate.lists.one', { issuer: one.issuer, date: formatDate(i18n.language, one.until) })}
              </li>
            ))}
          </ul>
          {lists.more && <p>{t('certificate.lists.more')}</p>}
          <p>{t('certificate.lists.what')}</p>
        </>
      ) : (
        on && (
          <p className="text-ink-muted">
            {seen
              ? t('certificate.lists.none', { date: formatDateTime(i18n.language, seen) })
              : t('certificate.lists.soon')}
          </p>
        )
      )}
      {on && lists.failing && <p>{t('certificate.lists.failing')}</p>}
      {(asking || found) && <OwnPasswordField optional value={password} onChange={setPassword} error={change.error} />}
      <div className="flex flex-wrap gap-2">
        {found && (
          <Button loading={change.isPending} onClick={() => send({ known: strange.map((one) => one.key) })}>
            {t('certificate.known')}
          </Button>
        )}
        <Button loading={change.isPending} onClick={() => (asking || found ? send({ watch: !on }) : setAsking(true))}>
          {t(on ? 'certificate.lists.stop' : 'certificate.lists.start')}
        </Button>
      </div>
      <Trouble error={change.error} />
    </div>
  );
}

const waitingText = (t: TFunction<'services'>, certificate: Running, device: string) =>
  certificate.door_asked ? t('certificate.ordering') : t('certificate.asking', { device });

export function Records({ records }: { records: Running['records'] }) {
  const { t } = useTranslation('services');
  return (
    <ul className="space-y-3">
      {records.map((record) => (
        <li key={record.type}>
          <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1 rounded-control border border-border p-3 text-body">
            {(['type', 'name', 'flags', 'tag', 'value'] as const).map(
              (field) =>
                record[field] !== undefined && (
                  <div key={field} className="contents">
                    <dt className="text-ink-muted">{t(`certificate.field.${field}`)}</dt>
                    <dd>
                      <CodeText copyable={field === 'name' || field === 'value'}>{String(record[field])}</CodeText>
                    </dd>
                  </div>
                )
            )}
          </dl>
        </li>
      ))}
    </ul>
  );
}
