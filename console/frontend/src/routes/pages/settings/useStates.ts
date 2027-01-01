import { useTranslation } from 'react-i18next';

import { useAuth } from '../../../context/AuthContext';
import { formatDate, formatDuration } from '../../../i18n/format';
import { useAccessMethods } from '../../../services/queries/accessMethods';
import { useConnectKeys } from '../../../services/queries/connectKeys';
import { useOrganizationConnectionOrder } from '../../../services/queries/connectionOrder';
import { useDeviceList } from '../../../services/queries/deviceList';
import { useProfileGateways } from '../../../services/queries/devices';
import { useNameFilter } from '../../../services/queries/nameFilter';
import { useSharedConnection } from '../../../services/queries/sharedSignIn';
import { useSplitDns } from '../../../services/queries/splitDns';
import { standInState, useStandIn } from '../../../services/queries/standIn';
import { useHybridDevices } from '../../../services/queries/users';
import { effectiveRole } from '../../../services/roles';
import type { Organization } from '../../../services/types';
import { useOwnDevices } from '../OwnDevicesCard';
import type { SettingsCard } from './cards';

export interface SettingState {
  text: string;
  /** Something is missing or does not work. */
  warn?: boolean;
}

/** How every entry of the settings is set now, in a word or two. One that is not known is left out, never guessed. */
export function useStates(organization: Organization): Partial<Record<SettingsCard, SettingState | undefined>> {
  const { t, i18n } = useTranslation(['settings', 'connection', 'survival']);
  const superAdmin = effectiveRole(useAuth().user) === 'super-admin';
  const { id } = organization;
  const signed = useDeviceList(id, true).data;
  const gateways = useProfileGateways().data;
  const methods = useAccessMethods(id).data;
  const order = useOrganizationConnectionOrder().data;
  const weak = useHybridDevices(id, organization.require_hybrid !== undefined).data?.without?.length;
  const filters = useNameFilter().data?.devices;
  const splits = useSplitDns().data?.devices;
  const own = useOwnDevices().data?.mode;
  const neroid = useSharedConnection(superAdmin).data;
  const keys = useConnectKeys(true).data;
  const standIn = useStandIn(superAdmin).data;

  const plain = (text: string | null | undefined) => (text ? { text } : undefined);
  const warn = (text: string) => ({ text, warn: true });
  const onOff = (on: boolean) => ({ text: t(on ? 'state.on' : 'state.off') });

  const gateway = gateways?.find((one) => one.is_default) ?? gateways?.[0];
  const open = methods && [methods.wireguard_wss, methods.amneziawg, methods.vless].filter(Boolean).length;
  const waits = signed?.waiting && Object.values(signed.waiting).some((names) => names.length > 0);
  const filtering = filters?.filter((device) => device.mode !== 'none');

  const ailing = (['failed', 'silent', 'refused'] as const).find((state) =>
    filtering?.some((device) => device.state === state)
  );
  const splitting = splits?.filter((device) => device.domains.length > 0);
  const unheard = (['silent', 'refused'] as const).find((state) => splitting?.some((device) => device.state === state));
  const survival = standIn && standInState(standIn);
  const live = keys?.filter((key) => !key.ended_at).length;

  return {
    admission:
      organization.require_device_approval === undefined
        ? undefined
        : { text: t(organization.require_device_approval ? 'state.approval' : 'state.noApproval') },
    signed:
      signed &&
      (!signed.uploaded_at
        ? { text: t('state.unsigned') }
        : waits
          ? warn(t('state.signAgain'))
          : plain(formatDate(i18n.language, signed.uploaded_at))),
    gateway:
      gateways &&
      (!gateway
        ? warn(t('state.none'))
        : gateway.online
          ? { text: gateway.name }
          : warn(t('state.silent', { name: gateway.name }))),
    methods: open === undefined ? undefined : open ? { text: t('state.protocols', { count: open }) } : onOff(false),
    order: order?.own && { text: t(order.own.order ? 'connection:mode.custom' : 'connection:org.automatic') },
    quantum: organization.require_hybrid
      ? { text: t('state.required') }
      : weak === undefined
        ? undefined
        : { text: weak > 0 ? t('quantum.without', { count: weak }) : t('state.on') },
    filter:
      filters &&
      (filters.length === 0
        ? { text: t('state.needsGateway') }
        : ailing
          ? warn(t(`state.filter.${ailing}`))
          : onOff(Boolean(filtering?.length))),
    split:
      splits &&
      (splits.length === 0
        ? { text: t('state.needsGateway') }
        : unheard
          ? warn(t(`state.filter.${unheard}`))
          : onOff(Boolean(splitting?.length))),
    ending: plain(organization.search_domain || `${organization.slug}.neronet`),
    own: own && onOff(own !== 'off'),
    connection:
      neroid &&
      (!neroid.configured
        ? { text: t('state.unlinked') }
        : neroid.trouble
          ? warn(t(`state.neroid.${neroid.trouble === 'new_key' ? 'new_key' : 'client_refused'}`))
          : onOff(neroid.enabled)),
    programs: keys && { text: live ? t('state.live', { count: live }) : t('state.noKeys') },
    alone: plain(formatDuration(i18n.language, organization.max_netmap_staleness_seconds, 'long')),
    survival: survival && {
      text: t(`survival:state.${survival}`),
      warn: ['notReady', 'question', 'active', 'returning'].includes(survival)
    },
    level: { text: t(organization.profile === 'regulated' ? 'profileRegulated' : 'profileStandard') }
  };
}
