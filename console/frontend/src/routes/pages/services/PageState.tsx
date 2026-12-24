import { useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useAcceptPageKey, type NetworkService } from '../../../services/queries/services';
import { Button, CodeText, Dialog, OwnPasswordField } from '../../../ui';
import { Refusal, isAboutPassword } from './Refusal';

/** What keeps a page from opening over https, and the way to accept the key of its program (ADR 0064). */
export function PageState({ service, mayDecide }: { service: NetworkService; mayDecide: boolean }) {
  const { t } = useTranslation('services');
  const accept = useAcceptPageKey();
  const [looking, setLooking] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const page = service.page;
  // The card says by itself that the device no longer opens its home network.
  if (!page || service.lan_state === 'not_offered') return null;
  const trouble = page.open ? page.state : 'closed';
  if (!trouble || trouble === 'answers') return null;
  const key = page.open && trouble === 'other_key' ? page.seen_key : null;
  const before = page.keys[0];
  const text =
    trouble === 'other_key' && !before
      ? 'page.first_key'
      : `page.${trouble}${trouble === 'refused' && !service.lan_host ? '_own' : ''}`;
  // What is accepted is the key the person compared, also when the page learns of another one meanwhile.
  const moved = looking !== null && key !== null && key !== looking;
  const close = () => {
    setLooking(null);
    setPassword('');
    accept.reset();
  };

  return (
    <div className="mt-2 text-body text-warning">
      <p className="flex items-center gap-2">
        <TriangleAlert aria-hidden="true" className="h-4 w-4 shrink-0" />
        {t(text, { device: service.device_name, port: service.port })}
      </p>
      {mayDecide && key && (
        <Button className="mt-2" size="sm" onClick={() => setLooking(key)}>
          {t('page.look')}
          <span className="sr-only">: {service.name}</span>
        </Button>
      )}
      <Dialog
        open={looking !== null}
        onOpenChange={(open) => !open && !accept.isPending && close()}
        title={t('page.keyTitle', { name: service.name })}
        description={t(before ? 'page.keyChanged' : 'page.keyFirst')}
        footer={
          <Button
            type="submit"
            form={`key-${service.id}`}
            variant={before ? 'danger' : 'primary'}
            loading={accept.isPending}
            disabled={moved}
          >
            {t('page.accept')}
          </Button>
        }
      >
        <form
          id={`key-${service.id}`}
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (looking && !moved) {
              accept.mutate({ id: service.id, keys: [looking], current_password: password }, { onSuccess: close });
            }
          }}
        >
          <dl className="space-y-2 text-body text-content">
            {before && (
              <div>
                <dt>{t('page.keyBefore')}</dt>
                <dd className="break-all">
                  <CodeText>{before}</CodeText>
                </dd>
              </div>
            )}
            <div>
              <dt>{t('page.keyNow')}</dt>
              <dd className="break-all">
                <CodeText>{looking ?? ''}</CodeText>
              </dd>
            </div>
          </dl>
          {moved ? (
            <p role="alert" className="text-body text-warning">
              {t('page.keyMoved')}
            </p>
          ) : (
            <p className="text-body text-ink-muted">{t('page.keyHow')}</p>
          )}
          <OwnPasswordField optional value={password} onChange={setPassword} error={accept.error} />
          {!isAboutPassword(accept.error) && <Refusal error={accept.error} />}
        </form>
      </Dialog>
    </div>
  );
}
