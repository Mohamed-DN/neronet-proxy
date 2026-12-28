import { useContext, useState, type FormEvent } from 'react';
import { KeyRound, Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import AuthContext from '../context/AuthContext';
import { because, refusedSecret } from '../services/because';
import { useLockGhostVaults, useUnlockGhostVaults } from '../services/queries/compartments';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { FormField } from '../ui/FormField';
import { Hint } from '../ui/Hint';
import { Input } from '../ui/Input';

/** Whether this session has the hidden segments open. Never judged from what a list holds: a list may hold none. */
export const useHiddenOpen = (): boolean => useContext(AuthContext)?.user?.compartment_access === 'root';

/** Shows the hidden segments with the unlock password, or hides them again. Always on the page. */
export default function HiddenSegmentsToggle() {
  const { t } = useTranslation('topology');
  const auth = useContext(AuthContext);
  const open = useHiddenOpen();
  const unlock = useUnlockGhostVaults();
  const lock = useLockGhostVaults();
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState('');
  const [failed, setFailed] = useState<string | null>(null);
  const label = t(open ? 'vault.lockAction' : 'vault.unlockAction');

  const show = async (event?: FormEvent) => {
    event?.preventDefault();
    setFailed(null);
    try {
      const { compartment_access } = await unlock.mutateAsync(password);
      setAsking(false);
      setPassword('');
      auth?.noteAccess?.(compartment_access);
    } catch (err) {
      setFailed(refusedSecret(err) ? t('vault.unlockFailed') : because('', err));
    }
  };

  return (
    <span className="inline-flex items-center gap-1">
      <Button
        variant={open ? 'danger' : 'secondary'}
        size="sm"
        icon={open ? Lock : KeyRound}
        loading={lock.isPending}
        onClick={() => {
          if (open) {
            lock.mutate(undefined, { onSuccess: (res) => auth?.noteAccess?.(res.compartment_access) });
            return;
          }
          setFailed(null);
          setPassword('');
          setAsking(true);
        }}
      >
        {label}
      </Button>
      <Hint about={label}>{t('vault.where')}</Hint>
      <Dialog
        open={asking}
        onOpenChange={setAsking}
        title={t('vault.dialogTitle')}
        hint={t('vault.dialogDesc')}
        footer={
          <>
            <Button onClick={() => setAsking(false)}>{t('vault.cancel')}</Button>
            <Button variant="primary" onClick={() => void show()} loading={unlock.isPending}>
              {t('vault.confirmUnlock')}
            </Button>
          </>
        }
      >
        <form onSubmit={(event) => void show(event)}>
          <FormField label={t('vault.passwordLabel')} error={failed}>
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t('vault.passwordPlaceholder')}
            />
          </FormField>
        </form>
      </Dialog>
    </span>
  );
}
