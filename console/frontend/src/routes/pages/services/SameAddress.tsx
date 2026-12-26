import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { shareAddress } from '../../../portal/serviceAddress';
import type { NetworkService } from '../../../services/queries/services';
import { CodeText } from '../../../ui';

/** How a service that has one name at home and away is opened from the devices with a store app (ADR 0067). */
export function SameAddress({ service }: { service: NetworkService }) {
  const { t } = useTranslation('services');
  const address = service.lan_host as string;
  const files = service.kind === 'files_smb' && service.lan_port === 445;
  const name = t('same.example');
  return (
    <div className="mt-2 text-body text-ink-muted">
      <details className="group">
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 hover:text-ink xl:min-h-8">
          <ChevronRight aria-hidden="true" className="h-4 w-4 transition-transform group-open:rotate-90" />
          {t('same.how')}
        </summary>
        <p>{t('same.lead', { address })}</p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>{t('same.away')}</li>
          <li>
            {files
              ? t('same.files', {
                  apple: shareAddress(name, service.folder ?? '', 'ios'),
                  windows: shareAddress(name, service.folder ?? '', 'windows')
                })
              : t('same.open', { port: service.lan_port })}
          </li>
          <li>
            {t('same.numbers')} <CodeText copyable>{`${address}/32`}</CodeText>
          </li>
          <li>{t('same.node')}</li>
        </ul>
      </details>
    </div>
  );
}
