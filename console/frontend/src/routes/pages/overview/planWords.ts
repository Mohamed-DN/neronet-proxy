import type { TFunction } from 'i18next';

import { formatDateTime, formatDuration } from '../../../i18n/format';
import { hoursWords } from '../../../i18n/hours';
import { groupName } from '../../../services/groupName';
import type {
  PlanStep,
  ShownAccess,
  ShownDevice,
  ShownGroup,
  ShownMember,
  ShownRule,
  ShownService
} from '../../../services/queries/manageKeys';
import { lengthOf } from '../services/serviceModel';

/** Told in the sentence of the address, by the device beside it, or the same in another form. */
const ELSEWHERE = new Set(['id', 'name', 'was', 'device', 'lan_host', 'lan_port', 'port', 'lan_network']);
const SEPARATOR = ', ';

/**
 * One prepared change in words. All that the server put into it is told, also a field this page does not know yet: what
 * is approved is what is read here, and nothing may stand in it that was left out.
 */
export function planWords(t: TFunction, locale: string) {
  const say = (key: string, values?: Record<string, unknown>) => String(t(`manage:plans.${key}`, values ?? {}));
  const join = (words: string[]) => words.join(SEPARATOR);

  const called = ({ name, was }: { name: string; was?: string }) => (was ? say('was', { name, was }) : name);
  /** The name of what a change is about stands in its title: what it was called before is a line of its own. */
  const former = ({ was }: { was?: string }) => (was ? [say('former', { was })] : []);
  const device = (one: ShownDevice) => {
    const at = one.address ? say('deviceAt', { name: called(one), address: one.address }) : called(one);
    return one.owner ? say('of', { device: at, owner: one.owner }) : at;
  };
  const where = (service: ShownService) => {
    const through = device(service.device);
    if (service.lan_network) return say('at', { address: service.lan_network, device: through });
    if (!service.lan_host) return say('on', { device: through, port: service.port });
    // The port of the gateway is where the address leads to inside the network: told when it is another one.
    return say('at', {
      address: `${String(service.lan_host)}:${String(service.lan_port)}`,
      device: service.port === service.lan_port ? through : say('on', { device: through, port: service.port })
    });
  };
  const value = (field: string, one: unknown): string => {
    if (one === null || one === undefined || one === '' || (Array.isArray(one) && one.length === 0))
      return say('empty');
    if (typeof one === 'boolean') return say(one ? 'yes' : 'no');
    if (field === 'kind') return String(t(`services:kind.${String(one)}`, { defaultValue: String(one) }));
    if (field === 'lan_names' && Array.isArray(one))
      return join(
        (one as { name: string; host: string }[]).map((n) => say('deviceAt', { name: n.name, address: n.host }))
      );
    return typeof one === 'object' ? JSON.stringify(one) : String(one as string | number);
  };
  const label = (field: string) => String(t(`manage:plans.label.${field}`, { defaultValue: field }));
  const facts = (service: ShownService) =>
    Object.entries(service)
      .filter(([field, one]) => !ELSEWHERE.has(field) && one !== null && one !== '' && one !== false)
      // Said only when it is not what everybody takes for granted.
      .filter(([field, one]) => field !== 'protocol' || one !== 'TCP')
      .map(([field, one]) => say('fact', { label: label(field), value: value(field, one) }));
  const changes = (before: ShownService, after: ShownService) => {
    const change = (field: string, from: string, to: string) =>
      from === to ? [] : [say('change', { label: label(field), from, to })];
    const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => !ELSEWHERE.has(f));
    return [
      ...change('name', before.name, after.name),
      ...change('where', where(before), where(after)),
      ...fields.flatMap((field) => change(field, value(field, before[field]), value(field, after[field])))
    ];
  };

  /** A device says that it is one: it may have the name of a person. */
  const asDevice = (one: ShownDevice) => say('memberDevice', { device: device(one) });
  const member = (one: ShownMember) => (one.node_id ? asDevice(one) : one.name);
  const group = (one: ShownGroup) =>
    one.members.length > 0
      ? say('group', { name: groupName(one), members: join(one.members.map(member)) })
      : say('groupEmpty', { name: groupName(one) });
  const who = (one: ShownAccess): string => {
    if (one.user)
      return one.user.role
        ? say('deviceAt', {
            name: one.user.name,
            address: t(`glossary:roles.${one.user.role}.term`, { defaultValue: one.user.role })
          })
        : one.user.name;
    if (one.device) return asDevice(one.device);
    if (one.group) return group(one.group);
    return one.subject === 'everyone' ? say('everyone') : one.subject;
  };
  const end = ({ minutes, expires_at: until }: ShownAccess): string => {
    if (minutes) {
      const length = lengthOf(minutes);
      return length ? String(t(`services:length.${length}`)) : (formatDuration(locale, minutes * 60, 'long') ?? '');
    }
    return until
      ? String(t('services:card.until', { when: formatDateTime(locale, until) }))
      : String(t('services:card.noEnd'));
  };
  const access = (one: ShownAccess) =>
    join([who(one), end(one), ...(one.hours ? [hoursWords(locale, one.hours)] : [])]);
  const accesses = (key: string, list: ShownAccess[]) => list.map((one) => say(key, { who: access(one) }));

  const rule = ({ description, action, enabled }: ShownRule) => {
    const does = say(!enabled ? 'rules.off' : action === 'DROP' ? 'rules.blocks' : 'rules.allows');
    return description ? say('rule', { name: description, does }) : say('ruleUnnamed', { does });
  };

  const members = ({ members: all }: ShownGroup) =>
    all.length > 0 ? say('members', { who: join(all.map(member)) }) : say('noMembers');
  const same = (a: ShownMember, b: ShownMember) => a.user_id === b.user_id && a.node_id === b.node_id;

  return function words(step: PlanStep): { title: string; lines: string[] } {
    const title = (name: string) => say(`do.${step.do.replace('.', '_')}`, { name });
    switch (step.do) {
      case 'service.create':
        return {
          title: title(step.service.name),
          lines: [
            where(step.service),
            ...facts(step.service),
            ...(step.access.length > 0 ? accesses('access', step.access) : [say('nobody')])
          ]
        };
      case 'service.update':
        return {
          title: title(step.before.name),
          lines: [...former(step.before), ...changes(step.before, step.service), ...accesses('already', step.access)]
        };
      case 'service.delete':
        return {
          title: title(step.service.name),
          lines: [...former(step.service), where(step.service), ...accesses('loses', step.access)]
        };
      case 'access.give':
        return {
          title: title(step.service.name),
          lines: [
            ...former(step.service),
            ...accesses('access', step.access),
            where(step.service),
            ...accesses('already', step.before)
          ]
        };
      case 'access.take':
        return {
          title: title(step.service.name),
          lines: [
            ...former(step.service),
            ...accesses('loses', step.access),
            where(step.service),
            ...(step.still.length > 0 ? [say('still', { who: join(step.still.map(groupName)) })] : [])
          ]
        };
      case 'device.rename':
        return {
          title: title(step.before.name),
          lines: [
            ...former(step.before),
            say('newName', { name: step.device.name }),
            device({ ...step.before, was: undefined })
          ]
        };
      case 'group.create':
      case 'group.delete':
        return {
          title: title(groupName(step.group)),
          lines: [
            ...(step.group.description
              ? [say('fact', { label: label('description'), value: step.group.description })]
              : []),
            members(step.group)
          ]
        };
      case 'group.add':
      case 'group.take': {
        const added = step.group.members.filter((one) => !step.before.members.some((was) => same(one, was)));
        const removed = step.before.members.filter((was) => !step.group.members.some((one) => same(one, was)));
        const uses = [
          ...step.uses.services.map((s) => s.name),
          ...step.uses.rules.map(rule),
          ...(step.uses.unseen ? [say('unseen')] : [])
        ];
        return {
          title: title(groupName(step.group)),
          lines: [
            ...(added.length > 0 ? [say('added', { who: join(added.map(member)) })] : []),
            ...(removed.length > 0 ? [say('removed', { who: join(removed.map(member)) })] : []),
            members(step.group),
            ...(removed.length > 0 && step.uses.rules.some((r) => r.enabled && r.action === 'DROP')
              ? [say('opens')]
              : []),
            ...(uses.length > 0 ? [say('uses', { what: join(uses) })] : [])
          ]
        };
      }
      default:
        // A kind of change this page does not know yet is told as it came.
        return { title: (step as { do: string }).do, lines: [JSON.stringify(step)] };
    }
  };
}
