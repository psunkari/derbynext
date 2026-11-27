// Whose phones can reach DerbyNext at this race: a network question the
// organizer answers on Plan the Race (and the Families page).
//
// "Only our own devices" (the default): a few volunteers' phones and the
// screens on the race's network (a laptop's, or a Raspberry Pi's own
// Wi-Fi), not every parent's. Then nothing asks families or the audience
// to use a phone: no sign-up, family pages, family links or codes, shared
// results, or phone voting, and no screen shows a QR code for them.
// "Everyone's phones": venue Wi-Fi open to families, or a hosted server.
// Volunteers' features (Mobile Check-In, the finish line, judging) work
// either way.

import type { Settings } from '../db/settings.ts';

export const PUBLIC_PHONES = 'derbynext-public-phones';

/** Whether families' and the audience's phones can reach DerbyNext at this race. */
export function publicPhones(settings: Settings): boolean {
  return settings.boolean(PUBLIC_PHONES);
}

/**
 * Whether the Vote page takes votes: judging opened voting, at a race that
 * uses the audience's phones. (Without them, judges give awards on the
 * Judging page.)
 */
export function votingOpen(settings: Settings): boolean {
  return publicPhones(settings) && settings.string('balloting', 'closed') === 'open';
}

/** What a family or audience page says when phones aren't part of this race. */
export const NO_PUBLIC_PHONES = 'This race doesn’t use families’ phones. Ask the organizers.';
