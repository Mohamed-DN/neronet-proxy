import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { policyTestFailuresOf, useCreateAclRules } from '../../../services/queries';
import type { AclPolicyTestFailure, AclRule, MeshNode } from '../../../services/types';
import { Button, Checkbox, Dialog, FormField, Select } from '../../../ui';
import { PolicyTestFailures } from '../PolicyTestsCard';
import { ImpactPanel, useImpact } from './ImpactPanel';
import { MAX_PLAN, SERVICES, deviceName, pickableDevices, planProtection, type ServiceId } from './ruleModel';

export interface ProtectDialogProps {
  onClose: () => void;
  nodes: readonly MeshNode[];
  rules: readonly AclRule[];
  defaultPolicy: 'open' | 'deny';
  /** Set when it is opened from a device's own page. */
  initialTarget?: string;
}

const toggled = <T,>(list: readonly T[], item: T) =>
  list.includes(item) ? list.filter((x) => x !== item) : [...list, item];

/**
 * "Only these devices may reach this one": the rule set people want most, and the one a raw
 * rule form gets wrong, because the first ACCEPT rule closes the whole network.
 */
export function ProtectDialog({ onClose, nodes, rules, defaultPolicy, initialTarget }: ProtectDialogProps) {
  const { t } = useTranslation('acl');
  const createRules = useCreateAclRules();
  const devices = pickableDevices(nodes);
  const [targetId, setTargetId] = useState(initialTarget ?? '');
  const [allowedIds, setAllowedIds] = useState<readonly string[]>([]);
  const [serviceIds, setServiceIds] = useState<readonly ServiceId[]>(['all']);
  const [failures, setFailures] = useState<AclPolicyTestFailure[] | null>(null);
  const [failed, setFailed] = useState(false);

  const target = devices.find((n) => n.id === targetId);
  const others = devices.filter((n) => n.id !== targetId);
  const allowed = others.filter((n) => allowedIds.includes(n.id));

  const plan = target
    ? planProtection({
        target,
        allowed,
        services: SERVICES.filter((s) => serviceIds.includes(s.id)),
        rules,
        defaultPolicy,
        describe: (kind, from) =>
          t(`protect.rule.${kind}`, { target: deviceName(target), from: from ? deviceName(from) : '' })
      })
    : null;
  // Answers come back to any port, so with only some services open the device can call nobody.
  const someServices = allowed.length === 0 || !serviceIds.includes('all');
  const noRoom = Boolean(target) && plan === null;
  const noService = allowed.length > 0 && serviceIds.length === 0;
  const tooMany = plan !== null && plan.length > MAX_PLAN;
  const planText = plan && !noService && !tooMany ? JSON.stringify(plan) : null;
  const change = useMemo(() => (planText ? { create: JSON.parse(planText) } : null), [planText]);
  const state = useImpact(change);

  const chooseService = (id: ServiceId) =>
    setServiceIds((now) => (id === 'all' ? toggled(now, id).filter((x) => x === 'all') : toggled(now, id)));

  const save = async () => {
    if (!plan || !change) return;
    setFailures(null);
    setFailed(false);
    try {
      await createRules.mutateAsync(plan);
      onClose();
    } catch (err) {
      const refused = policyTestFailuresOf(err);
      if (refused) setFailures(refused);
      else setFailed(true);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('protect.title')}
      description={t('protect.subtitle')}
      size="lg"
      footer={
        <>
          <Button onClick={onClose}>{t('form.cancelAction')}</Button>
          <Button
            variant="primary"
            onClick={save}
            loading={createRules.isPending}
            disabled={!change || state.checking}
            data-testid="protect-save"
          >
            {t('protect.save')}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <FormField label={t('protect.target')} required>
          <Select
            value={targetId}
            onValueChange={(id) => id && setTargetId(id)}
            placeholder={t('ends.choose')}
            options={devices.map((n) => ({ value: n.id, label: deviceName(n) }))}
          />
        </FormField>

        {target && (
          <>
            <fieldset>
              <legend className="text-label font-medium text-content">
                {t('protect.who', { target: deviceName(target) })}
              </legend>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {others.map((n) => (
                  <Checkbox
                    key={n.id}
                    label={deviceName(n)}
                    checked={allowedIds.includes(n.id)}
                    onChange={() => setAllowedIds((now) => toggled(now, n.id))}
                  />
                ))}
              </div>
              {allowed.length === 0 && <p className="mt-2 text-caption text-ink-muted">{t('protect.nobody')}</p>}
            </fieldset>

            {allowed.length > 0 && (
              <fieldset>
                <legend className="text-label font-medium text-content">{t('protect.what')}</legend>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {SERVICES.map((s) => (
                    <Checkbox
                      key={s.id}
                      label={t(`services.${s.id}`)}
                      checked={serviceIds.includes(s.id)}
                      disabled={s.id !== 'all' && serviceIds.includes('all')}
                      onChange={() => chooseService(s.id)}
                    />
                  ))}
                </div>
                {noService && (
                  <p role="alert" className="mt-2 text-caption text-danger">
                    {t('protect.noService')}
                  </p>
                )}
              </fieldset>
            )}

            {tooMany ? (
              <p role="alert" className="text-body text-danger">
                {t('protect.tooMany', { count: plan.length, max: MAX_PLAN })}
              </p>
            ) : noRoom ? (
              <p role="alert" className="text-body text-danger">
                {t('protect.noRoom')}
              </p>
            ) : (
              <>
                <ImpactPanel state={state} />
                <p className="text-caption text-ink-muted">
                  {t(someServices ? 'protect.outgoingNone' : 'protect.outgoing', { target: deviceName(target) })}
                </p>
              </>
            )}
          </>
        )}
        {failures && <PolicyTestFailures failures={failures} title={t('policyTests.refusedTitle')} />}
        {failed && (
          <p role="alert" className="text-body text-danger">
            {t('errors.protect')}
          </p>
        )}
      </div>
    </Dialog>
  );
}
