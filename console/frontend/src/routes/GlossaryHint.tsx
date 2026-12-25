import { useTranslation } from 'react-i18next';

import { Hint } from '../ui/Hint';

/**
 * Every term id in `locales/<lang>/glossary.json` under `terms`. A test checks that
 * this list and the JSON keys match, so a term cannot be used before it is
 * defined in both languages.
 */
export const GLOSSARY_TERM_IDS = [
  'device',
  'network',
  'registration',
  'overlayAddress',
  'publicKey',
  'posture',
  'notReported',
  'quarantine',
  'revoke',
  'subnetwork',
  'accessRules',
  'path',
  'networkLink',
  'signedCode',
  'peer',
  'traffic',
  'received',
  'sent',
  'responseTime',
  'relay',
  'gateway',
  'internetExit',
  'userDevice',
  'onion',
  'keyExchange',
  'contactAddress',
  'addressRange',
  'hiddenGroup',
  'group',
  'controlServer',
  'riskScore',
  'connectionTest',
  'withoutAdminRights',
  'acl',
  'zeroTrust',
  'packetTest',
  'compiledPolicy',
  'policyVersion',
  'auditChain',
  'checkpoint',
  'siem',
  'mfa',
  'recoveryCode',
  'cryptoShredding',
  'dualAuthorization',
  'legalHold',
  'deadMansSwitch',
  'warrantCanary',
  'splitTunneling',
  'netmap',
  'sso',
  'dns',
  'vcpu',
  'preAuthKey',
  'wireguardConfig',
  'wireguard',
  'mebibyte'
] as const;

export type GlossaryTermId = (typeof GLOSSARY_TERM_IDS)[number];

export type GlossaryHintProps =
  | {
      /** A glossary entry: the explanation and the trigger name come from `glossary.json`. */
      term: GlossaryTermId;
      className?: string;
    }
  | {
      /** Copy the caller already translated, with the trigger's accessible name. */
      text: string;
      /** Accessible name for the trigger, e.g. "More about overlay address". */
      label: string;
      className?: string;
    };

/** The small "i" with an entry of the glossary, beside a word that needs one. */
export function GlossaryHint(props: GlossaryHintProps) {
  const { t } = useTranslation('glossary');
  const text = 'term' in props ? t(`terms.${props.term}.body`) : props.text;
  const label = 'term' in props ? t('ariaLabel', { term: t(`terms.${props.term}.term`) }) : props.label;

  return (
    <Hint label={label} className={props.className}>
      {text}
    </Hint>
  );
}
