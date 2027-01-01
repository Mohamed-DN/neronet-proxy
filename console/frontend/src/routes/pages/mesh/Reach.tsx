import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router';

import AuthContext from '../../../context/AuthContext';
import { formatRelativeTime } from '../../../i18n/format';
import { because } from '../../../services/because';
import { groupName } from '../../../services/groupName';
import { usePeople } from '../../../services/queries/members';
import { useServiceCheck, useWake, type PersonsWay } from '../../../services/queries/serviceCheck';
import { useGiveAccess, useServices } from '../../../services/queries/services';
import { Button, Card, ConfirmDialog, FormField, Select, Skeleton, StationSymbol, cn } from '../../../ui';
import { ROUTES, nodePath } from '../../paths';
import { Refusal } from '../services/Refusal';
import { LENGTHS } from '../services/serviceModel';
import { STOPS, endOf, type Repair, type Stop } from './reachModel';
import './Reach.css';

/** What the way concerns on the map: the device it starts from, the computer, and whether it is closed between them. */
export interface ReachMark {
  from: string;
  to: string;
  closed: boolean;
}

/** A sleeping computer needs up to 90 seconds. */
const WAKING_MS = 120_000;
const LOOK_AGAIN_MS = 8_000;

const PAGES: Partial<Record<Repair, string>> = {
  devices: ROUTES.nodes,
  rules: ROUTES.acls,
  subnets: ROUTES.subnets,
  services: ROUTES.services
};

interface Marking {
  onMark: (mark: ReachMark | null) => void;
}

/** Whether a person gets to a service, and the stop where the way ends (ADR 0093). Both stand in the address. */
export default function Reach(marking: Marking) {
  // `services` has the words of a refused access: fetched here, or the question would wait for them.
  const { t } = useTranslation(['reach', 'services']);
  const [params, setParams] = useSearchParams();
  const people = usePeople(useContext(AuthContext)?.user);
  const services = useServices(true, false).data ?? [];
  const picker = (key: 'person' | 'service', options: { value: string; label: string }[]) => (
    <FormField label={t(key)}>
      <Select
        value={options.find((o) => o.value === params.get(key))?.value ?? ''}
        placeholder={t('choose')}
        options={options}
        onValueChange={(value) => {
          if (!value) return;
          const next = new URLSearchParams(params);
          next.set(key, value);
          setParams(next);
        }}
      />
    </FormField>
  );
  const person = params.get('person');
  const service = params.get('service');

  return (
    <Card className="mb-4">
      <div className="grid grid-cols-1 gap-4 sm:max-w-2xl sm:grid-cols-2">
        {picker(
          'person',
          people.map((p) => ({ value: p.id, label: p.username })).sort((a, b) => a.label.localeCompare(b.label))
        )}
        {picker(
          'service',
          services.map((s) => ({ value: s.id, label: s.name }))
        )}
      </div>
      {person && service && (
        <Way
          key={`${person} ${service}`}
          person={person}
          service={service}
          name={services.find((s) => s.id === service)?.name ?? ''}
          {...marking}
        />
      )}
    </Card>
  );
}

