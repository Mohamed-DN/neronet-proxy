import { useState } from 'react';
import { CircleCheck, Loader } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { because } from '../services/because';
import { useAuth } from '../context/AuthContext';
import { nodePath } from '../routes/paths';
import { useCreateRegistrationKey } from '../services/queries/devices';
import { useNodes } from '../services/queries/nodes';
import { AdmissionActions } from '../routes/pages/nodes/AdmissionActions';
import { holdOf, knowsAdmission } from '../services/admission';
import { canDeclareLocation } from '../services/roles';
import { Button, Checkbox, FormField, Input } from '../ui';
import { CommandBlock } from './CommandBlock';

const BUILD =
  'sudo docker build -t neronet-node -f docker/Dockerfile.node https://github.com/Mohamed-DN/neronet-proxy.git#main';

/**
 * The host's network, so that the server's own services are what the others reach; root and
 * NET_ADMIN, because the tunnel is a network interface; no local proxies, which a server
 * does not need and whose ports it often has in use.
 */
const runCommand = (origin: string, key: string, wholeNetwork: boolean) =>
  [
    'sudo docker run -d --name neronet-node --restart unless-stopped',
    '--network host --user 0 --cap-add NET_ADMIN --device /dev/net/tun',
    '-v neronet-node:/var/lib/neronet',
    '-e SOVEREIGN_DATAPLANE=tun',
    `-e SOVEREIGN_CONTROL_PLANE_URL=${origin}`,
    `-e SOVEREIGN_ENROLMENT_KEY=${key}`,
    ...(wholeNetwork ? ['-e SOVEREIGN_LAN_NETWORKS=auto -e SOVEREIGN_LAN_WHOLE=true'] : []),
    'neronet-node -http-addr= -socks-addr='
  ].join(' \\\n  ');

/** For a console whose certificate no public authority signed. */
const OWN_CA = '-v /path/ca.crt:/ca.crt:ro -e SOVEREIGN_CONTROL_PLANE_CA=/ca.crt';

const NAME_MAX = 64;

/** Whether the server may have named a device `name` when asked for `wanted`: a taken name gets a number, within 63 characters. */
function isNamedAfter(name: string, wanted: string): boolean {
  const suffix = / \d+$/.exec(name)?.[0] ?? '';
  return [wanted, wanted.slice(0, NAME_MAX - 1 - suffix.length) + suffix].some(
    (possible) => possible.toLowerCase() === name.toLowerCase()
  );
}

/** Adds a Linux server: a name, two commands to paste, and the moment it shows up. */
export function AgentSetup() {
  const { t } = useTranslation('devices');
  const createKey = useCreateRegistrationKey();
  const { user } = useAuth();
  const [name, setName] = useState('');
  const [preApproved, setPreApproved] = useState(false);
  const [wholeNetwork, setWholeNetwork] = useState(false);
  const [asked, setAsked] = useState<{ name: string; known: ReadonlySet<string> } | null>(null);
  const key = createKey.data?.enrolment_string;
  const fleet = useNodes({ refetchIntervalMs: key ? 3000 : undefined });

  const joined = asked
    ? fleet.data?.find((n) => !asked.known.has(n.id) && isNamedAfter(n.name ?? '', asked.name))
    : undefined;

  if (!key || !asked) {
    return (
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          const wanted = name.trim().replace(/\s+/g, ' ');
          if (!wanted) return;
          setAsked({ name: wanted, known: new Set((fleet.data ?? []).map((n) => n.id)) });
          createKey.mutate({ name: wanted, preApproved });
        }}
      >
        <FormField
          label={t('devices.agent.name')}
          hint={t('devices.agent.nameHint')}
          error={createKey.isError ? because(t('devices.agent.failed'), createKey.error) : null}
          required
        >
          <Input
            value={name}
            maxLength={NAME_MAX}
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
        </FormField>
        {knowsAdmission(fleet.data ?? []) && (
          <Checkbox
            label={t('devices.agent.preApproved')}
            checked={preApproved}
            onChange={(event) => setPreApproved(event.target.checked)}
          />
        )}
        <div>
          <Checkbox
            label={t('devices.agent.wholeNetwork')}
            checked={wholeNetwork}
            onChange={(event) => setWholeNetwork(event.target.checked)}
          />
          {wholeNetwork && <p className="mt-1 text-caption text-muted">{t('devices.agent.wholeNetworkHint')}</p>}
        </div>
        <Button
          type="submit"
          variant="primary"
          disabled={!name.trim() || fleet.isLoading}
          loading={createKey.isPending}
        >
          {t('devices.agent.create')}
        </Button>
      </form>
    );
  }

  const held = joined ? holdOf(joined) : null;

  return (
    <div className="space-y-4">
      {/* Once the server is in, the commands are spent and only the outcome matters. */}
      {!joined && (
        <>
          <p className="text-body text-content">{t('devices.agent.howTo')}</p>
          <ol className="space-y-4">
            <li className="space-y-2">
              <p className="text-body font-medium text-content">{t('devices.agent.step1')}</p>
              <CommandBlock label={t('devices.agent.step1')}>{BUILD}</CommandBlock>
            </li>
            <li className="space-y-2">
              <p className="text-body font-medium text-content">{t('devices.agent.step2')}</p>
              <CommandBlock label={t('devices.agent.step2')} data-testid="agent-run-command">
                {runCommand(window.location.origin, key, wholeNetwork)}
              </CommandBlock>
              <p className="text-caption text-muted">{t('devices.agent.expiry')}</p>
            </li>
          </ol>
        </>
      )}

      <div role="status" className="flex items-start gap-3 rounded-control border border-border p-3 text-body">
        {joined && held ? (
          <div className="space-y-3">
            <p className="font-medium">{t('devices.agent.held', { name: joined.name })}</p>
            <AdmissionActions device={joined} mayDecide={canDeclareLocation(user)} />
          </div>
        ) : joined ? (
          <>
            <CircleCheck aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-success" />
            <span>
              <span className="font-medium">
                {t('devices.agent.joined', { name: joined.name, address: joined.overlay_ipv4 ?? '' })}
              </span>{' '}
              <Link to={nodePath(joined.id)} className="underline underline-offset-2">
                {t('devices.agent.open')}
              </Link>
            </span>
          </>
        ) : (
          <>
            <Loader
              aria-hidden="true"
              className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-muted motion-reduce:animate-none"
            />
            <span>{t('devices.agent.waiting', { name: asked.name })}</span>
          </>
        )}
      </div>

      {!joined && (
        <details className="text-body">
          <summary className="cursor-pointer py-1 text-muted hover:text-content">{t('devices.agent.trouble')}</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-content">
            <li>{t('devices.agent.troubleLogs')}</li>
            <li>{t('devices.agent.troubleNetwork', { origin: window.location.origin })}</li>
            <li>{t('devices.agent.troubleKnown')}</li>
            <li>{t('devices.agent.troubleCertificate', { option: OWN_CA })}</li>
          </ul>
        </details>
      )}
    </div>
  );
}
