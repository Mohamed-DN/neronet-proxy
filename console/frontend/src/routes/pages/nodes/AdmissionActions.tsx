import { useTranslation } from 'react-i18next';

import { ApiError } from '../../../services/apiClient';
import { because } from '../../../services/because';
import { useDecideAdmission } from '../../../services/queries/nodes';
import type { MeshNode } from '../../../services/types';
import { Button, CodeText } from '../../../ui';
import { holdOf } from '../../../services/admission';
import { Hint } from '../../../ui/Hint';

/** The two answers to a device, and what came of them. A refused device can still be let in. */
export function useAnswers(device: MeshNode, named = false) {
  const { t } = useTranslation('nodes');
  const decide = useDecideAdmission();
  const label = (word: string) => (named ? `${word}: ${device.name || device.id}` : undefined);
  const code = decide.error instanceof ApiError ? decide.error.code : undefined;
  const known =
    code === 'person_blocked'
      ? 'admission.personBlocked'
      : code === 'not_awaiting_approval' || code === 'already_rejected'
        ? 'admission.alreadyDecided'
        : null;

  return {
    approve: (
      <Button
        variant="primary"
        size="sm"
        aria-label={label(t('admission.approve'))}
        loading={decide.isPending && decide.variables.decision === 'approve'}
        onClick={() => decide.mutate({ id: device.id, decision: 'approve' })}
      >
        {t('admission.approve')}
      </Button>
    ),
    reject: holdOf(device) !== 'rejected' && (
      <Button
        size="sm"
        aria-label={label(t('admission.reject'))}
        loading={decide.isPending && decide.variables.decision === 'reject'}
        onClick={() => decide.mutate({ id: device.id, decision: 'reject' })}
      >
        {t('admission.reject')}
      </Button>
    ),
    refusal: decide.isError && (
      <p role="alert" className="text-caption text-danger">
        {known ? t(known) : because(t('actionFailed'), decide.error)}
      </p>
    )
  };
}

/** The key's fingerprint to compare, and the two answers. */
export function AdmissionActions({ device, mayDecide }: { device: MeshNode; mayDecide: boolean }) {
  const { t } = useTranslation('nodes');
  const { approve, reject, refusal } = useAnswers(device);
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
          {approve}
          {reject}
        </div>
      ) : (
        <p className="text-caption text-ink-muted">{t('admission.askAdmin')}</p>
      )}
      {refusal}
    </div>
  );
}
