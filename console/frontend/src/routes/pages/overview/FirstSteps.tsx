import { useState } from 'react';
import { CircleCheck, Circle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useAclDefaultPolicy, useAclRules } from '../../../services/queries/acl';
import { isProfileGateway, useNodes } from '../../../services/queries/nodes';
import type { MeshNode } from '../../../services/types';
import { Button, Card, CardHeader } from '../../../ui';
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
    'inline-flex min-h-9 items-center rounded-control text-body font-medium text-ink underline underline-offset-4 focus-visible:outline-focus max-xl:min-h-11';
  const action: Record<StepId, React.ReactNode> = {
    server: (
      <Button size="sm" onClick={shell.openEnroll}>
        {t('firstSteps.server.action')}
      </Button>
    ),
    gateway: (
      <Link to={ROUTES.settings} className={linkClass}>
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
    <Card className="p-4" data-testid="first-steps">
      <CardHeader
        as="h2"
        title={t('firstSteps.title')}
        description={t('firstSteps.progress', { done, total: steps.length })}
        actions={
          <Button size="sm" variant="ghost" onClick={hide}>
            {t('firstSteps.hide')}
          </Button>
        }
      />
      <ol className="mt-2 divide-y divide-border-subtle">
        {steps.map((step) => (
          <li key={step.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
            {step.done ? (
              <CircleCheck aria-hidden="true" className="h-5 w-5 shrink-0 text-success" />
            ) : (
              <Circle aria-hidden="true" className="h-5 w-5 shrink-0 text-ink-muted" />
            )}
            <div className="min-w-0 flex-1 basis-56">
              <p className="text-body font-medium text-ink">
                {t(`firstSteps.${step.id}.title`)}
                <span className="sr-only">: {t(step.done ? 'firstSteps.done' : 'firstSteps.toDo')}</span>
              </p>
              {step.id === next && <p className="text-caption text-ink-muted">{t(`firstSteps.${step.id}.body`)}</p>}
            </div>
            {!step.done && action[step.id]}
          </li>
        ))}
      </ol>
    </Card>
  );
}
