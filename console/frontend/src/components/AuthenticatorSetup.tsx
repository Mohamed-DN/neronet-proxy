import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { MfaEnrolment } from '../services/session';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';

/** What an authenticator is set up with: the QR code, and the recovery codes, which are shown this once. */
export function AuthenticatorSetup({
  enrolment,
  saved,
  onSaved,
  intro
}: {
  enrolment: MfaEnrolment;
  saved: boolean;
  onSaved: (saved: boolean) => void;
  intro?: string;
}) {
  const { t } = useTranslation('chrome');
  const [copied, setCopied] = useState<'copied' | 'copyFailed' | null>(null);

  const copyCodes = async () => {
    try {
      await navigator.clipboard.writeText(enrolment.recoveryCodes.join('\n'));
      setCopied('copied');
    } catch {
      setCopied('copyFailed');
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-body text-content">{intro ?? t('login.mfa.enrolIntro')}</p>
      <img src={enrolment.qrDataUrl} alt={t('login.mfa.qrAlt')} className="h-44 w-44 rounded-control bg-paper p-2" />
      <p className="text-micro text-muted">
        {t('login.mfa.secretLabel')} <code className="break-all text-content">{enrolment.secret}</code>
      </p>
      <div className="rounded-control border border-border p-3">
        <p className="text-micro text-muted">{t('login.mfa.recoveryIntro')}</p>
        <ul className="mt-2 grid grid-cols-2 gap-1 text-body text-content">
          {enrolment.recoveryCodes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button variant="secondary" onClick={() => void copyCodes()}>
            {t('login.mfa.copyCodes')}
          </Button>
          {copied && (
            <span role="status" className="text-micro text-muted">
              {t(`login.mfa.${copied}`)}
            </span>
          )}
        </div>
        <div className="mt-3">
          <Checkbox label={t('login.mfa.savedCodes')} checked={saved} onChange={(e) => onSaved(e.target.checked)} />
        </div>
      </div>
    </div>
  );
}
