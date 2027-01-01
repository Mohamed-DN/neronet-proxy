import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { canPasskeys, usePasskeyOffer, wasCancelled } from '../services/passkeys';
import { setArrival } from '../services/sharedSignIn';
import { Button } from '../ui/Button';

/** Only where the browser can and somebody has a passkey for this address. */
export function PasskeyButton({ onProblem }: { onProblem: (problem: unknown) => void }) {
  const { t } = useTranslation('signin');
  const { loading, loginWithPasskey } = useAuth();
  const offer = usePasskeyOffer(!loading && canPasskeys());
  const [busy, setBusy] = useState(false);
  if (!offer.data?.offered) return null;

  const start = async () => {
    setBusy(true);
    onProblem(undefined);
    setArrival();
    try {
      await loginWithPasskey();
    } catch (error) {
      setBusy(false);
      if (!wasCancelled(error)) onProblem(error);
    }
  };
  return (
    <Button size="lg" fullWidth loading={busy} onClick={() => void start()}>
      {t('passkey.signIn')}
    </Button>
  );
}
