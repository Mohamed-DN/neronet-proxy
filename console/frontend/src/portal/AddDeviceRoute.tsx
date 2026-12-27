import type { TFunction } from 'i18next';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router';
import { AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { generateDeviceKeys, KeyGenerationUnavailable } from '../devices/keys';
import {
  buildAmneziaConfig,
  buildVlessLink,
  buildProfileConfig,
  buildStrictNetworkConfig,
  type AccessMethod,
  type ProfileDeviceResponse
} from '../devices/wgConfig';
import { ApiError } from '../services/apiClient';
import { because, changeFailed } from '../services/because';
import {
  takeNames,
  useNoGateway,
  useProfileExits,
  useProfileMethods,
  useRegisterProfileDevice
} from '../services/queries/devices';
import { useDeleteOwnDevice } from '../services/queries/nodes';
import { canChooseGateway } from '../services/roles';
import { ROUTES } from '../routes/paths';
import { Button } from '../ui/Button';
import { cn } from '../ui/cn';
import { FormField } from '../ui/FormField';
import { Input } from '../ui/Input';
import { PageHeader } from '../ui/PageHeader';
import { Select } from '../ui/Select';
import { Switch } from '../ui/Switch';
import { AddResult, type AddResultData } from './AddResult';
import { AccessMethodPicker } from './AccessMethodPicker';
import { ChoiceRow } from './ChoiceRow';
import { detectPlatform, isMobilePlatform, type Platform } from './platform';
import { PlatformPicker } from './PlatformPicker';
import { WhoseDevice } from './WhoseDevice';
import { ChoicesHint, WithHint } from '../ui/Hint';

const NAME_MIN = 1;
const NAME_MAX = 64;
/** What "Rifai l'accesso" brings along of the old device (MeRoute). */
export interface Replaced {
  replaces?: string;
  name?: string;
  onlyMe?: boolean | null;
  method?: AccessMethod;
  exit?: string | null;
  dnsName?: string | null;
}

const SECONDARY_LARGE =
  'inline-flex h-11 items-center justify-center gap-2 rounded-control border border-border-strong bg-surface-raised px-4 text-body font-medium text-content hover:bg-surface-hover focus-visible:outline-focus';

type AlertKind =
  | 'noCrypto'
  | 'noGateway'
  | 'blockedOwner'
  | 'keyInUse'
  | 'exitNotPermitted'
  | 'exitGone'
  | 'methodGone';

function alertText(t: TFunction<'portal'>, error: unknown): string {
  const kind = alertKindFor(error);
  return kind ? t(`add.error.${kind}`) : changeFailed(t('add.error.generic'), error);
}

function alertKindFor(error: unknown): AlertKind | null {
  if (error instanceof KeyGenerationUnavailable) return 'noCrypto';
  if (error instanceof ApiError && error.status === 403 && error.code === 'exit_not_permitted')
    return 'exitNotPermitted';
  if (error instanceof ApiError && error.status === 404 && error.code === 'no_such_exit') return 'exitGone';
  if (error instanceof ApiError && error.status === 409) {
    // Older servers name the reason only in `error`; the message is that same word then.
    const reason = error.code ?? error.message;
    if (reason === 'no_profile_gateway') return 'noGateway';
    if (reason === 'owner_has_blocked_device') return 'blockedOwner';
    if (reason === 'method_not_available') return 'methodGone';
    // Only a taken key is "key already in use"; any other conflict is told by its status.
    return reason === 'public_key_in_use' ? 'keyInUse' : null;
  }
  return null;
}

/** An old access that could not be removed, and how to try again. */
interface StillThere {
  error: unknown;
  retry: () => unknown;
}

/**
 * Adds a phone or computer, platform first: which device, a name, one button.
 * The keys are made here, in the browser; only the name and the two public
 * values go to the server. What comes back is shown once by AddResult.
 */
export default function AddDeviceRoute() {
  const { t } = useTranslation('portal');
  const { user } = useAuth();
  const location = useLocation();
  const register = useRegisterProfileDevice();
  const exitsQuery = useProfileExits();
  const exits = useMemo(
    () => (Array.isArray(exitsQuery.data?.exits) ? exitsQuery.data.exits : []),
    [exitsQuery.data?.exits]
  );
  // The choice is offered only when the server offers it: no exits, or no right to choose, and it is not mentioned.
  const offersExit = exitsQuery.isSuccess && exitsQuery.data.can_choose === true && exits.length > 0;

  // ADR 0036: the choice is shown only when the server offers more than one way. A server
  // that does not know the question (an older one) or fails to answer it means plain WireGuard.
  const methodsQuery = useProfileMethods();
  const noGateway = useNoGateway();

  const detected = useMemo(() => detectPlatform(), []);
  const [platform, setPlatform] = useState<Platform | null>(detected);
  const [platformError, setPlatformError] = useState(false);
  // "Rifai l'accesso" arrives here with what the old device was, so the new access keeps it.
  const old = (location.state ?? {}) as Replaced;
  const [customName, setCustomName] = useState<string | null>(old.name ?? null);
  const [nameError, setNameError] = useState<string | null>(null);
  // Nobody can guess this one, so nothing is chosen for the person: a wrong answer opens or closes things by name.
  const [onlyMe, setOnlyMe] = useState<boolean | null>(old.onlyMe ?? null);
  const [whoError, setWhoError] = useState(false);
  const whoGroup = useId();
  const [fullTunnel, setFullTunnel] = useState(Boolean(old.exit));
  const [exitId, setExitId] = useState(old.exit ?? undefined);
  const [chosenMethod, setChosenMethod] = useState(old.method ?? null);
  const dropOld = useDeleteOwnDevice();
  // Undefined until the old access was dealt with; null when it is gone; else why it is still there, and how to retry.
  const [kept, setKept] = useState<StillThere | null>();
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AddResultData | null>(null);
  const alertRef = useRef<HTMLDivElement>(null);

  // The way for networks that block VPNs needs a program a phone cannot run, so a phone is not offered it.
  const methods = useMemo(
    () =>
      (methodsQuery.data ?? [])
        .map((m) => m.id)
        .filter((id) => id !== 'wireguard-wss' || !platform || !isMobilePlatform(platform)),
    [methodsQuery.data, platform]
  );
  const offersMethod = methodsQuery.isSuccess && methods.length > 1;
  const method: AccessMethod =
    offersMethod && chosenMethod && methods.includes(chosenMethod) ? chosenMethod : 'wireguard';

  const chosenExit = exits.find((e) => e.node_id === exitId) ?? exits.find((e) => e.online) ?? exits[0];
  const username = user?.username ?? '';
  const defaultName = platform
    ? (username ? t(`add.defaultName.${platform}`, { user: username }) : t(`add.platform.${platform}`)).slice(
        0,
        NAME_MAX
      )
    : '';
  const name = customName ?? defaultName;

  // Focus goes to a failure so that a screen reader and a keyboard both land on it.
  useEffect(() => {
    if (alert) alertRef.current?.focus();
  }, [alert]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!platform) {
      setPlatformError(true);
      return;
    }
    setPlatformError(false);
    const trimmed = name.trim();
    if (trimmed.length < NAME_MIN || trimmed.length > NAME_MAX) {
      setNameError(t('add.nameRequired'));
      return;
    }
    setNameError(null);
    if (onlyMe === null) {
      setWhoError(true);
      return;
    }
    setAlert(null);
    setBusy(true);
    try {
      const keys = await generateDeviceKeys();
      const exitNodeId = fullTunnel && offersExit && chosenExit ? chosenExit.node_id : undefined;
      const device = await register.mutateAsync({
        name: trimmed,
        public_key: keys.publicKey,
        preshared_key: keys.presharedKey,
        only_me: onlyMe,
        // Null takes the exit of the old access off; left out, whoever may not choose one keeps what was set for them.
        ...(exitNodeId ? { exit_node_id: exitNodeId } : old.exit && offersExit ? { exit_node_id: null } : {}),
        ...(method !== 'wireguard' ? { access_method: method } : {}),
        ...(old.replaces ? { replaces: old.replaces } : {})
      });
      const profileOf = (made: ProfileDeviceResponse) => {
        const strictInfo = made.strict_network ?? null;
        const strict = strictInfo
          ? { info: strictInfo, config: buildStrictNetworkConfig(keys, made, strictInfo) }
          : null;
        // The profile text follows the method the server confirmed; an answer without what that
        // method needs is a failure, never a profile that would not connect.
        let config: string;
        if (method === 'amneziawg') {
          if (!made.amneziawg?.endpoint || !made.amneziawg.params) throw new Error('amneziawg answer incomplete');
          config = buildAmneziaConfig(keys, made, made.amneziawg);
        } else if (method === 'vless-reality') {
          config = buildVlessLink(made);
        } else if (method === 'wireguard-wss') {
          if (!strict) throw new Error('strict network answer incomplete');
          config = strict.config;
        } else {
          config = buildProfileConfig(keys, made);
        }
        return { config, strict };
      };
      const deliver = async () => {
        // Built before the old access goes: an answer that gives no usable profile takes nothing away.
        let profile = profileOf(device);
        if (old.replaces) {
          try {
            await dropOld.mutateAsync(old.replaces).catch((error: unknown) => {
              // Gone already is what was asked.
              if (!(error instanceof ApiError && error.status === 404)) throw error;
            });
            setKept(null);
            if (trimmed === old.name) {
              profile = profileOf({ ...device, ...(await takeNames(device.device_id, trimmed, old.dnsName)) });
            }
          } catch (error) {
            setKept({ error, retry: deliver });
          }
        }
        setResult({
          deviceId: device.device_id,
          name: trimmed,
          platform,
          sameDevice: detected === platform,
          exitName: device.exit?.name,
          method,
          endpoint: device.gateway.endpoint,
          ...profile
        });
      };
      await deliver();
    } catch (error) {
      if (error instanceof ApiError && error.status === 400) {
        setNameError(t('add.nameRequired'));
      } else {
        setAlert(alertText(t, error));
      }
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    return (
      <>
        <PageHeader title={t('add.title')} className="mb-7" />
        {kept === null && (
          <p role="status" className="mb-6 text-body text-content">
            {t('add.replace.done', { name: old.name })}
          </p>
        )}
        {kept && (
          <div role="alert" className="mb-6 space-y-3 rounded-card bg-danger-subtle p-3 text-body text-content">
            <p>{because(t('add.replace.left', { name: old.name }), kept.error)}</p>
            <Button loading={dropOld.isPending} onClick={() => void kept.retry()}>
              {t('add.replace.retry')}
            </Button>
          </div>
        )}
        <AddResult result={result} />
      </>
    );
  }

  // Said before the form is filled, and not after.
  if (noGateway) {
    const chooses = canChooseGateway(user);
    return (
      <>
        <PageHeader title={t('add.title')} className="mb-7" />
        <p className="text-body text-content">{t(chooses ? 'add.noGateway.admin' : 'add.noGateway.member')}</p>
        {chooses && (
          <Link to={`${ROUTES.settings}/gateway`} className={cn(SECONDARY_LARGE, 'mt-4')}>
            {t('add.openSettings')}
          </Link>
        )}
      </>
    );
  }

  return (
    <>
      <PageHeader title={t('add.title')} className="mb-7" />
      {old.replaces && <p className="mb-6 text-body text-content">{t('add.replace.first', { name: old.name })}</p>}

      <WhoseDevice />

      {alert && (
        <div
          ref={alertRef}
          role="alert"
          tabIndex={-1}
          className="mb-6 flex items-start gap-2 rounded-card bg-danger-subtle p-3 text-body text-content focus-visible:outline-focus"
        >
          <AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
          <p>{alert}</p>
        </div>
      )}

      <form onSubmit={onSubmit} noValidate className="space-y-8">
        <fieldset>
          <legend className="text-heading font-medium text-content">
            <WithHint about={t('add.platform.legend')} hint={t('add.platform.limits')}>
              {t('add.platform.legend')}
            </WithHint>
          </legend>
          <div className="mt-3">
            <PlatformPicker
              value={platform}
              onChange={(next) => {
                setPlatform(next);
                setPlatformError(false);
              }}
              detected={detected}
            />
          </div>
          {platformError && (
            <p role="alert" className="mt-2 text-body text-danger">
              {t('add.platform.required')}
            </p>
          )}
        </fieldset>

        <fieldset>
          <legend className="flex items-center gap-1.5 text-heading font-medium text-content">
            {t('add.who.legend')}
            <ChoicesHint
              about={t('add.who.legend')}
              choices={[
                { title: t('add.who.me'), body: t('add.who.meBody') },
                { title: t('add.who.others'), body: t('add.who.othersBody') }
              ]}
            />
          </legend>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {([true, false] as const).map((mine) => (
              <ChoiceRow
                key={String(mine)}
                group={whoGroup}
                value={mine ? 'me' : 'others'}
                checked={onlyMe === mine}
                onChoose={() => {
                  setOnlyMe(mine);
                  setWhoError(false);
                }}
                title={t(mine ? 'add.who.me' : 'add.who.others')}
                body={t(mine ? 'add.who.meBody' : 'add.who.othersBody')}
              />
            ))}
          </div>
          {whoError && (
            <p role="alert" className="mt-2 text-body text-danger">
              {t('add.who.required')}
            </p>
          )}
        </fieldset>

        {offersMethod && (
          <fieldset>
            <legend className="flex items-center gap-1.5 text-heading font-medium text-content">
              {t('add.method.legend')}
              <ChoicesHint
                about={t('add.method.legend')}
                choices={methods.map((m) => ({ title: t(`add.method.${m}.title`), body: t(`add.method.${m}.body`) }))}
              />
            </legend>
            <div className="mt-3">
              <AccessMethodPicker methods={methods} value={method} onChange={setChosenMethod} />
            </div>
          </fieldset>
        )}

        <FormField label={t('add.name')} hint={t('add.nameHint')} error={nameError} required>
          <Input
            value={name}
            onChange={(event) => setCustomName(event.target.value)}
            autoComplete="off"
            className="h-11"
          />
        </FormField>

        {offersExit && (
          <div className="space-y-3">
            <Switch
              checked={fullTunnel}
              onCheckedChange={setFullTunnel}
              label={t('add.exit.toggle')}
              hint={t('add.exit.hint')}
            />
            {fullTunnel && (
              <>
                {exits.length > 1 && chosenExit && (
                  <FormField label={t('add.exit.picker')}>
                    <Select
                      value={chosenExit.node_id}
                      onValueChange={setExitId}
                      options={exits.map((e) => ({
                        value: e.node_id,
                        label: e.name + (e.online ? '' : t('add.exit.offline'))
                      }))}
                      className="h-11"
                    />
                  </FormField>
                )}
                <p className="text-body text-muted">{t('add.exit.privacy')}</p>
              </>
            )}
          </div>
        )}

        <Button
          type="submit"
          variant="primary"
          size="lg"
          loading={busy}
          loadingLabel={t('add.working')}
          className="w-full sm:w-auto"
        >
          {busy ? t('add.working') : t('add.submit')}
        </Button>
      </form>

      <div className="mt-8 border-t border-border-subtle pt-4">
        <Link to="/me" className={cn(SECONDARY_LARGE, 'w-full sm:w-auto')}>
          {t('add.cancel')}
        </Link>
      </div>
    </>
  );
}
