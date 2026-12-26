import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { because } from '../services/because';
import { useServiceCheck, useTellAboutService } from '../services/queries/serviceCheck';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Skeleton } from '../ui/States';
import { allWell, ServiceFindings } from './ServiceFindings';

/** Looks why a service does not open, says it, and sends it to an administrator (ADR 0079). */
export default function NotOpening({
  service,
  onClose
}: {
  service: { id: string; name: string };
  onClose: () => void;
}) {
  const { t } = useTranslation('services');
  const { begin, found, error } = useServiceCheck(service.id);
  const tell = useTellAboutService(service.id);
  const { mutate } = begin;
  useEffect(() => mutate(), [mutate]);
  const looking = !error && (!found || found.program === 'asked');

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('check.title', { name: service.name })}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('check.close')}
          </Button>
          <Button
            disabled={looking || begin.isPending}
            onClick={() => {
              tell.reset();
              mutate();
            }}
          >
            {t('check.again')}
          </Button>
          <Button
            variant="primary"
            disabled={!found || looking || tell.isSuccess}
            loading={tell.isPending}
            onClick={() => found && tell.mutate(found.id)}
          >
            {t('check.tell')}
          </Button>
        </>
      }
    >
      <div className="space-y-4" aria-live="polite">
        {found ? <ServiceFindings found={found} /> : !error && <Skeleton lines={4} />}
        {found && allWell(found) && <p className="text-body text-content">{t('check.well')}</p>}
        {tell.isSuccess && <p className="text-body font-medium text-success">{t('check.told')}</p>}
        {(error || tell.error) && (
          <p role="alert" className="text-body text-danger">
            {because(t('check.failed'), error ?? tell.error)}
          </p>
        )}
      </div>
    </Dialog>
  );
}
