import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import { useUpdateOrganizationSettings } from '../../services/queries/users';
import type { Organization } from '../../services/types';
import { Button, Card, CardHeader, FormField, Input, Unsaved } from '../../ui';

const REFUSALS = ['invalid_ending', 'whole_domain', 'public_ending', 'ending_covers_server'] as const;

/** How the names of devices and services end: a private ending, or a part of a domain of one's own (ADR 0062). */
export function EndingCard({ organization }: { organization: Organization }) {
  const { t } = useTranslation('settings');
  const update = useUpdateOrganizationSettings(organization.id);
  const usual = `${organization.slug}.neronet`;
  const stored = organization.search_domain ?? '';
  const [ending, setEnding] = useState(stored);

  // An older control plane does not say.
  if (organization.search_domain === undefined) return null;
  const written = ending
    .trim()
    .toLowerCase()
    .replace(/^\.|\.$/g, '');
  const refused = REFUSALS.find((one) => update.error instanceof ApiError && update.error.code === one);

  return (
    <Card>
      <CardHeader as="h2" title={t('ending.title')} hint={t('ending.body')} />
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          update.mutate({ search_domain: written || null });
        }}
      >
        <FormField
          label={t('ending.field')}
          hint={t('ending.hint', { example: `nerofs.${written || usual}`, usual })}
          error={refused ? t(`ending.${refused}`, { ending: written }) : null}
        >
          <Input
            value={ending}
            placeholder={usual}
            onChange={(e) => {
              setEnding(e.target.value);
              update.reset();
            }}
            maxLength={180}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </FormField>
        <Unsaved when={written !== stored} what={t('ending.title')} />
        {written !== stored && <p className="text-body text-warning">{t('ending.change')}</p>}
        <Button
          type="submit"
          aria-label={`${t('btnSave')}: ${t('ending.title')}`}
          loading={update.isPending}
          disabled={written === stored}
        >
          {t('btnSave')}
        </Button>
        {update.isSuccess && (
          <p role="status" className="text-body font-medium text-success">
            {t('saved')}
          </p>
        )}
        {update.isError && !refused && (
          <p role="alert" className="text-body text-danger">
            {because(t('failed'), update.error)}
          </p>
        )}
      </form>
    </Card>
  );
}
