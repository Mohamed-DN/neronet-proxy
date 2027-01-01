import i18n from 'i18next';

/** The two groups that follow the roles (ADR 0106) are called by the page's own words, every other one as it was named. */
export const groupName = ({ name, follows }: { name: string; follows?: string | null }): string =>
  follows ? i18n.t(`groups:follows.${follows}`, { defaultValue: name }) : name;
