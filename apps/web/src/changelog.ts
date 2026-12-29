/**
 * What changed in Sysmate, newest first. Add an entry at the top with every change that ships:
 * the moment it shipped (ISO, with its offset), a plain-language title, and optional details.
 */
export type ChangeEntry = { at: string; title: string; items: string[] };

export const CHANGELOG: ChangeEntry[] = [];
