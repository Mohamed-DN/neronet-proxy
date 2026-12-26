import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { AclRule, MeshNode } from '../../../services/types';
import { FormField, Input, Segmented, Select, Switch } from '../../../ui';
import { EndField } from './EndField';
import {
  LAST_PORT,
  SERVICES,
  destinationOf,
  groupIdOf,
  isAddressRange,
  serviceOf,
  sourceOf,
  trafficOf,
  type Protocol,
  type NamedGroup,
  type RuleDraft
} from './ruleModel';

const CUSTOM = 'custom';

/** A new rule names nobody until somebody is chosen: a default of "everyone" gets saved by accident. */
export function newRule(priority: number): RuleDraft {
  return {
    priority,
    source_cidr: '',
    destination_cidr: '',
    protocol: 'ALL',
    port_start: 0,
    port_end: LAST_PORT,
    action: 'ACCEPT',
    description: '',
    enabled: true
  };
}

export function draftOf(rule: AclRule): RuleDraft {
  return {
    priority: rule.priority ?? 100,
    source_cidr: sourceOf(rule),
    destination_cidr: destinationOf(rule),
    ...trafficOf(rule),
    action: String(rule.action).toUpperCase() === 'DROP' ? 'DROP' : 'ACCEPT',
    description: rule.description || '',
    enabled: rule.enabled ?? true
  };
}

export type RuleProblem = 'ends' | 'address' | 'same' | 'portRange' | 'order';

/** Why this draft cannot be sent, or null. The same limits the server applies. */
export function problemOf(draft: RuleDraft): RuleProblem | null {
  if (!draft.source_cidr.trim() || !draft.destination_cidr.trim()) return 'ends';
  const ends = [draft.source_cidr, draft.destination_cidr];
  if (!ends.every((end) => groupIdOf(end) || isAddressRange(end))) return 'address';
  const from = draft.source_cidr.trim();
  // One device to itself matches no packet that ever leaves it.
  if (from === draft.destination_cidr.trim() && /^[\d.]+(\/32)?$/.test(from)) return 'same';
  const { port_start, port_end, priority } = draft;
  if (![port_start, port_end].every((p) => Number.isInteger(p) && p >= 0 && p <= LAST_PORT)) return 'portRange';
  if (port_end === 0 || port_start > port_end) return 'portRange';
  if (!Number.isInteger(priority) || priority < 1 || priority > LAST_PORT) return 'order';
  return null;
}

export interface RuleFormProps {
  draft: RuleDraft;
  onChange: (draft: RuleDraft) => void;
  onSubmit: (event: React.FormEvent) => void;
  nodes: readonly MeshNode[];
  groups: readonly NamedGroup[];
  /** For the roles that may read the rules and not change them. */
  readOnly?: boolean;
  children?: React.ReactNode;
}

/** A rule as a sentence: allow or block, from whom, to whom, for what. Numbers only on request. */
export function RuleForm({ draft, onChange, onSubmit, nodes, groups, readOnly = false, children }: RuleFormProps) {
  const { t } = useTranslation('acl');
  const set = (part: Partial<RuleDraft>) => onChange({ ...draft, ...part });
  const [byHand, setByHand] = useState(false);
  const service = byHand ? null : serviceOf(draft);

  const chooseService = (id: string) => {
    if (!id) return;
    setByHand(id === CUSTOM);
    const found = SERVICES.find((s) => s.id === id);
    if (found) set({ protocol: found.protocol, port_start: found.port_start, port_end: found.port_end });
    // "Numbers by hand" starts from one TCP port: the range it had may have been "everything".
    else if (draft.protocol === 'ALL' || draft.protocol === 'ICMP')
      set({ protocol: 'TCP', port_start: 8080, port_end: 8080 });
  };

  return (
    <form onSubmit={onSubmit} className="py-2">
      <fieldset disabled={readOnly} className="min-w-0 space-y-4">
        <div className="space-y-1.5">
          <p className="text-label font-medium text-content">{t('form.actionLabel')}</p>
          <Segmented
            label={t('form.actionLabel')}
            value={draft.action}
            onChange={(action) => set({ action })}
            options={[
              { value: 'ACCEPT', label: t('form.actionAccept') },
              { value: 'DROP', label: t('form.actionDrop') }
            ]}
          />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <EndField
            label={t('form.from')}
            value={draft.source_cidr}
            onChange={(source_cidr) => set({ source_cidr })}
            nodes={nodes}
            groups={groups}
          />
          <EndField
            label={t('form.to')}
            value={draft.destination_cidr}
            onChange={(destination_cidr) => set({ destination_cidr })}
            nodes={nodes}
            groups={groups}
            allowAny
          />
        </div>

        <FormField label={t('form.serviceLabel')} required>
          <Select
            value={service ?? CUSTOM}
            onValueChange={chooseService}
            options={[
              ...SERVICES.map((s) => ({ value: s.id, label: t(`services.${s.id}`) })),
              { value: CUSTOM, label: t('services.custom') }
            ]}
          />
        </FormField>

        {service === null && (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <FormField label={t('form.protoLabel')} required>
              <Select
                value={draft.protocol}
                onValueChange={(protocol) => {
                  if (!protocol) return;
                  // No ports for ICMP, and a rule that keeps the hidden ones would match nothing.
                  const ports = [protocol, draft.protocol].includes('ICMP')
                    ? { port_start: 0, port_end: LAST_PORT }
                    : {};
                  set({ protocol: protocol as Protocol, ...ports });
                }}
                options={[
                  { value: 'TCP', label: 'TCP' },
                  { value: 'UDP', label: 'UDP' },
                  { value: 'ICMP', label: 'ICMP' },
                  { value: 'ALL', label: t('services.anyProtocol') }
                ]}
              />
            </FormField>
            {draft.protocol !== 'ICMP' && (
              <>
                <FormField label={t('form.portStartLabel')} required>
                  <Input
                    type="number"
                    min={0}
                    max={LAST_PORT}
                    value={draft.port_start}
                    onChange={(e) => set({ port_start: Number(e.target.value) })}
                    required
                  />
                </FormField>
                <FormField label={t('form.portEndLabel')} required>
                  <Input
                    type="number"
                    min={1}
                    max={LAST_PORT}
                    value={draft.port_end}
                    onChange={(e) => set({ port_end: Number(e.target.value) })}
                    required
                  />
                </FormField>
              </>
            )}
          </div>
        )}

        <FormField label={t('form.descLabel')}>
          <Input
            value={draft.description}
            onChange={(e) => set({ description: e.target.value })}
            placeholder={t('form.descPlaceholder')}
          />
        </FormField>

        <details className="group">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 text-body text-ink-muted hover:text-ink xl:min-h-8">
            <ChevronRight aria-hidden="true" className="h-4 w-4 transition-transform group-open:rotate-90" />
            {t('form.more')}
          </summary>
          <div className="grid grid-cols-1 gap-4 pt-2 sm:grid-cols-2">
            <FormField label={t('form.priorityLabel')} hint={t('form.priorityHint')} required>
              <Input
                type="number"
                min={1}
                max={LAST_PORT}
                value={draft.priority}
                onChange={(e) => set({ priority: Number(e.target.value) })}
                required
              />
            </FormField>
            <FormField label={t('form.enabledLabel')}>
              <Switch
                checked={draft.enabled}
                onCheckedChange={(enabled) => set({ enabled })}
                hint={draft.enabled ? t('form.enabledOn') : t('form.enabledOff')}
              />
            </FormField>
          </div>
        </details>

        {children}
      </fieldset>
    </form>
  );
}
