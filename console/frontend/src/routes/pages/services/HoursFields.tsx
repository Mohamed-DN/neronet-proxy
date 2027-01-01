import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import { clock, dayName, overNight, type Hours } from '../../../i18n/hours';
import { FormField, Input, Select, cn } from '../../../ui';

const WORK: Hours = { days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00' };

export interface HoursFieldsProps {
  /** Null for always. */
  value: Hours | null;
  onChange: (value: Hours | null) => void;
}

/** Always, or at chosen hours. `beside` has the label in the same line, for a row. */
export function HoursChoice({ value, onChange, beside = false }: HoursFieldsProps & { beside?: boolean }) {
  const { t } = useTranslation('services');
  return (
    <FormField
      label={t('hours.when')}
      hint={beside ? undefined : t('hours.hint')}
      required={!beside}
      className={beside ? 'flex-row items-center gap-2 max-sm:w-full' : undefined}
    >
      <Select
        className={beside ? 'h-8 w-36 text-caption' : undefined}
        value={value ? 'chosen' : 'always'}
        onValueChange={(next) => next && onChange(next === 'chosen' ? WORK : null)}
        options={[
          { value: 'always', label: t('hours.always') },
          { value: 'chosen', label: t('hours.chosen') }
        ]}
      />
    </FormField>
  );
}

/** The days and the hours, once somebody chose to set them. */
export function HoursDetail({ value, onChange }: { value: Hours; onChange: (value: Hours) => void }) {
  const { t, i18n } = useTranslation('services');
  const daysId = useId();
  return (
    <div className="grid grid-cols-2 gap-4 sm:col-span-2">
      <div className="col-span-2 flex flex-col gap-1.5">
        <span id={daysId} className="text-label font-semibold text-content">
          {t('hours.days')}
        </span>
        <div role="group" aria-labelledby={daysId} className="flex max-w-sm gap-1">
          {[1, 2, 3, 4, 5, 6, 7].map((day) => {
            const on = value.days.includes(day);
            return (
              <button
                key={day}
                type="button"
                aria-pressed={on}
                aria-label={dayName(i18n.language, day, 'long')}
                // Without a day the access would never hold: the last one stays.
                aria-disabled={on && value.days.length === 1}
                onClick={() => {
                  const days = on ? value.days.filter((one) => one !== day) : [...value.days, day].sort();
                  if (days.length) onChange({ ...value, days });
                }}
                className={cn(
                  'h-11 flex-1 rounded-control border text-body focus-visible:outline-focus xl:h-10',
                  on
                    ? 'border-ink bg-ink font-bold text-sheet'
                    : 'border-border-strong text-ink-muted hover:bg-surface-hover hover:text-ink'
                )}
              >
                {dayName(i18n.language, day, 'narrow')}
              </button>
            );
          })}
        </div>
      </div>
      {(['from', 'to'] as const).map((end) => (
        <FormField key={end} label={t(`hours.${end}`)} required>
          <Input
            type="time"
            value={value[end]}
            onChange={(event) => onChange({ ...value, [end]: event.target.value })}
          />
        </FormField>
      ))}
      {overNight(value) && (
        <p role="status" className="col-span-2 -mt-2 text-caption text-ink-muted">
          {t('hours.nextDay', { time: clock(value.to) })}
        </p>
      )}
    </div>
  );
}

/** On which days and at what hours an access holds. */
export function HoursFields({ value, onChange }: HoursFieldsProps) {
  return (
    <>
      <HoursChoice value={value} onChange={onChange} />
      {value && <HoursDetail value={value} onChange={onChange} />}
    </>
  );
}
