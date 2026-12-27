import { useState } from 'react';
import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { buildAppleProfile, wifiNames } from '../devices/appleProfile';
import { configFileName } from '../devices/wgConfig';
import products from '../products.json';
import { Button } from '../ui/Button';
import { FormField, useField } from '../ui/FormField';
import type { AddResultData } from './AddResult';
import { saveTextFile } from './platform';

function WifiNames({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const field = useField();
  return (
    <textarea
      id={field?.controlId}
      aria-describedby={field?.describedBy}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      rows={2}
      autoCapitalize="none"
      autoComplete="off"
      autoCorrect="off"
      spellCheck={false}
      className="w-full rounded-control border border-border-strong bg-surface-raised px-3 py-2 text-body text-content focus-visible:outline-focus"
    />
  );
}

/**
 * iPhone, iPad and Mac: one profile that Settings installs, with the tunnel and when it is on (ADR 0068). The names of the
 * Wi-Fi go into the file and nowhere else.
 */
export function AppleSteps({ result, platform }: { result: AddResultData; platform: 'ios' | 'macos' }) {
  const { t } = useTranslation('portal');
  const [wifi, setWifi] = useState('');
  const fileName = configFileName(result.name);

  const download = () =>
    saveTextFile(
      buildAppleProfile({
        platform,
        deviceId: result.deviceId,
        title: `${products.NeroNet}: ${result.name}`,
        tunnel: fileName.replace(/\.conf$/, ''),
        endpoint: result.endpoint,
        config: result.config,
        homeWifi: wifiNames(wifi)
      }),
      fileName.replace(/conf$/, 'mobileconfig'),
      'application/x-apple-aspen-config'
    );

  return (
    <>
      <li>
        <FormField label={t('add.apple.wifi')} hint={t('add.apple.wifiHint')}>
          <WifiNames value={wifi} onChange={setWifi} />
        </FormField>
      </li>
      <li>
        <p>{t(result.sameDevice ? 'add.result.getFileHere' : 'add.result.getFileApple')}</p>
        <div className="mt-3">
          <Button variant="primary" size="lg" icon={Download} onClick={download} className="w-full sm:w-auto">
            {t('add.result.download')}
          </Button>
        </div>
      </li>
      <li>
        <p>{t(`add.apple.install.${platform}`)}</p>
        <p className="mt-1 text-muted">{t('add.apple.unsigned')}</p>
      </li>
      <li>{t('add.apple.finish')}</li>
    </>
  );
}
