import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useAuth } from '../../../context/AuthContext';
import { ApiError } from '../../../services/apiClient';
import {
  useChangeMember,
  useMembers,
  type Member,
  type MemberRole,
  type Removal
} from '../../../services/queries/members';
import { useNodes } from '../../../services/queries/nodes';
import { useOrganizations } from '../../../services/queries/users';
import { effectiveRole } from '../../../services/roles';
import type { MeshNode } from '../../../services/types';
import {
  Button,
  Card,
  ConfirmDialog,
  FormField,
  Select,
  Table,
  type TableColumn,
  useLayoutSize,
  useToast
} from '../../../ui';

const ROLES: readonly MemberRole[] = ['owner', 'admin', 'network_admin', 'auditor', 'member'];
/** The machines other devices depend on: a removal hands them over (services/MemberRemoval.js). */
const SHARED_ROLES = ['EXIT_BRIDGE', 'RELAY', 'HYBRID'];
const isShared = (node: MeshNode) => SHARED_ROLES.includes(node.role ?? '') || Boolean(node.profile_gateway_endpoint);

/** Who belongs to an organisation: their role, and the way out, with what it does to their devices said first. */
export function MembersPanel() {
  const { t } = useTranslation(['users', 'glossary']);
  const { user } = useAuth();
  const { notify } = useToast();
  const size = useLayoutSize();
  const me = effectiveRole(user);
  const isOwner = me === 'super-admin' || me === 'owner';

  const orgs = useOrganizations();
  const [chosenOrg, setChosenOrg] = useState<string | null>(null);
  // Others are given only the organisation they work in, whatever else they belong to.
  const orgList = me === 'super-admin' ? (orgs.data ?? []) : [];
  const orgId =
    me === 'super-admin'
      ? (chosenOrg ?? orgList[0]?.id ?? null)
      : ((user?.organization_id as string | undefined) ?? null);
  const members = useMembers(orgId);
  const nodes = useNodes();
  const change = useChangeMember(orgId ?? '');
  const [leaving, setLeaving] = useState<Member | null>(null);
  const [gone, setGone] = useState<{ member: Member; removal: Removal } | null>(null);

  const roleLabel = (role: string) => t(`roles.${role}.term`, { ns: 'glossary', defaultValue: role });
  const failure = (err: unknown) => {
    if (err instanceof ApiError && err.code === 'no_active_owner') return t('members.noActiveOwner');
    if (err instanceof ApiError && err.code === 'belongs_elsewhere') return t('members.elsewhere');
    // The only refusal with this status: the last owner cannot leave or step down.
    if (err instanceof ApiError && err.status === 400) return t('members.lastOwner');
    return t('members.failed');
  };

  async function run<T>(work: Promise<T>, done?: string): Promise<T | null> {
    try {
      const result = await work;
      if (done) notify(done, { tone: 'success' });
      return result;
    } catch (err) {
      notify(failure(err), { tone: 'danger' });
      return null;
    }
  }

  async function remove(member: Member) {
    setGone(null);
    const removal = await run(change.mutateAsync({ kind: 'remove', userId: member.user_id }));
    setLeaving(null);
    if (removal) setGone({ member, removal: removal as Removal });
  }

  async function putBack(member: Member) {
    const back = await run(
      change.mutateAsync({ kind: 'add', userId: member.user_id, role: member.role }),
      t('members.isBack', { name: member.username })
    );
    if (back) setGone(null);
  }

  const columns: TableColumn<Member>[] = [
    {
      id: 'name',
      header: t('colUsername'),
      cell: (m) => (
        <span className="flex flex-col">
          <span className="font-medium text-ink">{m.username}</span>
          {m.email && <span className="text-caption text-ink-muted">{m.email}</span>}
        </span>
      )
    },
    {
      id: 'role',
      header: t('colRole'),
      // Nobody changes their own role here: stepping down by mistake could not be taken back.
      cell: (m) =>
        isOwner && m.user_id !== user?.id ? (
          <Select
            className="min-w-44"
            aria-label={t('members.roleOf', { name: m.username })}
            value={m.role}
            disabled={change.isPending}
            onValueChange={(role) => {
              if (!role || role === m.role) return;
              void run(
                change.mutateAsync({ kind: 'role', userId: m.user_id, role: role as MemberRole }),
                t('members.roleSaved', { name: m.username, role: roleLabel(role) })
              );
            }}
            options={ROLES.map((r) => ({ value: r, label: roleLabel(r) }))}
          />
        ) : (
          roleLabel(m.role)
        )
    },
    {
      id: 'status',
      header: t('colStatus'),
      cell: (m) => t(`accountStatus.${m.status}`, { defaultValue: m.status })
    },
    {
      id: 'actions',
      header: t('colActions'),
      // A platform administrator has every organisation, with or without a membership.
      cell: (m) =>
        m.user_id === user?.id || m.platform_role === 'super-admin' || (m.role === 'owner' && !isOwner) ? null : (
          <Button
            variant="secondary"
            size="sm"
            aria-label={t('members.removeLabel', { name: m.username })}
            onClick={() => setLeaving(m)}
          >
            {t('members.remove')}
          </Button>
        )
    }
  ];

  const theirs = (nodes.data ?? []).filter(
    (n) => n.user_id === leaving?.user_id && (n.organization_id ?? orgId) === orgId
  );
  const names = (list: MeshNode[]) => list.map((n) => n.name || n.id).join(', ');
  const shared = theirs.filter(isShared);
  const own = theirs.filter((n) => !isShared(n));

  return (
    <Card className="space-y-4">
      <div className="max-w-prose space-y-1">
        <h2 className="text-title font-bold text-ink">{t('members.title')}</h2>
        <p className="text-body text-ink-muted">{t('members.description')}</p>
      </div>

      {orgList.length > 1 && (
        <FormField label={t('provisionDialog.org')} className="max-w-xs">
          <Select
            value={orgId ?? undefined}
            onValueChange={(next) => {
              setChosenOrg(next);
              setGone(null);
            }}
            options={orgList.map((o) => ({ value: o.id, label: o.name }))}
          />
        </FormField>
      )}

      {gone && (
        <div role="status" className="space-y-2 rounded-control border border-border-subtle p-4 text-body text-ink">
          <p className="font-bold">{t('members.gone', { name: gone.member.username })}</p>
          {gone.removal.held.length > 0 && (
            <p>
              {t('members.goneHeld', { count: gone.removal.held.length })}{' '}
              <Link className="underline" to="/nodes">
                {t('members.seeDevices')}
              </Link>
            </p>
          )}
          {gone.removal.kept.length > 0 && <p>{t('members.goneKept', { count: gone.removal.kept.length })}</p>}
          {gone.removal.account_suspended && <p>{t('members.goneSuspended')}</p>}
          {(isOwner || gone.member.role !== 'owner') && (
            <Button size="sm" loading={change.isPending} onClick={() => void putBack(gone.member)}>
              {t('members.putBack')}
            </Button>
          )}
        </div>
      )}

      {/* On a phone a table would hide the way to remove somebody past its right edge. */}
      {size === 'phone' && members.data ? (
        <ul aria-label={t('members.title')} className="divide-y divide-border-subtle">
          {members.data.map((m) => (
            <li key={m.user_id} className="space-y-3 py-4 text-body text-ink">
              {columns.map((column) => (
                <div key={column.id}>{column.cell(m)}</div>
              ))}
            </li>
          ))}
        </ul>
      ) : (
        <Table<Member>
          caption={t('members.title')}
          columns={columns}
          rows={members.data ?? []}
          rowKey={(m) => m.user_id}
          loading={orgs.isPending || (Boolean(orgId) && members.isPending)}
          error={orgs.isError || members.isError ? t('members.loadFailed') : null}
          onRetry={() => void (orgs.isError ? orgs : members).refetch()}
        />
      )}

      <ConfirmDialog
        open={Boolean(leaving)}
        onOpenChange={(open) => !open && setLeaving(null)}
        title={t('members.confirmTitle', { name: leaving?.username ?? '' })}
        description={t('members.confirmBody')}
        confirmLabel={t('members.confirm')}
        tone="danger"
        busy={change.isPending}
        disabled={nodes.isPending}
        onConfirm={() => leaving && void remove(leaving)}
      >
        <div className="space-y-2 text-body text-ink">
          {nodes.isError && <p>{t('members.devicesUnknown')}</p>}
          {nodes.isSuccess && theirs.length === 0 && <p>{t('members.noDevices')}</p>}
          {own.length > 0 && <p>{t('members.willHold', { count: own.length, names: names(own) })}</p>}
          {shared.length > 0 && <p>{t('members.willKeep', { count: shared.length, names: names(shared) })}</p>}
        </div>
      </ConfirmDialog>
    </Card>
  );
}