function Way({ person, service, name, onMark }: Marking & { person: string; service: string; name: string }) {
  const { t, i18n } = useTranslation('reach');
  const navigate = useNavigate();
  const { begin, found, error } = useServiceCheck<PersonsWay>(service, person);
  const give = useGiveAccess();
  const wake = useWake(service);
  const [asking, setAsking] = useState(false);
  const [wokenAt, setWokenAt] = useState(0);
  const again = useRef<HTMLButtonElement>(null);
  const { mutate: look } = begin;
  useEffect(() => look(), [look]);

  // While it is looked at again, what was found before stays.
  const last = useRef(found);
  // A server from before this question answers about whoever asks: that is no answer here.
  if (found?.person) last.current = found;
  const way = last.current;
  const end = way && endOf(way);
  const waking = wokenAt > 0 && Date.now() - wokenAt < WAKING_MS && end?.at === 'program' && !!way?.computer.wakes;

  // What was woken is looked at again by itself until it answers.
  const silent = found?.program === 'silent' ? found.id : null;
  useEffect(() => {
    if (!wokenAt || !silent || Date.now() - wokenAt > WAKING_MS) return;
    const timer = window.setTimeout(() => look(), LOOK_AGAIN_MS);
    return () => window.clearTimeout(timer);
  }, [wokenAt, silent, look]);

  const from = way?.via ?? null;
  const to = way?.computer.id;
  const closed = end?.at === 'access';
  useEffect(() => {
    onMark(from && to ? { from, to, closed } : null);
    return () => onMark(null);
  }, [onMark, from, to, closed]);

  const failure = (error || (found && !found.person)) && !begin.isPending && (
    <p role="alert" className="mt-3 text-body text-danger">
      {because(t('failed'), error)}
    </p>
  );
  const retry = (
    <Button ref={again} loading={begin.isPending || end?.why === 'asked'} onClick={() => look()}>
      {t('again')}
    </Button>
  );
  if (!way || !to) {
    return (
      <div className="mt-5 space-y-3">
        {failure || <Skeleton lines={3} />}
        {failure && retry}
      </div>
    );
  }

  const device = way.devices.find((d) => d.id === from);
  const who = way.person.name;
  const label: Record<Stop, string> = {
    device: device?.name ?? t('none'),
    access:
      way.access
        .map((a) => t(`from.${a.subject}`, { name: groupName({ name: a.name ?? '', follows: a.follows }) }))
        .join(', ') || t('none'),
    computer: way.computer.name,
    program: name
  };
  const endsAt = end ? STOPS.indexOf(end.at) : STOPS.length;
  const heard = end?.why === 'away' ? device?.heard : end?.why === 'off' ? way.computer.since : undefined;

  const repair = (what: Repair) => {
    if (what === 'allow') {
      give.reset();
      setAsking(true);
    } else if (what === 'wake') wake.mutate(way.id, { onSuccess: () => setWokenAt(Date.now()) });
    else navigate(what === 'device' ? nodePath(end?.node ?? '') : (PAGES[what] ?? ROUTES.nodes));
  };

  const ending = end && (
    <div className="reach-end">
      <p className="text-body text-ink">
        {t(`why.${waking ? 'waking' : end.why}`, {
          who,
          name,
          device: device?.name,
          computer: way.computer.name,
          rule: way.rule?.description,
          devices: way.outdated?.join(', ')
        })}
        {heard && ` ${t('heard', { ago: formatRelativeTime(i18n.language, heard) })}`}
      </p>
      {end.repair && !waking && (
        <Button
          variant="primary"
          className="mt-3"
          loading={wake.isPending}
          onClick={() => end.repair && repair(end.repair)}
        >
          {t(`do.${end.repair}`)}
        </Button>
      )}
      {wake.error && !waking && (
        <p role="alert" className="mt-2 text-body text-danger">
          {because(t('wakeFailed'), wake.error)}
        </p>
      )}
    </div>
  );

  return (
    <div className="mt-5">
      <ol aria-label={t('way', { who, name })} aria-live="polite" className="reach">
        {STOPS.map((stop, i) => {
          const state = i < endsAt ? 'passed' : i > endsAt ? 'later' : end?.open || waking ? 'open' : 'end';
          return (
            <li key={stop} data-stop={stop} data-state={state} className="reach-stop">
              <span
                className={cn(
                  'reach-track',
                  state === 'passed'
                    ? 'text-ink'
                    : state === 'end'
                      ? end?.barred
                        ? 'text-danger'
                        : 'text-warning'
                      : 'text-border-strong'
                )}
              >
                <StationSymbol
                  size={28}
                  kind={
                    state === 'passed'
                      ? 'service'
                      : state === 'end'
                        ? end?.barred
                          ? 'blocked'
                          : 'interrupted'
                        : 'unmeasured'
                  }
                />
              </span>
              <div className="min-w-0">
                <p className="text-caption text-ink-muted">{t(`stop.${stop}`)}</p>
                <p className="break-words text-lead font-bold text-ink">
                  {label[stop]}
                  <span className="sr-only">, {t(`state.${state}`)}</span>
                </p>
                {i === endsAt && ending}
              </div>
            </li>
          );
        })}
      </ol>
      <div className="mt-4 flex flex-wrap items-center gap-4">
        {!end && (
          <p role="status" className="inline-flex items-center gap-2 text-lead font-bold text-ink">
            <StationSymbol kind="service" size={20} className="text-success" />
            {t('why.well')}
          </p>
        )}
        {retry}
      </div>
      {failure}
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('allow.title', { who, name })}
        description={t('allow.body')}
        confirmLabel={t('do.allow')}
        busy={give.isPending}
        // The button that opened it goes away with the repair.
        returnFocus={() => again.current}
        onConfirm={() =>
          give.mutate(
            { service, access: [{ subject: 'user', id: person, minutes: LENGTHS.week }] },
            {
              onSuccess: () => {
                setAsking(false);
                look();
              }
            }
          )
        }
      >
        <Refusal error={give.error} />
      </ConfirmDialog>
    </div>
  );
}
