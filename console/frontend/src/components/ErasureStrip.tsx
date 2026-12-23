import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Skull } from 'lucide-react';

function useCountdown(armed: boolean, scheduledAt: string | null): string {
  const { t } = useTranslation('chrome');
  const [remaining, setRemaining] = useState('');

  useEffect(() => {
    if (!armed && !scheduledAt) return;

    const update = () => {
      if (scheduledAt) {
        const diff = new Date(scheduledAt).getTime() - Date.now();
        if (diff <= 0) {
          setRemaining(t('status.triggered'));
        } else {
          const hours = Math.floor(diff / (1000 * 60 * 60));
          const mins = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
          const secs = Math.floor((diff % (1000 * 60)) / 1000);
          setRemaining(
            `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
          );
        }
      } else if (armed) {
        setRemaining(t('status.erasureArmedInstant'));
      }
    };

    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [armed, scheduledAt, t]);

  return remaining;
}

export interface ErasureStripProps {
  armed: boolean;
  scheduledAt: string | null;
  onExecuteWipe?: () => void;
}

/**
 * The reminder that an erasure is armed, with the time left. It belongs to the part of the top
 * that sticks, so it stays in sight on every page, at every size, however far the page is scrolled.
 */
export function ErasureStrip({ armed, scheduledAt, onExecuteWipe }: ErasureStripProps) {
  const { t } = useTranslation('chrome');
  const remaining = useCountdown(armed, scheduledAt);
  if (!armed && !scheduledAt) return null;

  return (
    <div role="group" aria-label={t('status.erasureArmed')} className="border-t border-danger text-danger">
      <div className="mx-auto flex w-full max-w-[1360px] flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1 text-caption md:px-5 lg:px-6">
        <Skull aria-hidden="true" className="h-4 w-4 shrink-0" />
        <span className="font-semibold">{t('status.erasureArmed')}</span>
        <span className="tabular-nums">{remaining}</span>
        <button
          type="button"
          onClick={onExecuteWipe}
          className="ml-auto min-h-8 rounded-control bg-danger px-3 font-semibold text-danger-contrast transition-colors hover:bg-danger-strong focus-visible:outline-focus max-xl:min-h-11"
        >
          {t('status.eraseNow')}
        </button>
      </div>
    </div>
  );
}
