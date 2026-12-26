import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { askAgainNextTime } from '../services/sharedSignIn';
import { Button } from '../ui/Button';

/** Whose the device becomes, before it does: on a borrowed computer somebody else may still be signed in. */
export function WhoseDevice() {
  const { t } = useTranslation('portal');
  const { user, logout } = useAuth();
  if (!user) return null;
  return (
    <p className="mb-6 flex flex-wrap items-center gap-x-1 text-body text-content">
      {t('whose.is', { name: user.username })}
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          // NeroID still knows whoever this is, and would let them straight in again.
          askAgainNextTime();
          void logout();
        }}
      >
        {t('whose.notYou')}
      </Button>
    </p>
  );
}
