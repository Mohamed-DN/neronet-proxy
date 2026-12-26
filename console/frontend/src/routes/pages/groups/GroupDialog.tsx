import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  isUsed,
  useAddMembers,
  useCreateGroup,
  useGroupPreview,
  useRenameGroup,
  type AccessGroup,
  type NewMember
} from '../../../services/queries/groups';
import type { Person } from '../../../services/queries/members';
import type { MeshNode } from '../../../services/types';
import { Button, Checkbox, Dialog, FormField, Input } from '../../../ui';
import { ImpactPanel } from '../acl/ImpactPanel';
import { deviceName, pickableDevices } from '../acl/ruleModel';
import { GroupRefusal } from './GroupRefusal';

/** From this many on, a field to look for a name stands over the list. */
const MANY = 8;

export interface GroupDialogProps {
  mode: 'create' | 'rename' | 'add';
  /** Missing only while a new one is made. */
  group?: AccessGroup;
  people: readonly Person[];
  nodes: readonly MeshNode[];
  onClose: () => void;
}

/** A new group, its name, or who else belongs in it. */
export function GroupDialog({ mode, group, people, nodes, onClose }: GroupDialogProps) {
  const { t } = useTranslation(['groups', 'ui']);
  const formId = useId();
  const create = useCreateGroup();
  const rename = useRenameGroup();
  const add = useAddMembers();
  const running = [create, rename, add].find((m) => m.isPending || m.isError);
  const busy = Boolean(running?.isPending);

  const [name, setName] = useState(group?.name ?? '');
  const [note, setNote] = useState(group?.description ?? '');
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [search, setSearch] = useState('');

  const inside = new Set(group?.members.map((m) => m.user_id ?? m.node_id));
  const all = [
    ...[...people]
      .sort((a, b) => a.username.localeCompare(b.username))
      .map((p) => ({ key: `user:${p.id}`, id: p.id, label: t('pick.person', { name: p.username }) })),
    ...pickableDevices(nodes).map((n) => ({
      key: `node:${n.id}`,
      id: n.id,
      label: t('pick.device', { name: deviceName(n) })
    }))
  ].filter((one) => !inside.has(one.id));
  const found = all.filter((one) => one.label.toLowerCase().includes(search.trim().toLowerCase()));
  const members = all
    .filter((one) => chosen.includes(one.key))
    .map((one): NewMember => (one.key.startsWith('user:') ? { user_id: one.id } : { node_id: one.id }));

  const asks = mode === 'add' && group && isUsed(group) && members.length > 0;
  const preview = useGroupPreview(asks ? { group: group.id, add: members } : null, busy || add.isSuccess);
  const ready = mode === 'add' ? members.length > 0 && !preview.isFetching : name.trim() !== '';

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !ready) return;
    const done = { onSuccess: onClose };
    const words = { name: name.trim(), description: note.trim() };
    if (mode === 'create') create.mutate({ ...words, members }, done);
    else if (mode === 'rename') rename.mutate({ id: group!.id, ...words }, done);
    else add.mutate({ id: group!.id, members }, done);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={t(`${mode}Title`, { name: group?.name })}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('ui:dialog.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={busy}
            loadingLabel={t('saving')}
            disabled={!ready}
          >
            {t(`${mode}Save`)}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4">
        {mode !== 'add' && (
          <>
            <FormField label={t('name')} required>
              <Input value={name} maxLength={64} onChange={(e) => setName(e.target.value)} required />
            </FormField>
            <FormField label={t('note')}>
              <Input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
            </FormField>
          </>
        )}
        {mode !== 'rename' && (
          <fieldset className="space-y-2">
            <legend className="text-label font-medium text-content">{t('pick.who')}</legend>
            {all.length >= MANY && (
              <Input
                type="search"
                aria-label={t('pick.search')}
                placeholder={t('pick.search')}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            )}
            {found.length === 0 ? (
              <p className="py-2 text-body text-ink-muted">{t(all.length === 0 ? 'pick.nobody' : 'pick.none')}</p>
            ) : (
              <ul className="max-h-64 overflow-y-auto">
                {found.map((one) => (
                  <li key={one.key}>
                    <Checkbox
                      checked={chosen.includes(one.key)}
                      onChange={({ target }) =>
                        setChosen((was) => (target.checked ? [...was, one.key] : was.filter((key) => key !== one.key)))
                      }
                      label={one.label}
                    />
                  </li>
                ))}
              </ul>
            )}
          </fieldset>
        )}
        {asks && (
          <ImpactPanel
            state={{
              impact: preview.data,
              checking: preview.isFetching,
              error: preview.isError ? preview.error : null
            }}
          />
        )}
        <GroupRefusal error={running?.error} />
      </form>
    </Dialog>
  );
}
