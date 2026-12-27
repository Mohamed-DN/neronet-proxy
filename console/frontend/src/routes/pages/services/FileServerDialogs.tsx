import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { Person } from '../../../services/queries/members';
import type { NetworkService } from '../../../services/queries/services';
import {
  useAddFileServer,
  useChangeFileServer,
  useNewToken,
  useResizeSpace,
  useSetSpaceRight,
  type FileServer,
  type ManagedSpace
} from '../../../services/queries/spaces';
import { spaceRefusal, wholeGib } from '../../../services/spaceWords';
import { Button, Checkbox, CodeText, Dialog, FormField, Input, OwnPasswordField, Select } from '../../../ui';
import { isAboutPassword } from './Refusal';

const NONE = 'none';
const MOST_GIB = 1048576;

/** Why it was refused. With a field for the own password on the screen, that field says what is about it. */
export function Problem({ error, besideField = false }: { error: unknown; besideField?: boolean }) {
  const { t } = useTranslation('spaces');
  if (!error || (besideField && isAboutPassword(error))) return null;
  return (
    <p role="alert" className="rounded-control border border-danger/40 bg-danger-subtle p-3 text-body text-danger">
      {spaceRefusal(t, error)}
    </p>
  );
}

interface FormProps {
  title: string;
  hint?: string;
  description?: string;
  action: string;
  pending: boolean;
  ready: boolean;
  onSubmit: () => void;
  onClose: () => void;
  children: React.ReactNode;
}

function FormDialog({ title, hint, description, action, pending, ready, onSubmit, onClose, children }: FormProps) {
  const { t } = useTranslation('spaces');
  const formId = useId();
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !pending && onClose()}
      title={title}
      hint={hint}
      description={description}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            {t('cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={pending} disabled={!ready}>
            {action}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && !pending) onSubmit();
        }}
      >
        {children}
      </form>
    </Dialog>
  );
}

/** What connects the program beside the file server. Shown once: the server keeps only its fingerprint. */
function Connect({ token, onClose }: { token: string; onClose: () => void }) {
  const { t } = useTranslation('spaces');
  if (window.location.protocol !== 'https:') {
    // The program on the file server takes no other address, and its token would be of no use.
    return (
      <Dialog
        open
        onOpenChange={(open) => !open && onClose()}
        title={t('token.title')}
        footer={
          <Button variant="primary" onClick={onClose}>
            {t('close')}
          </Button>
        }
      >
        <p className="rounded-control bg-warning-subtle p-3 text-body text-content">{t('token.https')}</p>
      </Dialog>
    );
  }
  return (
    <Dialog
      open
      // Only the button: a click beside the dialog would lose the token.
      closable={false}
      onOpenChange={() => {}}
      title={t('token.title')}
      description={t('token.body')}
      footer={
        <Button variant="primary" onClick={onClose}>
          {t('token.done')}
        </Button>
      }
    >
      <ol className="list-decimal space-y-3 ps-5 text-body text-content">
        <li>
          {t('token.run')}
          <CodeText copyable className="mt-1">{`sudo nerofs-spaces connect ${window.location.origin}`}</CodeText>
        </li>
        <li>
          {t('token.paste')}
          <CodeText copyable className="mt-1">
            {token}
          </CodeText>
        </li>
      </ol>
    </Dialog>
  );
}

export function FileServerDialog({
  server,
  services,
  onClose
}: {
  server?: FileServer;
  services: readonly NetworkService[];
  onClose: () => void;
}) {
  const { t } = useTranslation('spaces');
  const add = useAddFileServer();
  const change = useChangeFileServer();
  const { error, isPending } = server ? change : add;
  const [name, setName] = useState(server?.name ?? '');
  const [host, setHost] = useState(server?.host ?? '');
  const [max, setMax] = useState(String(server?.max_gib ?? 100));
  const [service, setService] = useState(server?.service_id ?? NONE);
  const [everyone, setEveryone] = useState(server?.everyone_may_ask ?? false);
  const [password, setPassword] = useState('');
  const gib = wholeGib(max, MOST_GIB);
  if (add.data) return <Connect token={add.data.token} onClose={onClose} />;

  const serviceId = service === NONE ? null : service;
  // Where people are sent, what they are let into, and letting everybody ask, is confirmed with the own password.
  const place =
    !server || host !== server.host || serviceId !== server.service_id || (everyone && !server.everyone_may_ask);
  const save = () => {
    const fields = { name: name.trim(), max_gib: gib! };
    if (!server) {
      add.mutate({
        ...fields,
        host,
        everyone_may_ask: everyone,
        service_id: serviceId,
        current_password: password
      });
      return;
    }
    change.mutate(
      {
        id: server.id,
        ...fields,
        ...(host !== server.host && { host }),
        ...(serviceId !== server.service_id && { service_id: serviceId }),
        // Sent as it was, it would ask for a password that the dialog does not show.
        ...(everyone !== server.everyone_may_ask && { everyone_may_ask: everyone }),
        ...(place && { current_password: password })
      },
      { onSuccess: onClose }
    );
  };
  return (
    <FormDialog
      title={server ? t('server.editTitle', { name: server.name }) : t('server.add')}
      action={t(server ? 'save' : 'server.add')}
      pending={isPending}
      ready={Boolean(gib && name.trim() && host)}
      onSubmit={save}
      onClose={onClose}
    >
      {!server && (
        <p className="rounded-control border border-warning/40 bg-warning-subtle p-3 text-body text-content">
          {t('server.backup')}
        </p>
      )}
      <FormField label={t('server.name')} hint={t('server.nameHint')} required>
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
      </FormField>
      <FormField label={t('server.host')} hint={t('server.hostHint')} required>
        <Input
          value={host}
          onChange={(e) => setHost(e.target.value.trim().toLowerCase())}
          maxLength={253}
          autoCapitalize="none"
          spellCheck={false}
        />
      </FormField>
      <FormField label={t('server.max')} hint={t('server.maxHint')} required>
        <Input inputMode="numeric" value={max} onChange={(e) => setMax(e.target.value)} maxLength={7} />
      </FormField>
      <FormField label={t('server.service')} hint={t(server?.service_hidden ? 'server.hidden' : 'server.serviceHint')}>
        <Select
          value={service}
          onValueChange={(next) => next && setService(next)}
          options={[
            { value: NONE, label: t('server.noService') },
            ...services
              .filter((s) => s.kind !== 'network')
              .map((s) => ({ value: s.id, label: `${s.name} (${s.device_name})` }))
          ]}
        />
      </FormField>
      <Checkbox label={t('right.everyone')} checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />
      {place && <OwnPasswordField optional value={password} onChange={setPassword} error={error} />}
      <Problem error={error} besideField={place} />
    </FormDialog>
  );
}

