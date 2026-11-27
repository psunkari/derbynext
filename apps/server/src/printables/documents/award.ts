// Documents with one copy per award: certificates.

import { longDateWithWeekday, today } from '../dates.ts';
import { PrintableDocument, truthy } from '../document.ts';
import type { OptionSpecs } from '../document.ts';
import { lookFor } from '../look.ts';

export interface Award {
  awardid: number;
  awardname: string;
  awardtype: string;
  classid: number | null;
  rankid: number | null;
  racerid: number;
  /** The recipient, when the award has one */
  recipient?: {
    carnumber: number;
    firstname: string;
    lastname: string;
    carname: string;
    class: string;
    rank: string;
  };
}

export abstract class AwardDocument extends PrintableDocument<Award> {
  /** The options both certificates have. */
  protected certificateOptions(): OptionSpecs {
    const labels = this.ctx.settings.labels();
    const now = today(this.ctx.timezone);
    return {
      event_title: { type: 'string', desc: 'Event Title', default: `${lookFor(this.ctx.settings).event} ${now.year}` },
      date: { type: 'string', desc: 'Date', default: longDateWithWeekday(now) },
      signatory1: { type: 'string', desc: 'First Signatory', default: 'Cubmaster' },
      signatory2: { type: 'string', desc: 'Second Signatory', default: 'Pinewood Derby Chair' },
      show_number: { type: 'bool', desc: 'Show car number', default: true },
      show_car_name: { type: 'bool', desc: 'Show car name', default: true },
      show_class_name: { type: 'bool', desc: 'Show ' + labels.group.singular, default: false },
      show_rank_name: { type: 'bool', desc: 'Show ' + labels.subgroup.singular, default: false },
    };
  }

  /** "Car 101 · Blue Streak · Lions", as the options choose. */
  protected details(recipient: NonNullable<Award['recipient']>): string {
    const parts: [string, string][] = [
      ['show_number', `Car ${recipient.carnumber}`], ['show_car_name', recipient.carname],
      ['show_class_name', recipient.class], ['show_rank_name', recipient.rank],
    ];
    return parts.filter(([option, text]) => text && truthy(this.option(option))).map(([, text]) => text).join(' · ');
  }
}
