import { useState } from 'react';
import { ChevronRight, KeyRound, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useGroups } from '../../../services/queries/groups';
import type { Person } from '../../../services/queries/members';
import type { MeshNode } from '../../../services/types';
import { Button, Checkbox, Input, Segmented } from '../../../ui';
import { Hint } from '../../../ui/Hint';
import { deviceName, pickableDevices } from '../acl/ruleModel';
import { GroupDialog } from '../groups/GroupDialog';

/** From this many entries on, a field to look for a name stands over the lists. */
const MANY = 8;

export const EVERYONE = 'everyone';

export interface WhoFieldsProps {
  /** `everyone`, or the chosen ones as `group:…`, `user:…` and `device:…`; empty is nobody yet. */
  value: readonly string[];
  onChange: (value: string[]) => void;
  people: readonly Person[];
  nodes: readonly MeshNode[];
  /** The device the service runs on: it needs no access to itself. */
  host: string;
}

interface Entry {
  value: string;
  name: string;
  /** Beside the name, in small: how many are in a group. */
  note?: string;
  synced?: boolean;
}

/** Who gets in, by kind: groups first, since whoever joins one later gets in too; then single users, then devices. */
export function WhoFields({ value, onChange, people, nodes, host }: WhoFieldsProps) {
  const { t } = useTranslation('services');
  const { data: groups = [] } = useGroups();
  const [search, setSearch] = useState('');
  const [opened, setOpened] = useState<Record<string, boolean>>({ groups: true });
  const [creating, setCreating] = useState(false);
  const isEveryone = value.includes(EVERYONE);

  const sections: Array<{ kind: 'groups' | 'users' | 'devices'; entries: Entry[] }> = [
    {
      kind: 'groups',
      entries: groups.map((g) => ({
        value: `group:${g.id}`,
        name: g.name,
        note: t('who.members', { count: g.members.length }),
        synced: Boolean(g.provider)
      }))
    },
    {
      kind: 'users',
      entries: [...people]
        .sort((a, b) => a.username.localeCompare(b.username))
        .map((p) => ({ value: `user:${p.id}`, name: p.username }))
    },
    {
      kind: 'devices',
      entries: pickableDevices(nodes)
        .filter((n) => n.id !== host)
        .map((n) => ({ value: `device:${n.id}`, name: deviceName(n) }))
    }
  ];
  const wanted = search.trim().toLowerCase();
  const total = sections.reduce((sum, s) => sum + s.entries.length, 0);

  return (
    <fieldset className="min-w-0 space-y-3">
      <legend className="mb-2 flex items-center gap-1 text-label font-medium text-content">
        {t('access.who')}
        <Hint about={t('access.who')}>{t('who.hint')}</Hint>
      </legend>
      <Segmented
        label={t('access.who')}
        value={isEveryone ? 'everyone' : 'chosen'}
        onChange={(next) => onChange(next === 'everyone' ? [EVERYONE] : [])}
        options={[
          { value: 'chosen', label: t('who.chosen') },
          { value: 'everyone', label: t('access.everyone') }
        ]}
      />
      {(isEveryone || value.length === 0 || value.some((one) => one.startsWith('group:'))) && (
        <p className="text-body text-ink-muted">
          {t(isEveryone ? 'who.all' : value.length === 0 ? 'who.nobody' : 'who.later')}
        </p>
      )}
      {!isEveryone && (
        <div className="rounded-control border border-border-subtle">
          {total >= MANY && (
            <div className="border-b border-border-subtle p-2">
              <Input
                type="search"
                aria-label={t('who.search')}
                placeholder={t('who.search')}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          )}
          {sections.map(({ kind, entries }) => {
            const chosen = entries.filter((one) => value.includes(one.value)).length;
            const shown = entries.filter((one) => one.name.toLowerCase().includes(wanted));
            return (
              <details
                key={`${kind}${wanted ? '-found' : ''}`}
                className="group border-b border-border-subtle last:border-b-0"
                open={wanted ? shown.length > 0 : Boolean(opened[kind])}
                onToggle={({ currentTarget }) =>
                  !wanted && setOpened((was) => ({ ...was, [kind]: currentTarget.open }))
                }
              >
                <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-3 text-body font-medium text-content focus-visible:outline-focus">
                  <ChevronRight
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-ink-muted transition-transform group-open:rotate-90"
                  />
                  {t(`who.${kind}`)}
                  <span className="ml-auto text-caption font-normal text-ink-muted">
                    {chosen > 0 ? t('who.count', { count: chosen }) : entries.length}
                  </span>
                </summary>
                <div className="px-3 pb-2 pl-9">
                  {shown.length === 0 ? (
                    <p className="py-1 text-body text-ink-muted">{t(wanted ? 'who.notFound' : `who.none.${kind}`)}</p>
                  ) : (
                    <ul className="max-h-48 overflow-y-auto">
                      {shown.map((one) => (
                        <li key={one.value} className="flex items-center gap-2">
                          <Checkbox
                            label={one.name}
                            checked={value.includes(one.value)}
                            onChange={({ target }) =>
                              onChange(
                                target.checked ? [...value, one.value] : value.filter((other) => other !== one.value)
                              )
                            }
                          />
                          {one.note && (
                            <span className="ml-auto flex shrink-0 items-center gap-1 text-caption text-ink-muted">
                              {one.synced && <KeyRound aria-label={t('who.synced')} className="h-3.5 w-3.5" />}
                              {one.note}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {kind === 'groups' && (
                    <Button size="sm" variant="ghost" icon={Plus} onClick={() => setCreating(true)}>
                      {t('who.create')}
                    </Button>
                  )}
                </div>
              </details>
            );
          })}
        </div>
      )}
      {creating && <GroupDialog mode="create" people={people} nodes={nodes} onClose={() => setCreating(false)} />}
    </fieldset>
  );
}
