import React, { useContext, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';

import { wasDeclined } from '../../services/accessChange';
import { because, changeFailed } from '../../services/because';
import AuthContext from '../../context/AuthContext';
import { ApiError } from '../../services/apiClient';
import { effectiveRole, invitableRoles } from '../../services/roles';
import { InvitationsPanel } from './invitations/InvitationsPanel';
import { MembersPanel } from './members/MembersPanel';
import {
  Building2,
  Lock,
  Mail,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Sliders,
  Trash2,
  UserCheck,
  UserPlus,
  Users
} from 'lucide-react';

import {
  useCreateOrganization,
  useCreateUser,
  useDeleteUser,
  useOrganizations,
  useRevokeUserSessions,
  useUpdateSplitTunneling,
  useUsers
} from '../../services/queries';
import { useFileServers } from '../../services/queries/spaces';
import type { CreateOrgPayload, CreateUserPayload, Organization, UserAccount } from '../../services/types';
import {
  Badge,
  type BadgeTone,
  BottomSheet,
  Button,
  Card,
  CodeText,
  ConfirmDialog,
  Dialog,
  FormField,
  IconButton,
  Input,
  NotMeasured,
  OwnPasswordField,
  PageHeader,
  ResponsiveDetail,
  Select,
  StationRow,
  StationRowList,
  StatusBadge,
  Table,
  type TableColumn,
  Tabs,
  type TabItem,
  useLayoutSize
} from '../../ui';
import { WithHint } from '../../ui/Hint';

const PRESET_BYPASS_APPS = [
  'com.spotify.client',
  'com.apple.Music',
  'com.netflix.Netflix',
  'com.valvesoftware.steam',
  'zoom.us.Zoom'
];

export default function UsersRoute() {
  const { t } = useTranslation(['users', 'ui', 'glossary', 'invitations']);

  // Queries
  // Which roles the server accepts: the accounts of every organisation are the platform administrator's (routes/users.js).
  const auth = useContext(AuthContext);
  const canAddUsers = effectiveRole(auth?.user ?? null) === 'super-admin';
  const {
    data: users = [],
    isLoading: isLoadingUsers,
    isError: isUsersError,
    error: usersError,
    refetch: refetchUsers
  } = useUsers({ enabled: canAddUsers });
  const { data: orgs = [], isLoading: isLoadingOrgs, isError: isOrgsError, refetch: refetchOrgs } = useOrganizations();

  // Mutations
  const createUserMutation = useCreateUser();
  const deleteUserMutation = useDeleteUser();
  const revokeSessionsMutation = useRevokeUserSessions();
  const updateSplitMutation = useUpdateSplitTunneling();
  const createOrgMutation = useCreateOrganization();

  const size = useLayoutSize();

  // The person whose details are open is in the address (?person=<id>), so a
  // refresh or the back button keeps the place. Tablet and phone only: the
  // desktop table carries its actions in the row.
  const [searchParams, setSearchParams] = useSearchParams();
  const personId = searchParams.get('person');
  const [moreOpen, setMoreOpen] = useState(false);

  // Local State
  const [activeTab, setActiveTab] = useState<'members' | 'directory' | 'invitations' | 'organizations' | 'sso'>(
    'members'
  );
  const [inviteOpen, setInviteOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Modals state
  const [isProvisionOpen, setIsProvisionOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [ownPassword, setOwnPassword] = useState('');
  const [newRole, setNewRole] = useState<'super-admin' | 'user'>('user');
  const [newOrgId, setNewOrgId] = useState('');

  // Owners and admins cannot create accounts, but they can invite people, who then choose their own password.
  const canInvite = invitableRoles(effectiveRole(auth?.user ?? null)).length > 0;
  const [actionError, setActionError] = useState<string | null>(null);

  // Split Tunneling Modal
  // Split Tunneling Modal
  const [selectedUserForSplit, setSelectedUserForSplit] = useState<UserAccount | null>(null);
  const [bypassApps, setBypassApps] = useState<string[]>([]);
  const [newAppInput, setNewAppInput] = useState('');

  // Revoke Modal
  const [selectedUserForRevoke, setSelectedUserForRevoke] = useState<UserAccount | null>(null);

  // Delete Modal
  const [selectedUserForDelete, setSelectedUserForDelete] = useState<UserAccount | null>(null);
  const { data: fileServers = [] } = useFileServers(selectedUserForDelete !== null, false);
  const leavesSpaces = fileServers.some((server) =>
    server.spaces.some(
      (space) => space.user_id === selectedUserForDelete?.id && ['open', 'closing', 'closed'].includes(space.status)
    )
  );

  // Create Org Modal
  const [isCreateOrgOpen, setIsCreateOrgOpen] = useState(false);
  const [newOrgName, setNewOrgName] = useState('');
  const [newOrgSlug, setNewOrgSlug] = useState('');
  const [newOrgPolicy, setNewOrgPolicy] = useState<'open' | 'deny'>('open');

  // IDs for accessibility
  const searchInputId = useId();
  const newAppInputId = useId();

  // Filtered Users
  const filteredUsers = useMemo(() => {
    if (!searchQuery.trim()) return users;
    const q = searchQuery.toLowerCase();
    return users.filter(
      (u) =>
        u.username.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.id.toLowerCase().includes(q)
    );
  }, [users, searchQuery]);

  // Handlers
  const handleOpenProvision = () => {
    setNewUsername('');
    setNewEmail('');
    setNewPassword('');
    setNewRole('user');
    setNewOrgId(orgs[0]?.id || '');
    setOwnPassword('');
    createUserMutation.reset();
    setIsProvisionOpen(true);
  };

  const handleCreateUserSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUsername.trim()) return;

    const payload: CreateUserPayload = {
      username: newUsername.trim(),
      email: newEmail.trim() || undefined,
      password: newPassword,
      role: newRole,
      current_password: newRole === 'super-admin' ? ownPassword : undefined,
      organization_id: newOrgId || undefined,
      bypass_apps: []
    };

    try {
      await createUserMutation.mutateAsync(payload);
      setIsProvisionOpen(false);
    } catch {
      // Said in the dialog, which stays open.
    }
  };

  const handleOpenSplit = (user: UserAccount) => {
    setSelectedUserForSplit(user);
    setBypassApps(Array.isArray(user.bypass_apps) ? [...user.bypass_apps] : []);
    setNewAppInput('');
  };

  const handleAddApp = () => {
    const val = newAppInput.trim();
    if (val && !bypassApps.includes(val)) {
      setBypassApps([...bypassApps, val]);
      setNewAppInput('');
    }
  };

  const handleRemoveApp = (app: string) => {
    setBypassApps(bypassApps.filter((a) => a !== app));
  };

  const handleAddPresetApp = (preset: string) => {
    if (!bypassApps.includes(preset)) {
      setBypassApps([...bypassApps, preset]);
    }
  };

  const handleSaveSplit = async () => {
    if (!selectedUserForSplit) return;
    await updateSplitMutation.mutateAsync({
      userId: selectedUserForSplit.id,
      bypassApps
    });
    setSelectedUserForSplit(null);
  };

  const handleConfirmRevoke = async () => {
    if (!selectedUserForRevoke) return;
    setActionError(null);
    try {
      await revokeSessionsMutation.mutateAsync(selectedUserForRevoke.id);
      setSelectedUserForRevoke(null);
    } catch (error) {
      setSelectedUserForRevoke(null);
      setActionError(because(t('revokeDialog.failed'), error));
    }
  };

  const handleConfirmDelete = async (password: string) => {
    if (!selectedUserForDelete) return;
    setActionError(null);
    try {
      await deleteUserMutation.mutateAsync({ userId: selectedUserForDelete.id, password });
      setSelectedUserForDelete(null);
    } catch (error) {
      // What is wrong with the password is said beside it, in the dialog.
      if (selectedUserForDelete.role === 'super-admin') return;
      setSelectedUserForDelete(null);
      setActionError(because(t('deleteDialog.failed'), error));
    }
  };

  const handleCreateOrgSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newOrgName.trim()) return;

    const payload: CreateOrgPayload = {
      name: newOrgName.trim(),
      slug: newOrgSlug.trim() || newOrgName.toLowerCase().replace(/[^a-z0-9]/g, '-'),
      default_policy: newOrgPolicy
    };

    try {
      await createOrgMutation.mutateAsync(payload);
      setIsCreateOrgOpen(false);
    } catch {
      // Said in the dialog.
    }
  };

  const createFailure = (error: Error) => {
    const status = error instanceof ApiError ? error.status : null;
    if (status === 409) return t('createUser.taken');
    // The form asks for the rest itself: what is left to refuse is the password.
    if (status === 400) return t('createUser.password');
    return changeFailed(t('createUser.failed'), error);
  };

  // A role is not a fault: the two that can change the network stand out, in ink.
  const getRoleBadgeTone = (role: string): BadgeTone =>
    role === 'super-admin' || role === 'admin' ? 'accent' : 'neutral';

  // The role's name, from the shared glossary. An unknown role shows as it was sent.
  const statusLabel = (status: string) => t(`accountStatus.${status}`, { defaultValue: status });
  const roleLabel = (role: string) => t(`roles.${role}.term`, { ns: 'glossary', defaultValue: role });

  const selectedPerson = size === 'desktop' ? null : (users.find((u) => u.id === personId) ?? null);
  const openPerson = (id: string) => setSearchParams({ person: id });
  const closePerson = () => {
    setMoreOpen(false);
    setSearchParams({});
  };

  // One person's details and actions, for the right column of a tablet and the screen of a phone.
  const personDetail = selectedPerson && (
    <div className="flex flex-col gap-4">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-body">
        <dt className="text-muted">{t('colUsername')}</dt>
        <dd className="min-w-0 break-all">
          <CodeText>{selectedPerson.username}</CodeText>
        </dd>
        <dt className="text-muted">{t('colEmail')}</dt>
        <dd className="min-w-0 break-all text-ink">{selectedPerson.email || '—'}</dd>
        <dt className="text-muted">{t('colRole')}</dt>
        <dd>
          <Badge tone={getRoleBadgeTone(selectedPerson.role)}>{roleLabel(selectedPerson.role)}</Badge>
        </dd>
        <dt className="text-muted">{t('colStatus')}</dt>
        <dd>
          <StatusBadge
            status={selectedPerson.status === 'active' ? 'ok' : 'warning'}
            label={statusLabel(selectedPerson.status)}
          />
        </dd>
        <dt className="text-muted">{t('colBypass')}</dt>
        <dd className="text-ink">
          {Array.isArray(selectedPerson.bypass_apps) && selectedPerson.bypass_apps.length > 0
            ? t('bypassCount', { count: selectedPerson.bypass_apps.length })
            : t('bypassNone')}
        </dd>
      </dl>
      {size === 'tablet' && (
        <div className="flex flex-col gap-2 border-t border-border-subtle pt-4">
          <Button variant="secondary" icon={Sliders} onClick={() => handleOpenSplit(selectedPerson)}>
            {t('actionSplit')}
          </Button>
          <Button variant="secondary" icon={Lock} onClick={() => setSelectedUserForRevoke(selectedPerson)}>
            {t('actionRevoke')}
          </Button>
          {canAddUsers && (
            <Button variant="danger" icon={Trash2} onClick={() => setSelectedUserForDelete(selectedPerson)}>
              {t('actionDelete')}
            </Button>
          )}
        </div>
      )}
    </div>
  );

  // On a phone the primary action of a person is in the bar; the rest is in a sheet.
  const personFooter = selectedPerson && size === 'phone' && (
    <>
      <Button variant="primary" icon={Sliders} onClick={() => handleOpenSplit(selectedPerson)}>
        {t('actionSplit')}
      </Button>
      <Button variant="secondary" icon={MoreHorizontal} onClick={() => setMoreOpen(true)}>
        {t('moreActions')}
      </Button>
    </>
  );

  // User Columns for Table
  const userColumns: TableColumn<UserAccount>[] = useMemo(
    () => [
      {
        id: 'username',
        header: t('colUsername'),
        cell: (u) => (
          <div className="flex items-center gap-2">
            <CodeText>{u.username}</CodeText>
            <span className="text-[11px] text-muted font-mono">({u.id})</span>
          </div>
        )
      },
      {
        id: 'email',
        header: t('colEmail'),
        cell: (u) => <span className="text-muted">{u.email || '—'}</span>
      },
      {
        id: 'role',
        header: t('colRole'),
        cell: (u) => <Badge tone={getRoleBadgeTone(u.role)}>{roleLabel(u.role)}</Badge>
      },
      {
        id: 'status',
        header: t('colStatus'),
        cell: (u) => <StatusBadge status={u.status === 'active' ? 'ok' : 'warning'} label={statusLabel(u.status)} />
      },
      {
        id: 'bypass',
        header: t('colBypass'),
        cell: (u) => (
          <span className="text-caption font-mono text-muted">
            {Array.isArray(u.bypass_apps) && u.bypass_apps.length > 0
              ? t('bypassCount', { count: u.bypass_apps.length })
              : t('bypassNone')}
          </span>
        )
      },
      {
        id: 'actions',
        header: t('colActions'),
        cell: (u) => (
          <div className="flex items-center gap-1">
            <IconButton icon={Sliders} label={t('actionSplit')} onClick={() => handleOpenSplit(u)} />
            <IconButton icon={Lock} label={t('actionRevoke')} onClick={() => setSelectedUserForRevoke(u)} />
            {canAddUsers && (
              <IconButton
                icon={Trash2}
                variant="danger"
                label={t('actionDelete')}
                onClick={() => setSelectedUserForDelete(u)}
              />
            )}
          </div>
        )
      }
    ],
    [t]
  );

  // Org Columns for Table
  const orgColumns: TableColumn<Organization>[] = useMemo(
    () => [
      {
        id: 'name',
        header: t('organizations.colName'),
        cell: (o) => <span className="text-lead font-bold text-ink">{o.name}</span>
      },
      {
        id: 'slug',
        header: t('organizations.colSlug'),
        cell: (o) => <CodeText>{o.slug}</CodeText>
      },
      {
        id: 'policy',
        header: t('organizations.colPolicy'),
        cell: (o) => (
          <span className="text-body text-ink">
            {o.default_policy === 'deny' ? t('organizations.policyDeny') : t('organizations.policyOpen')}
          </span>
        )
      }
    ],
    [t]
  );

  // Tab Items definition
  const directoryCard = (
    <Card className="space-y-4">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between pb-4 border-b border-border">
        <div className="relative flex-1 max-w-md">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted pointer-events-none" />
          <Input
            id={searchInputId}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('searchPlaceholder')}
            className="pl-9"
            aria-label={t('searchPlaceholder')}
          />
        </div>
        <div className="text-caption tabular-nums text-ink-muted">
          {isUsersError || isLoadingUsers ? '—' : `${filteredUsers.length} / ${users.length}`}
        </div>
      </div>

      {size === 'desktop' ? (
        <Table<UserAccount>
          caption={t('tableTitle')}
          columns={userColumns}
          rows={filteredUsers}
          rowKey={(u) => u.id}
          loading={isLoadingUsers}
          error={isUsersError ? because(t('error.body'), usersError) : null}
          onRetry={() => refetchUsers()}
        />
      ) : (
        <StationRowList label={t('tableTitle')}>
          {filteredUsers.map((u) => (
            <StationRow
              key={u.id}
              kind={u.status === 'active' ? 'service' : 'interrupted'}
              title={u.username}
              meta={`${roleLabel(u.role)}, ${u.email || statusLabel(u.status)}`}
              selected={u.id === selectedPerson?.id}
              onSelect={() => openPerson(u.id)}
            />
          ))}
        </StationRowList>
      )}
    </Card>
  );

  const tabItems: TabItem[] = [
    {
      value: 'members',
      label: (
        <span className="flex items-center gap-2">
          <UserCheck className="h-4 w-4" />
          <span>{t('members.title')}</span>
        </span>
      ),
      content: <MembersPanel />
    },
    {
      value: 'invitations',
      label: (
        <span className="flex items-center gap-2">
          <Mail className="h-4 w-4" />
          <span>{t('panel.title', { ns: 'invitations' })}</span>
        </span>
      ),
      content: <InvitationsPanel inviteOpen={inviteOpen} onInviteOpenChange={setInviteOpen} />
    },
    ...(canAddUsers
      ? [
          {
            value: 'directory',
            label: (
              <span className="flex items-center gap-2">
                <Users className="h-4 w-4" />
                <span>{t('tabDirectory')}</span>
              </span>
            ),
            badge: (
              <span className="text-caption tabular-nums text-ink-muted">
                {isUsersError || isLoadingUsers ? '—' : users.length}
              </span>
            ),
            content:
              size === 'tablet' ? (
                <ResponsiveDetail
                  open={Boolean(selectedPerson)}
                  onClose={closePerson}
                  title={selectedPerson?.username ?? ''}
                  list={directoryCard}
                  placeholder={t('pickPerson')}
                >
                  {personDetail}
                </ResponsiveDetail>
              ) : (
                directoryCard
              )
          }
        ]
      : []),
    {
      value: 'organizations',
      label: (
        <span className="flex items-center gap-2">
          <Building2 className="h-4 w-4" />
          <span>{t('tabOrganizations')}</span>
        </span>
      ),
      badge: (
        <span className="text-caption tabular-nums text-ink-muted">
          {isOrgsError || isLoadingOrgs ? '—' : orgs.length}
        </span>
      ),
      content: (
        <Card className="space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="max-w-prose space-y-1">
              <WithHint about={t('organizations.title')} hint={t('organizations.subtitle')}>
                <h2 className="text-title font-bold text-ink">{t('organizations.title')}</h2>
              </WithHint>
            </div>
            <Button
              variant="secondary"
              size="sm"
              icon={Plus}
              onClick={() => {
                setNewOrgName('');
                setNewOrgSlug('');
                setNewOrgPolicy('open');
                setIsCreateOrgOpen(true);
              }}
            >
              {t('organizations.btnCreate')}
            </Button>
          </div>

          <Table<Organization>
            caption={t('organizations.title')}
            columns={orgColumns}
            rows={orgs}
            rowKey={(o) => o.id}
            loading={isLoadingOrgs}
            onRetry={() => refetchOrgs()}
          />
        </Card>
      )
    },
    {
      value: 'sso',
      label: (
        <span className="flex items-center gap-2">
          <Shield className="h-4 w-4" />
          <span>{t('tabSso')}</span>
        </span>
      ),
      content: (
        <Card className="space-y-4">
          <div className="max-w-prose space-y-1">
            <WithHint about={t('sso.title')} hint={t('sso.body')}>
              <h2 className="text-title font-bold text-ink">{t('sso.title')}</h2>
            </WithHint>
          </div>
          <dl className="grid gap-6 border-t border-border-subtle pt-4 md:grid-cols-2">
            <div className="space-y-1">
              <dt className="text-body font-bold text-ink">{t('sso.status')}</dt>
              <dd>
                <NotMeasured />
              </dd>
            </div>
            <div className="space-y-1">
              <dt className="text-body font-bold text-ink">{t('sso.groupsTitle')}</dt>
              <dd className="max-w-prose text-body text-ink-muted">{t('sso.groupsBody')}</dd>
            </div>
          </dl>
        </Card>
      )
    }
  ];

  const phonePerson = size === 'phone' && selectedPerson;

  return (
    <div className="space-y-6">
      {phonePerson && (
        <ResponsiveDetail open onClose={closePerson} title={selectedPerson.username} list={null} footer={personFooter}>
          {personDetail}
        </ResponsiveDetail>
      )}

      {!phonePerson && (
        <>
          {/* Header */}
          <PageHeader
            title={t('title')}
            actions={
              <div className="flex flex-wrap items-center gap-3 max-md:flex-row-reverse max-md:justify-end">
                <IconButton
                  icon={RefreshCw}
                  label={t('common.refresh', { ns: 'ui' })}
                  onClick={() => {
                    if (canAddUsers) refetchUsers();
                    refetchOrgs();
                  }}
                />
                {canInvite && activeTab !== 'invitations' && (
                  <Button
                    variant="primary"
                    size="md"
                    icon={Mail}
                    onClick={() => {
                      setActiveTab('invitations');
                      setInviteOpen(true);
                    }}
                  >
                    {t('panel.invite', { ns: 'invitations' })}
                  </Button>
                )}
                {canAddUsers ? (
                  <Button variant="secondary" size="md" icon={UserPlus} onClick={handleOpenProvision}>
                    {t('btnProvision')}
                  </Button>
                ) : (
                  <p className="max-w-xs text-right text-caption text-muted">{t('addOnlySuperAdmin')}</p>
                )}
              </div>
            }
          />

          {actionError && (
            <p role="alert" className="text-caption text-danger">
              {actionError}
            </p>
          )}

          {/* Tabs */}
          <Tabs
            items={tabItems}
            value={activeTab}
            onValueChange={(val) => setActiveTab(val as any)}
            label={t('tabsLabel')}
          />
        </>
      )}

      {/* The rest of a person's actions, in a sheet, on a phone. */}
      <BottomSheet open={moreOpen && Boolean(selectedPerson)} onOpenChange={setMoreOpen} title={t('moreActions')}>
        <div className="flex flex-col gap-2 p-2">
          <Button
            variant="secondary"
            icon={Lock}
            onClick={() => {
              setMoreOpen(false);
              setSelectedUserForRevoke(selectedPerson);
            }}
          >
            {t('actionRevoke')}
          </Button>
          {canAddUsers && (
            <Button
              variant="danger"
              icon={Trash2}
              onClick={() => {
                setMoreOpen(false);
                setSelectedUserForDelete(selectedPerson);
              }}
            >
              {t('actionDelete')}
            </Button>
          )}
        </div>
      </BottomSheet>

      {/* MODAL 1: Provision User Dialog */}
      <Dialog
        open={isProvisionOpen}
        onOpenChange={setIsProvisionOpen}
        title={t('provisionDialog.title')}
        hint={t('provisionDialog.desc')}
      >
        <form onSubmit={handleCreateUserSubmit} className="space-y-4 pt-2">
          <FormField label={t('provisionDialog.username')} required>
            <Input
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder={t('provisionDialog.usernamePlaceholder')}
              required
            />
          </FormField>

          <FormField label={t('provisionDialog.email')}>
            <Input
              type="email"
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder={t('provisionDialog.emailPlaceholder')}
            />
          </FormField>

          <FormField label={t('provisionDialog.password')} required>
            <Input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder={t('provisionDialog.passwordPlaceholder')}
            />
          </FormField>

          <FormField label={t('provisionDialog.role')} hint={t('provisionDialog.roleHint')}>
            <Select
              value={newRole}
              onValueChange={(val) => setNewRole(val as any)}
              options={[
                { value: 'user', label: t('roleUser') },
                { value: 'super-admin', label: t('roleSuperAdmin') }
              ]}
            />
          </FormField>

          {newRole === 'super-admin' && (
            <OwnPasswordField value={ownPassword} onChange={setOwnPassword} error={createUserMutation.error} />
          )}
          {createUserMutation.error &&
            !wasDeclined(createUserMutation.error) &&
            (createUserMutation.error as ApiError).code !== 'own_password_wrong' && (
              <p role="alert" className="text-caption text-danger">
                {createFailure(createUserMutation.error)}
              </p>
            )}

          {orgs.length > 0 && (
            <FormField label={t('provisionDialog.org')}>
              <Select
                value={newOrgId}
                onValueChange={setNewOrgId}
                options={orgs.map((o) => ({ value: o.id, label: o.name }))}
              />
            </FormField>
          )}

          <div className="flex justify-end gap-3 pt-4 border-t border-border">
            <Button type="button" variant="secondary" onClick={() => setIsProvisionOpen(false)}>
              {t('provisionDialog.cancel')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={
                createUserMutation.isPending ||
                !newUsername.trim() ||
                !newPassword ||
                (newRole === 'super-admin' && !ownPassword)
              }
            >
              {createUserMutation.isPending ? t('creating') : t('provisionDialog.submit')}
            </Button>
          </div>
        </form>
      </Dialog>

      {/* MODAL 3: Split Tunneling Dialog */}
      <Dialog
        open={Boolean(selectedUserForSplit)}
        onOpenChange={(open) => {
          if (!open) setSelectedUserForSplit(null);
        }}
        title={t('splitDialog.title')}
        description={t('splitDialog.desc')}
      >
        <div className="space-y-4 pt-2">
          <div className="flex gap-2">
            <div className="flex-1">
              <Input
                id={newAppInputId}
                value={newAppInput}
                onChange={(e) => setNewAppInput(e.target.value)}
                placeholder={t('splitDialog.newAppPlaceholder')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddApp();
                  }
                }}
                aria-label={t('splitDialog.newApp')}
              />
            </div>
            <Button type="button" variant="secondary" size="md" onClick={handleAddApp}>
              {t('splitDialog.btnAdd')}
            </Button>
          </div>

          <div className="space-y-2">
            <div className="text-caption font-bold text-muted">{t('splitDialog.presets')}</div>
            <div className="flex flex-wrap gap-2">
              {PRESET_BYPASS_APPS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handleAddPresetApp(preset)}
                  className="min-h-8 rounded-control border border-border-strong px-2.5 font-mono text-caption text-ink hover:bg-surface-hover focus-visible:outline-focus"
                >
                  + {preset}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-caption font-bold text-muted">
              {t('splitDialog.activeApps')} ({bypassApps.length})
            </div>
            {bypassApps.length === 0 ? (
              <div className="text-body text-ink-muted">{t('splitDialog.noApps')}</div>
            ) : (
              <div className="flex max-h-48 flex-wrap gap-2 overflow-y-auto">
                {bypassApps.map((app) => (
                  <span
                    key={app}
                    className="inline-flex min-h-8 items-center gap-1.5 rounded-control bg-surface-sunken px-2.5 font-mono text-caption text-ink"
                  >
                    <span>{app}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveApp(app)}
                      className="text-muted hover:text-danger ml-1"
                      aria-label={t('splitDialog.removeApp', { app })}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-3 pt-4 border-t border-border">
            <Button type="button" variant="secondary" onClick={() => setSelectedUserForSplit(null)}>
              {t('splitDialog.cancel')}
            </Button>
            <Button type="button" variant="primary" onClick={handleSaveSplit} disabled={updateSplitMutation.isPending}>
              {updateSplitMutation.isPending ? t('splitDialog.saving') : t('splitDialog.save')}
            </Button>
          </div>
        </div>
      </Dialog>

      {/* MODAL 4: Revoke sessions */}
      <ConfirmDialog
        open={Boolean(selectedUserForRevoke)}
        onOpenChange={(open) => !open && setSelectedUserForRevoke(null)}
        title={t('revokeDialog.title')}
        description={t('revokeDialog.desc')}
        confirmLabel={t('revokeDialog.confirm')}
        tone="danger"
        busy={revokeSessionsMutation.isPending}
        onConfirm={handleConfirmRevoke}
      />

      {/* MODAL 5: Delete user */}
      <ConfirmDialog
        open={Boolean(selectedUserForDelete)}
        onOpenChange={(open) => {
          if (open) return;
          setSelectedUserForDelete(null);
          deleteUserMutation.reset();
        }}
        title={t('deleteDialog.title', {
          name: selectedUserForDelete?.username ?? ''
        })}
        description={
          selectedUserForDelete?.role === 'super-admin'
            ? `${t('deleteDialog.desc')} ${t('deleteDialog.switch')}`
            : t('deleteDialog.desc')
        }
        confirmLabel={t('deleteDialog.confirm')}
        tone="danger"
        busy={deleteUserMutation.isPending}
        askPassword={selectedUserForDelete?.role === 'super-admin'}
        passwordError={deleteUserMutation.error}
        onConfirm={handleConfirmDelete}
      >
        {leavesSpaces && <p className="text-body text-content">{t('deleteDialog.spaces')}</p>}
        {selectedUserForDelete?.role === 'super-admin' && deleteUserMutation.error && (
          <p role="alert" className="text-caption text-danger">
            {because(t('deleteDialog.failed'), deleteUserMutation.error)}
          </p>
        )}
      </ConfirmDialog>

      {/* MODAL 6: Create Organization Dialog */}
      <Dialog
        open={isCreateOrgOpen}
        onOpenChange={setIsCreateOrgOpen}
        title={t('organizations.createDialog.title')}
        hint={t('organizations.createDialog.desc')}
      >
        <form onSubmit={handleCreateOrgSubmit} className="space-y-4 pt-2">
          <FormField label={t('organizations.createDialog.name')} required>
            <Input
              value={newOrgName}
              onChange={(e) => {
                setNewOrgName(e.target.value);
                if (!newOrgSlug) {
                  setNewOrgSlug(e.target.value.toLowerCase().replace(/[^a-z0-9]/g, '-'));
                }
              }}
              placeholder={t('organizations.createDialog.namePlaceholder')}
              required
            />
          </FormField>

          <FormField label={t('organizations.createDialog.slug')}>
            <Input
              value={newOrgSlug}
              onChange={(e) => setNewOrgSlug(e.target.value)}
              placeholder={t('organizations.createDialog.slugPlaceholder')}
            />
          </FormField>

          <FormField label={t('organizations.createDialog.defaultPolicy')}>
            <Select
              value={newOrgPolicy}
              onValueChange={(val) => setNewOrgPolicy(val as any)}
              options={[
                { value: 'open', label: t('organizations.policyOpen') },
                { value: 'deny', label: t('organizations.policyDeny') }
              ]}
            />
          </FormField>

          {createOrgMutation.error && (
            <p role="alert" className="text-caption text-danger">
              {changeFailed(t('organizations.createDialog.failed'), createOrgMutation.error)}
            </p>
          )}

          <div className="flex justify-end gap-3 pt-4 border-t border-border">
            <Button type="button" variant="secondary" onClick={() => setIsCreateOrgOpen(false)}>
              {t('organizations.createDialog.cancel')}
            </Button>
            <Button type="submit" variant="primary" disabled={createOrgMutation.isPending || !newOrgName.trim()}>
              {createOrgMutation.isPending ? t('creating') : t('organizations.createDialog.submit')}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
