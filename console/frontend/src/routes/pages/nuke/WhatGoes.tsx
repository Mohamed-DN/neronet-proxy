import { useTranslation } from 'react-i18next';

/** What an erasure deletes and what it leaves, in sight before anybody confirms: as services/Erasure.js does it. */
export function WhatGoes({ scope, done }: { scope: 'organization' | 'global'; done?: boolean }) {
  const { t } = useTranslation('nuke');
  return (
    <div className="grid gap-4 rounded-control bg-surface-sunken p-3.5 text-caption sm:grid-cols-2">
      {!done && <p className="font-bold text-ink sm:col-span-2">{t(`dualAuth.what.${scope}.now`)}</p>}
      {(['goes', 'stays'] as const).map((part) => (
        <section key={part}>
          <h3 className="font-bold text-ink">{t(`dualAuth.what.${done && part === 'goes' ? 'gone' : part}`)}</h3>
          <ul className="mt-1.5 list-disc space-y-1 pl-4 text-content">
            {(t(`dualAuth.what.${scope}.${part}`, { returnObjects: true }) as string[]).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
