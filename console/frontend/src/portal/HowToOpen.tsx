import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { CodeText } from '../ui/CodeText';
import { Segmented } from '../ui/Segmented';
import { PLATFORMS, detectPlatform, type Platform } from './platform';

/** The address of a shared folder and the steps to open it, for the device in the person's hand or another one. */
export function HowToOpen({
  addressFor,
  lines = [],
  children
}: {
  addressFor: (platform: Platform) => string;
  /** What else has to be typed: its name, and the text to copy. */
  lines?: [string, string][];
  children?: ReactNode;
}) {
  const { t } = useTranslation(['spaces', 'portal']);
  const [platform, setPlatform] = useState<Platform>(() => detectPlatform() ?? 'windows');
  return (
    <div className="space-y-5">
      <Segmented
        label={t('open.device')}
        value={platform}
        onChange={setPlatform}
        options={PLATFORMS.map((p) => ({ value: p, label: t(`add.platform.${p}`, { ns: 'portal' }) }))}
      />
      <dl className="space-y-3">
        {[[t('open.address'), addressFor(platform)], ...lines].map(([label, value]) => (
          <div key={label}>
            <dt className="text-caption text-muted">{label}</dt>
            <dd>
              <CodeText copyable>{value!}</CodeText>
            </dd>
          </div>
        ))}
      </dl>
      {children}
      <ol className="list-decimal space-y-2 ps-5 text-body text-content">
        {(['first', 'second', 'third'] as const).map((step) => (
          <li key={step}>{t(`steps.${platform}.${step}`)}</li>
        ))}
      </ol>
    </div>
  );
}
