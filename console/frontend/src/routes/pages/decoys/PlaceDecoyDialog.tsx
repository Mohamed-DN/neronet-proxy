import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { DECOY_KINDS, usePlaceDecoy, type DecoyKind, type DecoysData } from '../../../services/queries/decoys';
import { Button, Dialog, FormField, Input, Select } from '../../../ui';
import { DecoyRefusal } from './DecoyRefusal';

/** Places a decoy: on which device, and what it should look like. */
export function PlaceDecoyDialog({ devices, onClose }: { devices: DecoysData['devices']; onClose: () => void }) {
  const { t } = useTranslation(['decoys', 'ui']);
  const formId = useId();
  const place = usePlaceDecoy();
  const [device, setDevice] = useState('');
  const [kind, setKind] = useState<DecoyKind | ''>('');
  const [port, setPort] = useState('');
  const able = devices.filter((d) => d.can_hold);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (place.isPending || !device || !kind) return;
    place.mutate(
      { node_id: device, kind, ...(kind === 'other' ? { port: Number(port) } : {}) },
      { onSuccess: onClose }
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !place.isPending && onClose()}
      title={t('form.title')}
      description={t('form.body')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={place.isPending}>
            {t('form.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={place.isPending}
            loadingLabel={t('form.saving')}
            disabled={!device || !kind || (kind === 'other' && !port)}
          >
            {t('form.save')}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4">
        <FormField
          label={t('form.device')}
          hint={able.length < devices.length ? t('form.deviceHint') : undefined}
          required
        >
          <Select
            value={device || undefined}
            onValueChange={(next) => next && setDevice(next)}
            placeholder={t('form.choose')}
            options={able.map((d) => ({ value: d.id, label: d.name }))}
          />
        </FormField>
        <FormField label={t('form.kind')} hint={t('form.kindHint')} required>
          <Select
            value={kind || undefined}
            onValueChange={(next) => next && setKind(next as DecoyKind)}
            placeholder={t('form.choose')}
            options={DECOY_KINDS.map((k) => ({ value: k, label: t(`kind.${k}`) }))}
          />
        </FormField>
        {kind === 'other' && (
          <FormField label={t('form.port')} required>
            <Input type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
          </FormField>
        )}
        <DecoyRefusal error={place.error} />
      </form>
    </Dialog>
  );
}
