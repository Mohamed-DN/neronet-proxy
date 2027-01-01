import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { askWith, type AccessChange } from '../services/accessChange';
import { ConfirmDialog } from '../ui';

interface Asked {
  change: AccessChange;
  answer: (yes: boolean) => void;
}

function Part({ title, uses }: { title: string; uses: AccessChange['opens'] }) {
  const { t } = useTranslation('groups');
  const names = [
    ...uses.services.map((s) => ({ id: s.id, name: s.name })),
    ...uses.rules.map((r) => ({ id: r.id, name: t('change.rule', { name: r.description || r.id }) }))
  ];
  if (names.length === 0 && !uses.unseen) return null;
  return (
    <section>
      <h3 className="text-label font-medium text-content">{title}</h3>
      <ul className="max-h-48 list-disc overflow-y-auto pl-5 text-body text-content">
        {names.map((one) => (
          <li key={one.id} className="break-words">
            {one.name}
          </li>
        ))}
        {uses.unseen && <li>{t('change.unseen')}</li>}
      </ul>
    </section>
  );
}

/** One for the whole console: shows what a change of a role opens and closes, and waits for the answer. */
export function AccessChangeDialog() {
  const { t } = useTranslation('groups');
  const [asked, setAsked] = useState<Asked | null>(null);
  useEffect(() => {
    askWith((change) => new Promise((answer) => setAsked({ change, answer })));
    return () => askWith(null);
  }, []);

  const answer = (yes: boolean) => {
    asked?.answer(yes);
    setAsked(null);
  };
  return (
    <ConfirmDialog
      open={asked !== null}
      onOpenChange={(open) => !open && answer(false)}
      title={t('change.title')}
      description={t('change.body')}
      confirmLabel={t('change.confirm')}
      tone="primary"
      onConfirm={() => answer(true)}
    >
      {asked && (
        <div className="space-y-4">
          <Part title={t('change.opens')} uses={asked.change.opens} />
          <Part title={t('change.closes')} uses={asked.change.closes} />
        </div>
      )}
    </ConfirmDialog>
  );
}
