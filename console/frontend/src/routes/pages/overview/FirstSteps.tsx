import { useState } from 'react';
import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useAclDefaultPolicy, useAclRules } from '../../../services/queries/acl';
import { isProfileGateway, useNodes } from '../../../services/queries/nodes';
import type { MeshNode } from '../../../services/types';
import { Button, Card, CardHeader, cn } from '../../../ui';
import { settingsPath } from '../settings/cards';
import { ROUTES } from '../../paths';
import { useShell } from '../../shell';

const HIDDEN_KEY = 'neronet.firstSteps.hidden';

/** The name a device gets when nobody gave it one (routes/goBridge.js). */
const GENERATED_NAME = /^Go-Node-[0-9a-f]{8}$/i;

export type StepId = 'server' | 'gateway' | 'phone' | 'names' | 'rules';

/**
 * What a new network still needs, each step ticked by what the control plane reports and not
 * by a click. `names` appears only when there is a device to name.
 */
export function firstSteps(nodes: readonly MeshNode[], hasRules: boolean): Array<{ id: StepId; done: boolean }> {
  const unnamed = nodes.some((n) => GENERATED_NAME.test(n.name ?? ''));
  return [
    { id: 'server', done: nodes.some((n) => n.device_kind !== 'profile') },
    { id: 'gateway', done: nodes.some((n) => isProfileGateway(n)) },
    { id: 'phone', done: nodes.some((n) => n.device_kind === 'profile') },
    ...(unnamed ? [{ id: 'names' as const, done: false }] : []),
    { id: 'rules', done: hasRules }
  ];
}

function readHidden(): boolean {
  try {
    return localStorage.getItem(HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

/** Shown on the overview to the people who run the network, until it is set up or put away. */
export function FirstSteps() {
  const { t } = useTranslation('overview');
  const shell = useShell();
  const nodes = useNodes();
  const rules = useAclRules();
  const policy = useAclDefaultPolicy();
  const [hidden, setHidden] = useState(readHidden);

  // Until everything has been read a step could look undone that is done.
  if (hidden || !nodes.data || !rules.data || !policy.data) return null;
  const hasRules = (rules.data.rules ?? []).some((r) => r.enabled !== false) || policy.data.default_policy === 'deny';
  const steps = firstSteps(nodes.data, hasRules);
  const done = steps.filter((s) => s.done).length;
  if (done === steps.length) return null;
  const next = steps.find((s) => !s.done)?.id;

  const hide = () => {
    setHidden(true);
    try {
      localStorage.setItem(HIDDEN_KEY, '1');
    } catch {
      // Private browsing can refuse storage: the card is back at the next visit.
    }
  };

  const linkClass =
    'inline-flex min-h-9 items-center rounded-control text-body font-semibold text-ink underline decoration-2 underline-offset-4 focus-visible:outline-focus max-xl:min-h-11';
  const action: Record<StepId, React.ReactNode> = {
    server: (
      <Button size="sm" onClick={shell.openEnroll}>
        {t('firstSteps.server.action')}
      </Button>
    ),
    gateway: (
      <Link to={settingsPath('gateway')} className={linkClass}>
        {t('firstSteps.gateway.action')}
      </Link>
    ),
    phone: (
      <Link to={ROUTES.meAdd} className={linkClass}>
        {t('firstSteps.phone.action')}
      </Link>
    ),
    names: (
      <Link to={ROUTES.nodes} className={linkClass}>
        {t('firstSteps.names.action')}
      </Link>
    ),
    rules: (
      <Link to={ROUTES.acls} className={linkClass}>
        {t('firstSteps.rules.action')}
      </Link>
    )
  };

  return (
    <Card data-testid="first-steps">
      <CardHeader
        as="h2"
        title={t('firstSteps.title')}
        hint={t('firstSteps.progress', { done, total: steps.length })}
        actions={
          <Button size="sm" variant="ghost" onClick={hide}>
            {t('firstSteps.hide')}
          </Button>
        }
      />
      {/* A line of steps: laid as far as the work has come, dashed from there on. */}
      <ol className="flex max-lg:flex-col">
        {steps.map((step, index) => {
          const last = index === steps.length - 1;
          return (
            <li key={step.id} className="relative flex-1 max-lg:pb-5 max-lg:pl-9 lg:pr-6 lg:pt-9 last:max-lg:pb-0">
              {!last && (
                <span
                  aria-hidden="true"
                  className={cn(
                    'absolute border-ink max-lg:bottom-0 max-lg:left-[9px] max-lg:top-3 max-lg:border-l-4 lg:left-3 lg:right-0 lg:top-[9px] lg:border-t-4',
                    !step.done && 'border-dotted border-border-strong'
                  )}
                />
              )}
              <span
                aria-hidden="true"
                className={cn(
                  'absolute left-0 top-0 flex h-[22px] w-[22px] items-center justify-center rounded-pill border-4',
                  step.done ? 'border-ink bg-ink text-sheet' : 'bg-plate',
                  step.id === next ? 'border-ink bg-signal' : !step.done && 'border-border-strong'
                )}
              >
                {step.done && <Check className="h-3.5 w-3.5" strokeWidth={3.5} />}
              </span>
              <p className={cn('text-body text-ink', step.done ? 'font-medium' : 'font-bold')}>
                {t(`firstSteps.${step.id}.title`)}
                <span className="sr-only">: {t(step.done ? 'firstSteps.done' : 'firstSteps.toDo')}</span>
              </p>
              {step.id === next && (
                <p className="mt-1 max-w-[40ch] text-caption text-ink-muted">{t(`firstSteps.${step.id}.body`)}</p>
              )}
              {!step.done && <div className="mt-1">{action[step.id]}</div>}
            </li>
          );
        })}
      </ol>
    </Card>
  );
}
