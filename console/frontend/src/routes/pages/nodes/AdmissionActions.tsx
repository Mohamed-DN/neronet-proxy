import { useTranslation } from 'react-i18next';

import { ApiError } from '../../../services/apiClient';
import { useDecideAdmission } from '../../../services/queries/nodes';
import type { MeshNode } from '../../../services/types';
import { Button, CodeText } from '../../../ui';
import { holdOf } from '../../../services/admission';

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
          <p className="text-caption text-ink-muted">{t('admission.fingerprint')}</p>
          <CodeText copyable className="flex-wrap">
            {device.key_fingerprint}
          </CodeText>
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
          {t(decided ? 'admission.alreadyDecided' : 'actionFailed')}
        </p>
      )}
    </div>
  );
}