export function TokenDialog({ server, onClose }: { server: FileServer; onClose: () => void }) {
  const { t } = useTranslation('spaces');
  const renew = useNewToken();
  const [password, setPassword] = useState('');
  if (renew.data) return <Connect token={renew.data.token} onClose={onClose} />;
  return (
    <FormDialog
      title={t('token.newTitle', { name: server.name })}
      description={t('token.newBody')}
      action={t('token.new')}
      pending={renew.isPending}
      ready
      onSubmit={() => renew.mutate({ id: server.id, current_password: password })}
      onClose={onClose}
    >
      <OwnPasswordField optional value={password} onChange={setPassword} error={renew.error} />
      <Problem error={renew.error} besideField />
    </FormDialog>
  );
}

export function RightDialog({
  server,
  people,
  onClose
}: {
  server: FileServer;
  people: readonly Person[];
  onClose: () => void;
}) {
  const { t } = useTranslation('spaces');
  const set = useSetSpaceRight();
  const [user, setUser] = useState('');
  const [count, setCount] = useState('0');
  const [size, setSize] = useState('0');
  const number = (text: string, max: number) => (text.trim() === '0' ? 0 : wholeGib(text, max));
  const right = { free_spaces: number(count, 1000), free_gib: number(size, MOST_GIB) };
  // Spaces without a size, or a size without spaces, would be kept and let nobody through.
  const half = (at: 'free_spaces' | 'free_gib', other: 'free_spaces' | 'free_gib') =>
    right[at] === 0 && Boolean(right[other]) ? t('right.half') : null;
  const [noCount, noSize] = [half('free_spaces', 'free_gib'), half('free_gib', 'free_spaces')];
  const ready = Boolean(user) && right.free_spaces !== null && right.free_gib !== null && !noCount && !noSize;
  return (
    <FormDialog
      title={t('right.title', { name: server.name })}
      hint={t('right.body')}
      action={t('save')}
      pending={set.isPending}
      ready={ready}
      onSubmit={() =>
        set.mutate(
          { id: server.id, user, right: right as { free_spaces: number; free_gib: number } },
          { onSuccess: onClose }
        )
      }
      onClose={onClose}
    >
      <FormField label={t('right.who')} required>
        <Select
          value={user || undefined}
          onValueChange={(next) => next && setUser(next)}
          placeholder={t('right.choose')}
          options={[...people]
            .sort((a, b) => a.username.localeCompare(b.username))
            .map((p) => ({ value: p.id, label: p.username }))}
        />
      </FormField>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <FormField label={t('right.count')} error={noCount}>
          <Input inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} maxLength={4} />
        </FormField>
        <FormField label={t('right.size')} error={noSize}>
          <Input inputMode="numeric" value={size} onChange={(e) => setSize(e.target.value)} maxLength={7} />
        </FormField>
      </div>
      <Problem error={set.error} />
    </FormDialog>
  );
}

export function SizeDialog({ space, max, onClose }: { space: ManagedSpace; max: number; onClose: () => void }) {
  const { t } = useTranslation('spaces');
  const resize = useResizeSpace();
  const [size, setSize] = useState(String(space.size_gib));
  const gib = wholeGib(size, max);
  return (
    <FormDialog
      title={t('size.title', { name: space.name })}
      hint={t('size.body')}
      action={t('save')}
      pending={resize.isPending}
      ready={gib !== null}
      onSubmit={() => resize.mutate({ id: space.id, size_gib: gib! }, { onSuccess: onClose })}
      onClose={onClose}
    >
      <FormField label={t('sizeLabel')} required>
        <Input inputMode="numeric" value={size} onChange={(e) => setSize(e.target.value)} maxLength={7} />
      </FormField>
      <Problem error={resize.error} />
    </FormDialog>
  );
}
