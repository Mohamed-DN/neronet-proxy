import { useTranslation } from 'react-i18next';

import { ApiError } from '../../../services/apiClient';
import { because } from '../../../services/because';
import { useDecideAdmission } from '../../../services/queries/nodes';
import type { MeshNode } from '../../../services/types';
import { Button, CodeText } from '../../../ui';
import { holdOf } from '../../../services/admission';
import { Hint } from '../../../ui/Hint';

/** The key's fingerprint to compare, and the two answers. A refused device can still be let in. */
export function AdmissionActions({ device, mayDecide }: { device: MeshNode; mayDecide: boolean }) {
  const { t } = useTranslation('nodes');
  const decide = useDecideAdmission();
  const decided =
    decide.error instanceof ApiError &&
    (decide.error.code === 'not_awaiting_approval' || decide.error.code === 'already_rejected');

  return (
    <div className="space-y-3">
      {device.key_fingerprint && (
        <div>
          <p className="flex items-center gap-1 text-caption text-ink-muted">
            {t('admission.fingerprintTitle')}
            <Hint about={t('admission.fingerprintTitle')}>
              {t(device.device_kind === 'profile' ? 'admission.fingerprintApp' : 'admission.fingerprint')}
            </Hint>
          </p>
          <CodeText copyable>{device.key_fingerprint}</CodeText>
          {mayDecide && (
            <p className="mt-1 text-caption text-content">
              {t(device.device_kind === 'profile' ? 'admission.checkApp' : 'admission.check')}
            </p>
          )}
        </div>
      )}
      {mayDecide ? (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            size="sm"
            loading={decide.isPending && decide.variables.decision === 'approve'}
            onClick={() => decide.mutate({ id: device.id, decision: 'approve' })}
          >
            {t('admission.approve')}
          </Button>
          {holdOf(device) !== 'rejected' && (
            <Button
              size="sm"
              loading={decide.isPending && decide.variables.decision === 'reject'}
              onClick={() => decide.mutate({ id: device.id, decision: 'reject' })}
            >
              {t('admission.reject')}
            </Button>
          )}
        </div>
      ) : (
        <p className="text-caption text-ink-muted">{t('admission.askAdmin')}</p>
      )}
      {decide.isError && (
        <p role="alert" className="text-caption text-danger">
          {decided ? t('admission.alreadyDecided') : because(t('actionFailed'), decide.error)}
        </p>
      )}
    </div>
  );
}
