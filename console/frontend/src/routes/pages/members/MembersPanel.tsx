import { Suspense, lazy, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useAuth } from '../../../context/AuthContext';
import { ApiError } from '../../../services/apiClient';
import { wasDeclined } from '../../../services/accessChange';
import { because } from '../../../services/because';
import {
  useChangeMember,
  useMembers,
  useRemovedMembers,
  type Member,
  type MemberRole,
  type Removal,
  type Unblocked
} from '../../../services/queries/members';
import { holdOf } from '../../../services/admission';
import { useNodes } from '../../../services/queries/nodes';
import { useOrganizations } from '../../../services/queries/users';
import { effectiveRole, mayDecideAccess } from '../../../services/roles';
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
import { WithHint } from '../../../ui/Hint';

const SharedDisconnectDialog = lazy(() => import('./SharedDisconnectDialog'));
const ResetAppDialog = lazy(() => import('./ResetAppDialog'));
const GrantDialog = lazy(() => import('../services/GrantDialog'));

const ROLES: readonly MemberRole[] = ['owner', 'admin', 'network_admin', 'auditor', 'member'];
/** The machines other devices depend on: a removal hands them over (services/MemberRemoval.js). */
const SHARED_ROLES = ['EXIT_BRIDGE', 'RELAY', 'HYBRID'];
const isShared = (node: MeshNode) => SHARED_ROLES.includes(node.role ?? '') || Boolean(node.profile_gateway_endpoint);

