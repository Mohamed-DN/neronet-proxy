import { useTranslation } from 'react-i18next';

import { FormField, Input, Select } from '../../../ui';
import { endsOffered, minutesTo, type EndChoice, type PassEnd } from './passModel';

/** Until when a visitor gets in, with a pass or with a link. */
export function EndFields({ value, onChange }: { value: EndChoice; onChange: (value: EndChoice) => void }) {
  const { t } = useTranslation('nodes');
  const late = value.own !== '' && !minutesTo(value);
  return (
    <>
      <FormField label={t('pass.length')} required>
        <Select
          value={value.end}
          onValueChange={(end) => end && onChange({ ...value, end: end as PassEnd })}
          options={endsOffered().map((end) => ({ value: end, label: t(`pass.end.${end}`) }))}
        />
      </FormField>
      {value.end === 'own' && (
        <FormField label={t('pass.date')} error={late ? t('pass.error.invalid_minutes') : null} required>
          <Input
            type="datetime-local"
            value={value.own}
            onChange={(event) => onChange({ ...value, own: event.target.value })}
          />
        </FormField>
      )}
    </>
  );
}
