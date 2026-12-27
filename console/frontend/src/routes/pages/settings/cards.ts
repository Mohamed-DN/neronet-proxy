import type { ConsoleRole } from '../../../services/roles';
import { ROUTES } from '../../paths';

/**
 * The cards of the settings page, in its two groups and in their order. The id is the address of a card
 * (`/settings#gateway`), which the search and every link to one use; its title and other words for it are `cards.<id>` in
 * command.json.
 */
export const SETTINGS_GROUPS = {
  everyday: ['alerts', 'telegram', 'watch', 'admission', 'gateway', 'filter', 'connection'],
  advanced: ['policy', 'own', 'ending', 'methods', 'programs', 'order', 'signed', 'quantum', 'level', 'modules']
} as const;

export type SettingsGroup = keyof typeof SETTINGS_GROUPS;
export type SettingsCard = (typeof SETTINGS_GROUPS)[SettingsGroup][number];

export const SETTINGS_CARDS: readonly SettingsCard[] = [...SETTINGS_GROUPS.everyday, ...SETTINGS_GROUPS.advanced];

export const settingsPath = (card: SettingsCard): string => `${ROUTES.settings}#${card}`;

/** The rest of the page has cards for whoever may open it. */
export const mayHaveCard = (card: SettingsCard, role: ConsoleRole | null): boolean =>
  role === 'super-admin' || !['watch', 'connection'].includes(card);
