import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { detectPlatform } from './platform';

const HIDDEN_KEY = 'neronet.homeScreen.hidden';

/** Chrome's offer to install the page, kept so that a button can make it. */
interface InstallPrompt extends Event {
  prompt: () => void;
}

function isInstalled(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function readHidden(): boolean {
  try {
    return localStorage.getItem(HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * How to put NeroNet on the home screen, for a phone that has not done it. Android's browser can do
 * it from a button when it offers to; an iPhone only from Safari's own menu, so there it is words.
 */
export function HomeScreenHint() {
  const { t } = useTranslation('portal');
  const [hidden, setHidden] = useState(() => readHidden() || isInstalled());
  const [offer, setOffer] = useState<InstallPrompt | null>(null);
  const platform = detectPlatform();

  useEffect(() => {
    const keep = (event: Event) => {
      event.preventDefault();
      setOffer(event as InstallPrompt);
    };
    const done = () => setHidden(true);
    window.addEventListener('beforeinstallprompt', keep);
    window.addEventListener('appinstalled', done);
    return () => {
      window.removeEventListener('beforeinstallprompt', keep);
      window.removeEventListener('appinstalled', done);
    };
  }, []);

  if (hidden || (platform !== 'ios' && platform !== 'android')) return null;

  const dismiss = () => {
    setHidden(true);
    try {
      localStorage.setItem(HIDDEN_KEY, '1');
    } catch {
      // Private browsing can refuse storage: the hint is back at the next visit.
    }
  };

  return (
    <Card className="mt-8" data-testid="home-screen-hint">
      <CardHeader as="h2" title={t('homeScreen.title')} description={t('homeScreen.body')} />
      {!offer && <p className="text-body font-semibold text-ink">{t(`homeScreen.${platform}`)}</p>}
      <div className="mt-4 flex flex-wrap gap-3">
        {offer && (
          <Button variant="primary" onClick={() => void offer.prompt()}>
            {t('homeScreen.install')}
          </Button>
        )}
        <Button variant="ghost" className={offer ? undefined : '-ml-4'} onClick={dismiss}>
          {t('homeScreen.dismiss')}
        </Button>
      </div>
    </Card>
  );
}
