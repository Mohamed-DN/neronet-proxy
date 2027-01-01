import { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  isUsed,
  useAddMembers,
  useGroupPreview,
  useGroups,
  useRemoveMember,
  type AccessGroup
} from '../../../services/queries/groups';
import { Button, ConfirmDialog, FormField, Select } from '../../../ui';
import { ImpactPanel } from '../acl/ImpactPanel';
import { GroupRefusal } from '../groups/GroupRefusal';

const memberOf = (group: AccessGroup, person: string) => group.members.find((m) => m.user_id === person);

/** The groups of one person: what each opens is said before they are put into it, and who decides where nobody here does. */
export function PersonGroups({ person }: { person: { id: string; username: string } }) {
  const { t } = useTranslation(['services', 'groups']);
  const { data: groups = [] } = useGroups();
  const add = useAddMembers();
  const takeOut = useRemoveMember();
  const [chosen, setChosen] = useState('');
  const [leaving, setLeaving] = useState<AccessGroup | null>(null);

  const isFixed = (g: AccessGroup) => Boolean(g.follows || g.provider);
  const theirs = groups.filter((g) => memberOf(g, person.id));
  const others = groups.filter((g) => !isFixed(g) && !memberOf(g, person.id));
  const next = others.find((g) => g.id === chosen);
  const member = leaving && memberOf(leaving, person.id);

  // Also a rule may use it: then the answer is by device, as on the page of the groups.
  const asks = (group: AccessGroup | null | undefined) => Boolean(group && isUsed(group));
  const joins = useGroupPreview(
    next && next.uses.rules.length > 0 ? { group: next.id, add: [{ user_id: person.id }] } : null,
    add.isPending || add.isSuccess
  );
  const leaves = useGroupPreview(
    leaving && member && asks(leaving) ? { group: leaving.id, remove: member.id } : null,
    takeOut.isPending || takeOut.isSuccess
  );
  if (groups.length === 0) return null;

  const opens = (group: AccessGroup) => group.uses.services.map((s) => s.name).join(', ');
  return (
    <section aria-label={t('grant.groups.title')} className="space-y-3">
      <h3 className="text-label font-medium text-content">{t('grant.groups.title')}</h3>
      {theirs.length === 0 ? (
        <p className="text-body text-ink-muted">{t('grant.groups.none')}</p>
      ) : (
        <ul className="divide-y divide-border-subtle">
          {theirs.map((group) => (
            <li key={group.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0 break-words text-body text-content">{group.name}</span>
              {isFixed(group) ? (
                <span className="flex shrink-0 items-center gap-1 text-caption text-ink-muted">
                  {group.provider && <KeyRound aria-hidden="true" className="h-3.5 w-3.5" />}
                  {t(group.provider ? 'who.synced' : 'grant.groups.byRole')}
                </span>
              ) : (
                <Button
                  size="sm"
                  aria-label={t('grant.groups.removeNamed', { who: person.username, name: group.name })}
                  onClick={() => {
                    takeOut.reset();
                    setLeaving(group);
                  }}
                >
                  {t('grant.groups.remove')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <div className="flex items-end gap-2">
          <FormField label={t('grant.groups.add')} className="min-w-0 flex-1">
            <Select
              value={chosen || undefined}
              onValueChange={(id) => {
                add.reset();
                setChosen(id ?? '');
              }}
              placeholder={t('grant.groups.choose')}
              options={others.map((g) => ({ value: g.id, label: g.name }))}
            />
          </FormField>
          <Button
            disabled={!next || joins.isFetching}
            loading={add.isPending}
            onClick={() =>
              next && add.mutate({ id: next.id, members: [{ user_id: person.id }] }, { onSuccess: () => setChosen('') })
            }
          >
            {t('grant.groups.addConfirm')}
          </Button>
        </div>
      )}
      {next && (
        <p role="status" className="break-words text-body text-content">
          {next.uses.services.length > 0
            ? t('grant.groups.opens', { names: opens(next) })
            : t('grant.groups.opensNothing')}
          {next.uses.unseen && ` ${t('uses.unseen', { ns: 'groups' })}`}
        </p>
      )}
      {next && next.uses.rules.length > 0 && (
        <ImpactPanel
          state={{ impact: joins.data, checking: joins.isFetching, error: joins.isError ? joins.error : null }}
        />
      )}
      <GroupRefusal error={add.error} />
      <ConfirmDialog
        open={leaving !== null}
        onOpenChange={(open) => !open && !takeOut.isPending && setLeaving(null)}
        title={leaving ? t('takeOut.title', { ns: 'groups', who: person.username, name: leaving.name }) : ''}
        description={t(asks(leaving) ? 'takeOut.used' : 'takeOut.unused', { ns: 'groups' })}
        confirmLabel={t('takeOut.confirm', { ns: 'groups' })}
        tone="danger"
        busy={takeOut.isPending}
        disabled={leaves.isFetching}
        onConfirm={() =>
          leaving &&
          member &&
          takeOut.mutate({ id: leaving.id, member: member.id }, { onSuccess: () => setLeaving(null) })
        }
      >
        {asks(leaving) && (
          <ImpactPanel
            state={{ impact: leaves.data, checking: leaves.isFetching, error: leaves.isError ? leaves.error : null }}
          />
        )}
        <GroupRefusal error={takeOut.error} />
      </ConfirmDialog>
    </section>
  );
}