/** Who belongs to an organisation: their role, and the way out, with what it does to their devices said first. */
export function MembersPanel() {
  const { t } = useTranslation(['users', 'glossary', 'services']);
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
  // The services are those of the organisation one works in.
  const gives = mayDecideAccess(user) && orgId === (user?.organization_id ?? 'org-default');
  const members = useMembers(orgId);
  const mayRemove = isOwner || me === 'admin';
  const removed = useRemovedMembers(mayRemove ? orgId : null);
  const nodes = useNodes();
  const change = useChangeMember(orgId ?? '');
  // Removing and blocking stop the same things, so one dialog says it.
  const [leaving, setLeaving] = useState<Member | null>(null);
  const [blocking, setBlocking] = useState(false);
  const [lifting, setLifting] = useState<Member | null>(null);
  const [lifted, setLifted] = useState<{ member: Member; left: Unblocked } | null>(null);
  const [offApp, setOffApp] = useState<Member | null>(null);
  const [gone, setGone] = useState<{ member: Member; removal: Removal } | null>(null);

  const [newRole, setNewRole] = useState<{ member: Member; role: MemberRole } | null>(null);
  const [granting, setGranting] = useState<Member | null>(null);
  const [offShared, setOffShared] = useState<Member | null>(null);
  /** Their button goes away with the connection. */
  const offDone = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const goneBox = useRef<HTMLDivElement>(null);

  /** Whose role was asked about last: their list gets the focus back. */
  const askedAbout = useRef('');
  /** The last change found nobody: the list is read again and their row goes away, with what had the focus. */
  const missing = useRef(false);

  const roleLabel = (role: string) => t(`roles.${role}.term`, { ns: 'glossary', defaultValue: role });
  const failure = (err: unknown) => {
    if (err instanceof ApiError && err.code === 'no_active_owner') return t('members.noActiveOwner');
    if (err instanceof ApiError && err.code === 'belongs_elsewhere') return t('members.elsewhere');
    if (err instanceof ApiError && err.code === 'blocked_elsewhere') return t('members.blockedElsewhere');
    if (err instanceof ApiError && err.code === 'owner_only') return t('members.ownerOnly');
    if (err instanceof ApiError && err.code === 'blocked_by_platform') return t('members.byPlatform');
    if (err instanceof ApiError && err.code === 'blocked_by_owner') return t('members.byOwner');
    if (err instanceof ApiError && err.code === 'last_administrator') return t('members.lastAdministrator');
    if (err instanceof ApiError && err.status === 404) return t('members.notMember');
    // The only refusal with this status: the last owner cannot leave or step down.
    if (err instanceof ApiError && err.status === 400) return t('members.lastOwner');
    return because(t('members.failed'), err);
  };

  async function run<T>(work: Promise<T>, done?: string): Promise<T | null> {
    missing.current = false;
    try {
      const result = await work;
      if (done) notify(done, { tone: 'success' });
      return result;
    } catch (err) {
      missing.current = err instanceof ApiError && err.status === 404;
      if (wasDeclined(err)) return null;
      notify(failure(err), { tone: 'danger' });
      return null;
    }
  }

  /** Programs stop when who made their keys leaves or no longer runs the network. */
  const tellStopped = (member: Member, result: unknown) => {
    const names = (result as Partial<Removal> | null)?.ended_keys ?? [];
    if (names.length > 0) notify(t('members.keysEnded', { names: names.join(', '), name: member.username }));
  };

  async function remove(member: Member) {
    const removal = await run(change.mutateAsync({ kind: 'remove', userId: member.user_id }));
    tellStopped(member, removal);
    // Unless the dialog was closed meanwhile and now asks about somebody else.
    setLeaving((asked) => (asked === member ? null : asked));
    if (!removal) return;
    // The role they had, not the one this page last read: somebody may have changed it in between.
    const { role = member.role } = removal as Removal;
    setGone({ member: { ...member, role }, removal: removal as Removal });
  }

  async function block(member: Member) {
    const blocked = await run(
      change.mutateAsync({ kind: 'block', userId: member.user_id }),
      t('members.blocked', { name: member.username })
    );
    tellStopped(member, blocked);
    setLeaving((asked) => (asked === member ? null : asked));
  }

  async function unblock(member: Member) {
    const left = await run(change.mutateAsync({ kind: 'unblock', userId: member.user_id }));
    setLifting((asked) => (asked === member ? null : asked));
    if (left) setLifted({ member, left: left as Unblocked });
  }

  const ask = (member: Member, block: boolean) => {
    setGone(null);
    setLifted(null);
    setBlocking(block);
    setLeaving(member);
  };

  async function saveRole(asked: { member: Member; role: MemberRole }) {
    const { member, role } = asked;
    const saved = await run(
      change.mutateAsync({ kind: 'role', userId: member.user_id, role }),
      t('members.roleSaved', { name: member.username, role: roleLabel(role) })
    );
    tellStopped(member, saved);
    setNewRole((now) => (now === asked ? null : now));
  }

  async function putBack({ member, removal }: { member: Member; removal: Removal }) {
    const back = await run(
      change.mutateAsync({ kind: 'add', userId: member.user_id, role: member.role }),
      t(removal.held.length > 0 ? 'members.isBack' : 'members.isBackAlone', { name: member.username })
    );
    if (!back) return;
    // The button that was pressed goes away with its box.
    heading.current?.focus();
    setGone(null);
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
      cell: (m) => {
        if (!isOwner || m.user_id === user?.id) return roleLabel(m.role);
        // Every renewal of the shared sign-in gives the role again, except to an owner (OidcService.applyRole): only
        // becoming one or no longer being one lasts.
        const decided = m.role_from_provider && m.platform_role !== 'super-admin';
        const lasting = m.role === 'owner' ? 'member' : 'owner';
        return (
          <div id={`role-${m.user_id}`}>
            <Select
              className="min-w-44"
              aria-label={t('members.roleOf', { name: m.username })}
              value={m.role}
              onValueChange={(role) => {
                if (!role || role === m.role) return;
                // Asked first: with focus on the closed list, one letter is enough to pick another role.
                askedAbout.current = m.user_id;
                setNewRole({ member: m, role: role as MemberRole });
              }}
              options={ROLES.filter((r) => !decided || r === m.role || r === lasting).map((r) => ({
                value: r,
                label: roleLabel(r)
              }))}
            />
            {decided && m.role !== 'owner' && (
              <span className="text-caption text-ink-muted">
                <WithHint about={t('members.roleOf', { name: m.username })} hint={t('members.roleSharedHint')}>
                  {t('members.roleShared')}
                </WithHint>
              </span>
            )}
          </div>
        );
      }
    },
    {
      id: 'status',
      header: t('colStatus'),
      cell: (m) => (
        <span className="flex flex-col">
          {t(`accountStatus.${m.status}`, { defaultValue: m.status })}
          {m.shared_sign_in && <span className="text-caption text-ink-muted">{t('members.shared')}</span>}
        </span>
      )
    },
    {
      id: 'actions',
      header: t('colActions'),
      // A platform administrator has every organisation, with or without a membership.
      cell: (m) => {
        const removable =
          mayRemove && m.user_id !== user?.id && m.platform_role !== 'super-admin' && (m.role !== 'owner' || isOwner);
        // A suspension by the platform is lifted by the platform.
        const liftable =
          removable &&
          m.status === 'suspended' &&
          (me === 'super-admin' || (m.blocked_here && (isOwner || !m.blocked_by_owner)));
        // For an owner it is done on the server.
        const resettable = removable && isOwner && m.role !== 'owner' && m.has_authenticator;
        // One's own connection is in Settings, where it says what happens to this session.
        const connected = me === 'super-admin' && m.shared_sign_in && m.user_id !== user?.id;
        const grantable = gives && m.status === 'active';
        if (!removable && !connected && !grantable) return null;
        return (
          <div className="flex flex-wrap gap-2">
            {grantable && (
              <Button
                size="sm"
                aria-label={t('grant.buttonNamed', { ns: 'services', who: m.username })}
                onClick={() => setGranting(m)}
              >
                {t('grant.button', { ns: 'services' })}
              </Button>
            )}
            {removable && (
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('members.removeLabel', { name: m.username })}
                onClick={() => ask(m, false)}
              >
                {t('members.remove')}
              </Button>
            )}
            {removable && m.status === 'active' && (
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('members.blockLabel', { name: m.username })}
                onClick={() => ask(m, true)}
              >
                {t('members.block')}
              </Button>
            )}
            {liftable && (
              <Button
                variant="primary"
                size="sm"
                aria-label={t('members.unblockLabel', { name: m.username })}
                onClick={() => setLifting(m)}
              >
                {t('members.unblock')}
              </Button>
            )}
            {resettable && (
              <Button
                variant="ghost"
                size="sm"
                aria-label={t('members.lostPhoneLabel', { name: m.username })}
                onClick={() => setOffApp(m)}
              >
                {t('members.lostPhone')}
              </Button>
            )}
            {connected && (
              <Button
                variant="ghost"
                size="sm"
                aria-label={t('members.sharedOffLabel', { name: m.username })}
                onClick={() => setOffShared(m)}
              >
                {t('members.sharedOff')}
              </Button>
            )}
          </div>
        );
      }
    }
  ];

  // As the server decides it (takeEverythingInUse in services/MemberRemoval.js): what they use stops, whoever prepared
  // it; what they prepared for somebody else goes on.
  const forOthers = (n: MeshNode) => isShared(n) || Boolean(n.person_user_id && n.person_user_id !== leaving?.user_id);
  const theirs = (nodes.data ?? []).filter(
    (n) =>
      (n.organization_id ?? orgId) === orgId &&
      (n.user_id === leaving?.user_id || (n.person_user_id === leaving?.user_id && !isShared(n)))
  );
  // Whoever was removed just now has the box above.
  const away = (removed.data ?? []).filter((person) => person.user_id !== gone?.member.user_id);
  const names = (list: MeshNode[]) => list.map((n) => n.name || n.id).join(', ');
  const shared = theirs.filter(forOthers);
  const rest = theirs.filter((n) => !forOthers(n));
  // Blocked by somebody or refused: they do not run now, and approving them is not what they wait for.
  const isStopped = (n: MeshNode) => n.admission_hold === 'rejected' || (Boolean(n.is_quarantined) && !holdOf(n));
  const stay = rest.filter(isStopped);
  const own = rest.filter((n) => !isStopped(n));

  return (
    <Card className="space-y-4">
      <div className="max-w-prose space-y-1">
        <h2 ref={heading} tabIndex={-1} className="sr-only">
          {t('members.title')}
        </h2>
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
        <div
          ref={goneBox}
          tabIndex={-1}
          role="status"
          className="space-y-2 rounded-control border border-border-subtle p-4 text-body text-ink"
        >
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
          {gone.removal.left_blocking && gone.removal.left_blocking.length > 0 && (
            <p>{t('members.goneBlocking', { groups: gone.removal.left_blocking.map((g) => g.name).join(', ') })}</p>
          )}
          {(isOwner || gone.member.role !== 'owner') && (
            <Button size="sm" loading={change.isPending} onClick={() => void putBack(gone)}>
              {t('members.putBack')}
            </Button>
          )}
        </div>
      )}

      {lifted && (
        <div
          ref={goneBox}
          tabIndex={-1}
          role="status"
          className="space-y-2 rounded-control border border-border-subtle p-4 text-body text-ink"
        >
          <p className="font-bold">{t('members.unblocked', { name: lifted.member.username })}</p>
          {lifted.left.waiting > 0 && (
            <p>
              {t('members.goneHeld', { count: lifted.left.waiting })}{' '}
              <Link className="underline" to="/nodes">
                {t('members.seeDevices')}
              </Link>
            </p>
          )}
          {lifted.left.spaces.length > 0 && (
            <p>
              {t('members.spacesClosed', { count: lifted.left.spaces.length, names: lifted.left.spaces.join(', ') })}{' '}
              <Link className="underline" to="/services">
                {t('members.openSpaces')}
              </Link>
            </p>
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
          error={orgs.isError || members.isError ? because(t('members.loadFailed'), members.error ?? orgs.error) : null}
          onRetry={() => void (orgs.isError ? orgs : members).refetch()}
        />
      )}

      {away.length > 0 && (
        <section aria-labelledby="removed-people" className="space-y-2">
          <WithHint about={t('members.removedTitle')} hint={t('members.removedBody')}>
            <h3 id="removed-people" className="text-body font-bold text-ink">
              {t('members.removedTitle')}
            </h3>
          </WithHint>
          <ul className="divide-y divide-border-subtle">
            {away.map((person) => (
              <li key={person.user_id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-body">
                <span className="min-w-0 break-words text-ink">{person.username}</span>
                <Button
                  size="sm"
                  aria-label={t('members.putBackLabel', { name: person.username })}
                  loading={change.isPending && change.variables.userId === person.user_id}
                  onClick={() =>
                    void putBack({
                      member: { ...person, role: 'member', status: 'suspended', platform_role: 'user' },
                      removal: { held: [], kept: [], account_suspended: true }
                    })
                  }
                >
                  {t('members.putBack')}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <ConfirmDialog
        open={Boolean(lifting)}
        onOpenChange={(open) => !open && setLifting(null)}
        title={t('members.unblockTitle', { name: lifting?.username ?? '' })}
        description={t('members.unblockBody')}
        confirmLabel={t('members.unblock')}
        busy={change.isPending}
        returnFocus={() => goneBox.current ?? heading.current}
        onConfirm={() => lifting && void unblock(lifting)}
      />

      <ConfirmDialog
        open={Boolean(leaving)}
        onOpenChange={(open) => !open && setLeaving(null)}
        title={t(blocking ? 'members.blockTitle' : 'members.confirmTitle', { name: leaving?.username ?? '' })}
        description={t(blocking ? 'members.blockBody' : 'members.confirmBody')}
        confirmLabel={t(blocking ? 'members.block' : 'members.confirm')}
        tone="danger"
        busy={change.isPending}
        disabled={nodes.isPending}
        returnFocus={() => goneBox.current ?? (missing.current ? heading.current : null)}
        onConfirm={() => leaving && void (blocking ? block : remove)(leaving)}
      >
        <div className="space-y-2 text-body text-ink">
          {nodes.isError && <p>{t('members.devicesUnknown')}</p>}
          {nodes.isSuccess && theirs.length === 0 && <p>{t('members.noDevices')}</p>}
          {own.length > 0 && <p>{t('members.willHold', { count: own.length, names: names(own) })}</p>}
          {shared.length > 0 && <p>{t('members.willKeep', { count: shared.length, names: names(shared) })}</p>}
          {stay.length > 0 && <p>{t('members.stay', { names: names(stay) })}</p>}
          <p>{t('members.spacesClose')}</p>
          <p>{t(leaving?.shared_sign_in ? 'members.elsewhereNeroId' : 'members.elsewhereOnly')}</p>
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={Boolean(newRole)}
        onOpenChange={(open) => !open && setNewRole(null)}
        title={t('members.roleTitle', { name: newRole?.member.username ?? '' })}
        description={
          newRole
            ? t('members.roleBody', {
                from: roleLabel(newRole.member.role),
                to: roleLabel(newRole.role),
                what: t(`roles.${newRole.role}.body`, { ns: 'glossary', defaultValue: '' })
              })
            : ''
        }
        confirmLabel={t('members.roleConfirm')}
        returnFocus={() =>
          missing.current
            ? heading.current
            : document.getElementById(`role-${askedAbout.current}`)?.querySelector('button')
        }
        busy={change.isPending}
        onConfirm={() => newRole && void saveRole(newRole)}
      />

      {granting && (
        <Suspense fallback={null}>
          <GrantDialog
            person={{ id: granting.user_id, username: granting.username }}
            onClose={() => setGranting(null)}
          />
        </Suspense>
      )}

      {offApp && (
        <Suspense fallback={null}>
          <ResetAppDialog member={offApp} orgId={orgId ?? ''} onClose={() => setOffApp(null)} />
        </Suspense>
      )}

      {offShared && (
        <Suspense fallback={null}>
          <SharedDisconnectDialog
            member={offShared}
            orgId={orgId ?? ''}
            onClose={(disconnected) => {
              offDone.current = disconnected;
              setOffShared(null);
            }}
            returnFocus={() => (offDone.current ? heading.current : null)}
          />
        </Suspense>
      )}
    </Card>
  );
}
