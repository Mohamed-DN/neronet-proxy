import { KeyRound } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { startSharedSignIn, useSharedOffer } from '../services/queries/sharedSignIn';
import { sharedCode } from '../services/sharedProblem';
import { leaveFor, mustAskAgain, setArrival } from '../services/sharedSignIn';
import { Button } from '../ui/Button';
import { PasskeyButton } from './PasskeyButton';

/** With these, going on as the same person would end the same way: NeroID asks who it is. */
const ANOTHER_PERSON = ['no_access', 'address_taken', 'deleted', 'suspended', 'removed'];

interface Props {
  next: string;
  problem: unknown;
  onProblem: (problem: unknown) => void;
}

/** The other ways in, under the form: they come with the server's answer, and must not push the fields away. */
export default function OtherWaysIn(props: Props) {
  return (
    <>
      <PasskeyButton onProblem={props.onProblem} />
      <SharedSignInButton {...props} />
    </>
  );
}

function SharedSignInButton({ next, problem, onProblem }: Props) {
  const { t } = useTranslation('signin');
  const { loading } = useAuth();
  // The page is drawn anew when the attempt to resume a session ends, so an earlier question is lost.
  const offer = useSharedOffer(!loading);
  const [leaving, setLeaving] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const enabled = offer.data?.enabled === true;
  const code = sharedCode(problem);
  // They came from NeroID and nobody here is connected to them. The other answer is the form above.
  const isNew = code === 'first_time';

  // The password was right, and this is the way in for that account.
  useEffect(() => {
    if (enabled && code === 'use_shared_sign_in') button.current?.focus();
  }, [enabled, code]);

  // A browser that kept the page shows it as it was left when the person goes back.
  useEffect(() => {
    const back = () => setLeaving(false);
    window.addEventListener('pageshow', back);
    return () => window.removeEventListener('pageshow', back);
  }, []);

  if (!enabled) return null;

  const start = async () => {
    setLeaving(true);
    onProblem(undefined);
    setArrival();
    const askAgain = mustAskAgain();
    try {
      const again = askAgain || (code !== null && ANOTHER_PERSON.includes(code));
      const { authUrl } = await startSharedSignIn(again, isNew);
      leaveFor(authUrl, { purpose: 'sign_in', next });
    } catch (error) {
      setLeaving(false);
      onProblem(error);
    }
  };

  return (
    <div className="space-y-5">
      <p className="flex items-center gap-3 text-body text-muted">
        <span aria-hidden="true" className="h-px flex-1 bg-border" />
        {t('or')}
        <span aria-hidden="true" className="h-px flex-1 bg-border" />
      </p>
      <Button
        ref={button}
        size="lg"
        fullWidth
        icon={KeyRound}
        loading={leaving}
        loadingLabel={t('leaving')}
        onClick={() => void start()}
      >
        {t(isNew ? 'buttonNew' : 'button')}
      </Button>
    </div>
  );
}
