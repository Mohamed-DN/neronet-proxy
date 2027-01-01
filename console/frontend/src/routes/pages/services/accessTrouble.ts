import type { TFunction } from 'i18next';

import type { ServiceAccess } from '../../../services/queries/services';

/** Why somebody on the list still does not get in, or null when at least one device of theirs does. */
export function troubleOf(t: TFunction<'services'>, access: ServiceAccess): string | null {
  if (access.devices_open > 0) return null;
  if (access.devices === 0) {
    return t(
      access.subject === 'group'
        ? 'trouble.emptyGroup'
        : access.subject === 'user'
          ? 'trouble.noDevice'
          : 'trouble.noOther'
    );
  }
  if (access.outside_hours) return null;
  if (access.kept_out_by_rule) {
    return access.kept_out_by_rule.description
      ? t('trouble.namedRule', { rule: access.kept_out_by_rule.description })
      : t('trouble.rule');
  }
  if (access.outdated?.length) return t('trouble.outdated', { devices: access.outdated.join(', ') });
  return t(access.other_subnet ? 'trouble.subnet' : 'trouble.blocked');
}
