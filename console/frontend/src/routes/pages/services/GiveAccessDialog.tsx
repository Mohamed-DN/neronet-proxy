import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useGiveAccess, type NetworkService } from '../../../services/queries/services';
import type { MeshNode } from '../../../services/types';
import type { Person } from '../../../services/queries/members';
import { Button, Dialog } from '../../../ui';
import { AccessFields, accessOf, type AccessChoice } from './AccessFields';
import { Refusal } from './Refusal';

export interface GiveAccessDialogProps {
  service: NetworkService;
  people: readonly Person[];
  nodes: readonly MeshNode[];
  onClose: () => void;
}

export function GiveAccessDialog({ service, people, nodes, onClose }: GiveAccessDialogProps) {
  const { t } = useTranslation('services');
  const formId = useId();
  const give = useGiveAccess();
  const [choice, setChoice] = useState<AccessChoice>({ who: [], length: 'week' });
  const access = accessOf(choice);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !give.isPending && onClose()}
      title={t('access.giveTitle', { name: service.name })}
      hint={t('access.giveBody')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={give.isPending}>
            {t('form.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={give.isPending}
            loadingLabel={t('form.saving')}
            disabled={access.length === 0}
          >
            {t('access.give')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (access.length > 0 && !give.isPending)
            give.mutate({ service: service.id, access }, { onSuccess: onClose });
        }}
      >
        <AccessFields value={choice} onChange={setChoice} people={people} nodes={nodes} host={service.node_id} />
        <Refusal error={give.error} />
      </form>
    </Dialog>
  );
}
