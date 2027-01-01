import { useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  SERVICE_KINDS,
  useCreateService,
  useDoor,
  useUpdateService,
  type NetworkService,
  type ServiceKind
} from '../../../services/queries/services';
import products from '../../../products.json';
import type { MeshNode } from '../../../services/types';
import type { Person } from '../../../services/queries/members';
import { Button, Checkbox, Dialog, FormField, Input, Select } from '../../../ui';
import { deviceName, pickableDevices } from '../acl/ruleModel';
import { AccessFields, NO_ACCESS, accessOf } from './AccessFields';
import { Section } from './Section';
import { Refusal } from './Refusal';
import { SCREEN_PORT } from '../../../portal/serviceAddress';
import { USUAL_PORT, labelOf } from './serviceModel';

export interface ServiceDialogProps {
  /** The service to change; without one the dialog adds a new one. */
  service?: NetworkService;
  people: readonly Person[];
  nodes: readonly MeshNode[];
  onClose: () => void;
  onSaved: (name: string) => void;
}

/** Adds a service or changes one. Mounted while it is open, so it always starts from what is stored. */
export function ServiceDialog({ service, people, nodes, onClose, onSaved }: ServiceDialogProps) {
  const { t } = useTranslation(['services', 'ui']);
  const formId = useId();
  const create = useCreateService();
  const update = useUpdateService();
  const saving = create.isPending || update.isPending;

  const [host, setHost] = useState(service?.node_id ?? '');
  const [kind, setKind] = useState<ServiceKind | ''>(service?.kind ?? '');
  const [name, setName] = useState(service?.name ?? '');
  // What somebody wrote; until then it follows the name of a new service, and stays what it is for one that exists.
  const [writtenLabel, setLabel] = useState<string | null>(null);
  const [folder, setFolder] = useState(service?.folder ?? '');
  const [description, setDescription] = useState(service?.description ?? '');
  // What somebody wrote; until then the usual port of the kind. For a thing of the home network it is the port of the
  // thing, and the server chooses the one of the device.
  const [written, setPort] = useState(service ? String(service.lan_port ?? service.port) : null);
  const [behind, setBehind] = useState(Boolean(service?.lan_host));
  const [address, setAddress] = useState(service?.lan_host ?? '');
  const [sameAddress, setSameAddress] = useState(service?.home_address ?? false);
  const [wake, setWake] = useState(service?.wake !== undefined && service.wake !== 'off');
  const [protocol, setProtocol] = useState<'TCP' | 'UDP'>(service?.protocol === 'UDP' ? 'UDP' : 'TCP');
  const [requestable, setRequestable] = useState(service?.requestable ?? false);
  const [access, setAccess] = useState(NO_ACCESS);
  const [asPage, setAsPage] = useState<boolean | null>(null);
  const { data: door } = useDoor();

  const networks = nodes.find((n) => n.id === host)?.lan_networks ?? [];
  const lan = service ? Boolean(service.lan_host) : behind && networks.length > 0;
  const mayWake = lan && (Boolean(nodes.find((n) => n.id === host)?.lan_wakes) || wake);
  const seldomOnDevice = kind === 'printer' || kind === 'camera';

  // neronet-desk runs on a device of the network; a computer beside it shows its screen the way Windows does.
  const usual = kind && (lan && kind === 'desktop' ? 3389 : USUAL_PORT[kind]);
  const port = written ?? String(usual || '');

  const label = writtenLabel ?? service?.dns_label ?? labelOf(name);
  const ending = (service?.host ?? nodes.find((n) => n.id === host)?.dns_name)?.replace(/^[^.]*/, '') ?? '';

  // Offered where it can work, and where it is on already, so that it can be turned off. On from the start only for a thing
  // of the home: a program on the device may take the door's visitors for somebody sitting there.
  const mayBePage = (kind === 'web' || kind === 'web_secure') && Boolean(door?.node_id);
  const offered = mayBePage && (Boolean(service?.page) || (door?.node_id === host && door?.ending_public === true));
  const page = offered && (asPage ?? (service ? Boolean(service.page) : lan));

  const chooseKind = (next: string) => {
    if (!next) return;
    if (next === 'printer' || next === 'camera') setBehind(true);
    setKind(next as ServiceKind);
    if (next !== 'other') setProtocol('TCP');
  };

  const chooseHost = (next: string) => {
    if (!next) return;
    setHost(next);
    setAccess((was) => ({ ...was, who: was.who.filter((one) => one !== `device:${next}`) }));
  };

  const incomplete = !host || !kind || !name.trim() || !port || (lan && !address.trim());

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || !kind || !host) return;
    const fields = {
      name: name.trim(),
      description: description.trim(),
      kind,
      protocol: lan ? ('TCP' as const) : protocol,
      requestable,
      ...(offered || service?.page ? { page } : {}),
      ...(kind === 'files_smb' && (folder.trim() || service?.folder) ? { folder: folder.trim() } : {}),
      ...(writtenLabel ? { dns_label: writtenLabel } : {}),
      ...(lan
        ? { lan_host: address.trim(), lan_port: Number(port), home_address: sameAddress, ...(mayWake ? { wake } : {}) }
        : { port: Number(port) })
    };
    try {
      if (service) await update.mutateAsync({ id: service.id, ...fields });
      else {
        await create.mutateAsync({ ...fields, node_id: host, access: accessOf(access) });
      }
    } catch {
      return; // The dialog stays open and says why.
    }
    onSaved(fields.name);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !saving && onClose()}
      title={service ? t('form.editTitle', { name: service.name }) : t('form.addTitle')}
      hint={service ? undefined : t('form.addBody')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {t('form.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={saving}
            loadingLabel={t('form.saving')}
            disabled={incomplete}
          >
            {service ? t('form.save') : t('form.add')}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} className="space-y-6">
        <Section title={t('section.what')}>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField label={t('form.kind')} required>
              <Select
                value={kind || undefined}
                onValueChange={chooseKind}
                placeholder={t('form.choose')}
                options={SERVICE_KINDS.map((k) => ({ value: k, label: t(`kind.${k}`) }))}
              />
            </FormField>
            <FormField label={t('form.host')} required>
              <Select
                value={host || undefined}
                onValueChange={chooseHost}
                placeholder={t('form.choose')}
                // A service keeps its device: moving it would hand the same people another machine.
                disabled={Boolean(service)}
                options={
                  service
                    ? [{ value: service.node_id, label: service.device_name }]
                    : pickableDevices(nodes).map((n) => ({ value: n.id, label: deviceName(n) }))
                }
              />
            </FormField>
          </div>
          {!service && networks.length > 0 && (
            <FormField label={t('form.where')} required>
              <Select
                value={behind ? 'behind' : 'device'}
                onValueChange={(next) => next && setBehind(next === 'behind')}
                options={[
                  { value: 'device', label: t('form.onDevice') },
                  { value: 'behind', label: t('form.behind') }
                ]}
              />
            </FormField>
          )}
          {!service && host && seldomOnDevice && networks.length === 0 && (
            <p className="text-body text-ink-muted">{t('form.noHomeNetwork')}</p>
          )}
          {lan && (
            <FormField label={t('form.address')} hint={t('form.addressHint')} required>
              <Input
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder={networks[0]?.replace(/\.\d+\/\d+$/, '.50')}
                maxLength={15}
                autoComplete="off"
              />
            </FormField>
          )}
          {kind && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <FormField label={t('form.portNumber')} hint={t(usual ? 'form.portHint' : 'form.portHintOther')} required>
                <Input type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
              </FormField>
              {kind === 'other' && !lan && (
                <FormField label={t('form.protocol')} hint={t('form.protocolHint')} required>
                  <Select
                    value={protocol}
                    onValueChange={(next) => next && setProtocol(next as 'TCP' | 'UDP')}
                    options={[
                      { value: 'TCP', label: 'TCP' },
                      { value: 'UDP', label: 'UDP' }
                    ]}
                  />
                </FormField>
              )}
            </div>
          )}
          <FormField label={t('form.name')} required>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('form.namePlaceholder')}
              maxLength={64}
            />
          </FormField>
          {kind === 'files_smb' && (
            <FormField label={t('form.folder')} hint={t('form.folderHint')}>
              <Input
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                placeholder={products.NeroFS}
                maxLength={200}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            </FormField>
          )}

          {kind === 'desktop' && (
            <p className="text-body text-ink-muted">
              {t(!lan && port === String(SCREEN_PORT) ? 'form.desktopHere' : 'form.desktopOther')}
            </p>
          )}
        </Section>
        <Section title={t('section.access')}>
          {/* In sight, not behind the small i: whoever uses the port now loses it. */}
          {!service && <p className="text-body text-content">{t(lan ? 'form.opens' : 'form.closes')}</p>}
          {!service && <AccessFields value={access} onChange={setAccess} people={people} nodes={nodes} host={host} />}
          <div>
            <Checkbox
              label={t('section.requestable')}
              checked={requestable}
              onChange={(e) => setRequestable(e.target.checked)}
            />
            <p className="text-body text-ink-muted">{t('section.requestableHint')}</p>
          </div>
        </Section>
        {kind && (
          <details className="group border-t border-border-subtle pt-2" open={Boolean(service)}>
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 text-body font-medium text-content focus-visible:outline-focus xl:min-h-8">
              <ChevronRight aria-hidden="true" className="h-4 w-4 transition-transform group-open:rotate-90" />
              {t('section.more')}
            </summary>
            <div className="space-y-4 pt-2">
              <FormField
                label={t('form.label')}
                hint={label ? t('form.labelHint', { host: `${labelOf(label)}${ending}` }) : undefined}
              >
                <Input
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  maxLength={63}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </FormField>
              {offered && (
                <div className="space-y-1">
                  <Checkbox label={t('form.page')} checked={page} onChange={(e) => setAsPage(e.target.checked)} />
                  {page && (
                    <p className="text-body text-ink-muted">
                      {t(lan ? (kind === 'web' ? 'form.pageHome' : 'form.pageKey') : 'form.pageHere')}
                    </p>
                  )}
                </div>
              )}
              {lan && (
                <Checkbox
                  label={t('form.sameAddress')}
                  hint={t('form.sameAddressHint', { address: address.trim() || '…' })}
                  checked={sameAddress}
                  onChange={(e) => setSameAddress(e.target.checked)}
                />
              )}
              {mayWake && (
                <div className="space-y-1">
                  <Checkbox
                    label={t('form.wake')}
                    hint={t('form.wakeHint')}
                    checked={wake}
                    onChange={(e) => setWake(e.target.checked)}
                  />
                  {wake && <p className="text-body text-ink-muted">{t(page ? 'form.wakePage' : 'form.wakeFirst')}</p>}
                </div>
              )}
              <FormField label={t('form.description')}>
                <Input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} />
              </FormField>
            </div>
          </details>
        )}
        {incomplete && <p className="text-caption text-ink-muted">{t('form.missing')}</p>}
        <Refusal error={create.error ?? update.error} />
      </form>
    </Dialog>
  );
}
