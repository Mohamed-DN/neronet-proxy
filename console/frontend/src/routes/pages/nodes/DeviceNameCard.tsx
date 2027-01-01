import { useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { ApiError } from '../../../services/apiClient';
import { because } from '../../../services/because';
import { useRenameNode } from '../../../services/queries/nodes';
import type { MeshNode } from '../../../services/types';
import { Button, Card, CardHeader, CodeText, FormField, Input, Unsaved } from '../../../ui';

const MAX = 64;

/** The server's answer in words, by its code: a name in use is the one a person can fix. */
export function failure(t: TFunction<'nodes'>, error: unknown): string {
  const code = error instanceof ApiError ? error.code : null;
  if (code === 'name_in_use') return t('name.inUse');
  if (code === 'invalid_name') return t('name.invalid');
  return because(t('name.failed'), error);
}

export function DeviceNameCard({ device, mayRename }: { device: MeshNode; mayRename: boolean }) {
  const { t } = useTranslation('nodes');
  const rename = useRenameNode();
  const [name, setName] = useState(device.name ?? '');
  const changed = name.trim() !== '' && name.trim() !== device.name;

  if (!mayRename && !device.dns_name) return null;
  return (
    <Card>
      <CardHeader as="h2" title={t('name.title')} />
      <div className="mt-3 space-y-3">
        {mayRename && (
          <form
            className="flex flex-col gap-3 sm:flex-row sm:items-end"
            onSubmit={(event) => {
              event.preventDefault();
              if (changed) rename.mutate({ id: device.id, name: name.trim() });
            }}
          >
            <FormField
              className="flex-1"
              label={t('name.label')}
              hideLabel
              error={rename.isError ? failure(t, rename.error) : null}
            >
              <Input
                value={name}
                maxLength={MAX}
                autoComplete="off"
                onChange={(event) => {
                  setName(event.target.value);
                  rename.reset();
                }}
              />
            </FormField>
            <Button
              type="submit"
              aria-label={`${t('name.save')}: ${t('name.title')}`}
              disabled={!changed}
              loading={rename.isPending}
            >
              {t('name.save')}
            </Button>
          </form>
        )}
        <Unsaved when={mayRename && changed} what={t('name.title')} />
        {rename.isSuccess && (
          <p role="status" className="text-body font-medium text-success">
            {t('name.saved')}
          </p>
        )}
        {device.dns_name && (
          <div className="text-body">
            <span className="block text-caption text-ink-muted">{t('name.dns')}</span>
            <CodeText copyable>{device.dns_name}</CodeText>
          </div>
        )}
      </div>
    </Card>
  );
}
