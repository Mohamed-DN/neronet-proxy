import { useEffect, useState } from 'react';
import { ArrowRight, Check, Scissors } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { because } from '../../../services/because';
import { useAclImpact } from '../../../services/queries';
import type { AclChange, AclImpact, AclImpactPair, OwnDevicesChange } from '../../../services/types';
import { Button } from '../../../ui';
import { openWords } from './words';

const FIRST_SHOWN = 6;

/** The change once it has stopped changing, so that typing a port does not ask four times. */
function useSettled<T>(change: T | null): T | null {
  const text = change ? JSON.stringify(change) : null;
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), 250);
    return () => clearTimeout(timer);
  }, [text]);
  // While the two differ the last answer is about something else: ask nothing, show "checking".
  return settled && settled === text ? (JSON.parse(settled) as T) : null;
}

export interface ImpactState {
  impact: AclImpact | undefined;
  checking: boolean;
  /** Why it could not be worked out, if it could not. */
  error: unknown;
}

/** What saving `change` would do to the devices. Null while the form cannot be saved anyway. */
export function useImpact(change: AclChange | OwnDevicesChange | null, path?: string): ImpactState {
  const settled = useSettled(change);
  const query = useAclImpact(settled, path);
  return {
    impact: settled ? query.data : undefined,
    checking: change !== null && (settled === null || query.isFetching),
    error: settled !== null && query.isError ? query.error : null
  };
}

/** How many connections would be cut, or null when nobody has worked it out. */
export function lostCount({ impact }: ImpactState): number | null {
  return impact?.computed ? impact.summary.losing : null;
}

function PairLine({ pair }: { pair: AclImpactPair }) {
  const { t } = useTranslation('acl');
  const cut = pair.lost.length > 0;
  const outcome =
    pair.after === 'none'
      ? t('impact.nothingLeft')
      : pair.after === 'all'
        ? t('impact.everythingOpen')
        : t('impact.only', { list: openWords(t, pair.still_open) });
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-1.5 text-body">
      {cut ? (
        <Scissors aria-hidden="true" className="h-3.5 w-3.5 shrink-0 self-center text-danger" />
      ) : (
        <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0 self-center text-success" />
      )}
      <span className="font-medium text-ink">{pair.source.name}</span>
      <ArrowRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 self-center text-ink-muted" />
      <span className="sr-only">{t('impact.to')}</span>
      <span className="font-medium text-ink">{pair.destination.name}</span>
      <span className="text-ink-muted">{outcome}</span>
    </li>
  );
}

export interface ImpactPanelProps {
  state: ImpactState;
  /** The rule also decides what goes out to the internet, which the list of devices cannot show. */
  internet?: boolean;
}

/**
 * Under a rule form: who would stop reaching whom. The first rule on an open network cuts
 * everything it does not name, which no form field shows.
 */
export function ImpactPanel({ state, internet = false }: ImpactPanelProps) {
  const { t } = useTranslation('acl');
  const [all, setAll] = useState(false);
  const { impact, checking, error } = state;

  let body: React.ReactNode;
  if (error) {
    body = (
      <p role="alert" className="text-body text-danger">
        {because(t('impact.failed'), error)}
      </p>
    );
  } else if (!impact) {
    body = <p className="text-body text-ink-muted">{checking ? t('impact.checking') : t('impact.incomplete')}</p>;
  } else if (!impact.computed) {
    body = (
      <p className="text-body text-ink-muted">
        {impact.reason === 'too_complex' ? t('impact.tooComplex') : t('impact.tooMany', { count: impact.devices })}
      </p>
    );
  } else {
    const { losing, gaining, unchanged, pairs } = impact.summary;
    const shown = all ? impact.changes : impact.changes.slice(0, FIRST_SHOWN);
    body = (
      <>
        <p className="text-body font-medium text-ink">
          {[
            losing > 0 && t('impact.losing', { count: losing }),
            gaining > 0 && t('impact.gaining', { count: gaining }),
            losing + gaining === 0 && t('impact.nothing')
          ]
            .filter(Boolean)
            .join(' ')}
          {(losing > 0 || gaining > 0) && unchanged > 0 && (
            <span className="font-normal text-ink-muted"> {t('impact.unchanged', { count: unchanged, pairs })}</span>
          )}
        </p>
        {shown.length > 0 && (
          <ul className="divide-y divide-rule/60">
            {shown.map((pair) => (
              <PairLine key={`${pair.source.id} ${pair.destination.id}`} pair={pair} />
            ))}
          </ul>
        )}
        {!all && impact.changes.length > FIRST_SHOWN && (
          <Button type="button" variant="secondary" size="sm" onClick={() => setAll(true)}>
            {t('impact.showAll', { count: impact.changes.length })}
          </Button>
        )}
        {impact.truncated && all && <p className="text-caption text-ink-muted">{t('impact.truncated')}</p>}
      </>
    );
  }

  return (
    <section
      aria-label={t('impact.title')}
      aria-live="polite"
      aria-busy={checking}
      data-testid="acl-impact"
      className="space-y-2 rounded-plate border border-rule bg-sheet p-4"
    >
      <h3 className="text-caption text-ink-muted">{t('impact.title')}</h3>
      {body}
      {impact?.every_organization && <p className="text-body text-warning">{t('impact.everyOrganization')}</p>}
      {impact && internet && <p className="text-caption text-ink-muted">{t('impact.internet')}</p>}
    </section>
  );
}
