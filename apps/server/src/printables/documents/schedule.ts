import { longDateWithWeekday, today } from '../dates.ts';
import { SummaryDocument } from '../document.ts';
import type { OptionSpecs } from '../document.ts';
import {
  CREDIT, INK, MUTED, checker, clipText, fill, fitFont, lookFor, mark, markWidth, pt, px, rightText, textColor, tickBox,
} from '../look.ts';
import type { Rgb255 } from '../look.ts';

interface Group { groupid: number; roundname: string }

interface Entry {
  racinggroup: number;
  seq: number;
  lane: number;
  carnumber: number;
  firstname: string | null;
  lastname: string | null;
}

const RULE: Rgb255 = [209, 213, 219];
const LEFT = 0.75;
const RIGHT = 7.75;
const BOTTOM = 10.4;
const ROW = px(50);

/** Every heat of every round, with each lane's car and racer, and a box to tick when it's run. */
export class ScheduleDocument extends SummaryDocument {
  readonly name = 'Schedule';
  #y = 0;
  #lanes = 0;

  availableOptions(): OptionSpecs {
    return {
      date: { type: 'string', desc: 'Date', default: longDateWithWeekday(today(this.ctx.timezone)) },
    };
  }

  start(): void {
    this.initializePdf('P', 'Letter');
  }

  async #laneCount(): Promise<number> {
    const n = this.ctx.settings.laneCount();
    if (n !== 0) return n;
    return Number(await this.ctx.db.value<number>('SELECT MAX(lane) AS lane FROM RaceChart') ?? 0) || 0;
  }

  async #groups(masterSchedule: boolean): Promise<Group[]> {
    const db = this.ctx.db;
    if (masterSchedule) {
      return (await db.all<{ round: number }>('SELECT DISTINCT round FROM Rounds ORDER BY round'))
        .map((r) => ({ groupid: r.round, roundname: `Round ${r.round}` }));
    }
    return await db.all<Group & Record<string, unknown>>('SELECT roundid AS groupid,'
      + (await this.useGroups() ? " class || ' · ' || " : '') + "'Round ' || round AS roundname"
      + ' FROM Rounds INNER JOIN Classes ON Rounds.classid = Classes.classid'
      + ' ORDER BY Classes.sortorder, class, round');
  }

  /** Each column's left edge: heat, the lanes, the tick box; and the right edge. */
  #columns(): number[] {
    const heatW = px(64);
    const runW = px(44);
    const laneW = (RIGHT - LEFT - heatW - runW) / this.#lanes;
    const cols = [LEFT];
    for (let i = 0; i <= this.#lanes; i++) cols.push(LEFT + heatW + i * laneW);
    cols.push(RIGHT);
    return cols;
  }

  /** The page's heading: a checkered strip, "Heat schedule", the event, date and credit. */
  #pageHeading(): void {
    const pdf = this.pdf;
    pdf.addPage();
    const top = 0.67;
    checker(pdf, LEFT, top, px(48), px(12), px(6));
    pdf.setFont('Display', 'B', pt(44));
    textColor(pdf, INK);
    pdf.text(LEFT, top + px(52), 'HEAT SCHEDULE');
    pdf.setFont('Inter', '', pt(13));
    textColor(pdf, MUTED);
    rightText(pdf, RIGHT, top + px(14), lookFor(this.ctx.settings).event);
    const date = this.textOption('date');
    if (date) rightText(pdf, RIGHT, top + px(31), date);
    mark(pdf, RIGHT - markWidth(pdf, CREDIT), top + px(50), CREDIT);
    fill(pdf, INK);
    pdf.rect(LEFT, top + px(66), RIGHT - LEFT, px(2), 'F');
    this.#y = top + px(90);
  }

  /** Room for this much more on the page, or a new page. */
  #room(h: number): void {
    if (this.#y + h > BOTTOM) this.#pageHeading();
  }

  #roundHeading(name: string, accent: Rgb255): void {
    const pdf = this.pdf;
    this.#room(px(34) + px(30) + ROW);
    pdf.setFont('Display', '', pt(26));
    textColor(pdf, accent);
    pdf.text(LEFT, this.#y + px(24), name.toUpperCase());
    this.#y += px(34);
    this.#tableHeading();
  }

  #tableHeading(): void {
    const pdf = this.pdf;
    const cols = this.#columns();
    pdf.setFont('Inter', 'B', pt(12));
    textColor(pdf, MUTED);
    const labels = ['Heat', ...Array.from({ length: this.#lanes }, (_, i) => `Lane ${i + 1}`)];
    labels.forEach((label, i) => pdf.text(cols[i]! + px(8), this.#y + px(19), clipText(pdf, label, cols[i + 1]! - cols[i]! - px(10))));
    const run = 'Run';
    pdf.text((cols.at(-2)! + RIGHT) / 2 - pdf.stringWidth(run) / 2, this.#y + px(19), run);
    fill(pdf, INK);
    pdf.rect(LEFT, this.#y + px(28), RIGHT - LEFT, px(1), 'F');
    this.#y += px(29);
  }

  #heat(seq: number, lanes: (Entry | undefined)[]): void {
    const pdf = this.pdf;
    if (this.#y + ROW > BOTTOM) {
      this.#pageHeading();
      this.#tableHeading();
    }
    const cols = this.#columns();
    const y = this.#y;
    pdf.setFont('Display', '', pt(20));
    textColor(pdf, INK);
    pdf.text(cols[0]! + px(8), y + px(31), String(seq));
    const big = this.#lanes > 6 ? pt(18) : pt(22);
    const small = this.#lanes > 6 ? pt(9) : pt(12);
    lanes.forEach((e, i) => {
      if (!e) return;
      const x = cols[i + 1]! + px(8);
      const w = cols[i + 2]! - cols[i + 1]! - px(12);
      fitFont(pdf, 'Display', 'B', big, 10, String(e.carnumber), w);
      textColor(pdf, INK);
      pdf.text(x, y + px(25), String(e.carnumber));
      pdf.setFont('Inter', '', small);
      textColor(pdf, MUTED);
      pdf.text(x, y + px(41), clipText(pdf, `${e.firstname ?? ''} ${e.lastname ?? ''}`.trim(), w));
    });
    tickBox(pdf, (cols.at(-2)! + RIGHT) / 2 - px(7), y + px(18), px(14));
    fill(pdf, RULE);
    pdf.rect(LEFT, y + ROW - px(1), RIGHT - LEFT, px(1), 'F');
    this.#y += ROW;
  }

  async draw(): Promise<void> {
    const accent = lookFor(this.ctx.settings).accent;
    this.#lanes = Math.max(1, await this.#laneCount());
    const masterSchedule = this.ctx.settings.boolean('use-master-sched');
    const entries = await this.ctx.db.all<Entry & Record<string, unknown>>('SELECT lane, RegistrationInfo.carnumber,'
      + ' RegistrationInfo.firstname, RegistrationInfo.lastname,'
      + (masterSchedule ? ' round' : ' Rounds.roundid') + ' AS racinggroup,'
      + (masterSchedule ? ' masterheat' : ' heat') + ' AS seq'
      + ' FROM RaceChart'
      + ' INNER JOIN RegistrationInfo ON RegistrationInfo.racerid = RaceChart.racerid'
      + ' INNER JOIN Roster ON Roster.racerid = RegistrationInfo.racerid'
      + ' INNER JOIN Rounds ON Rounds.roundid = Roster.roundid'
      + ' INNER JOIN Classes ON Rounds.classid = Classes.classid'
      + ' WHERE Rounds.roundid = RaceChart.roundid'
      + ' ORDER BY ' + (masterSchedule ? 'round, masterheat, lane' : 'Classes.sortorder, class, round, heat, lane'));

    this.#pageHeading();
    let next = 0;
    for (const group of await this.#groups(masterSchedule)) {
      this.#roundHeading(group.roundname, accent);
      // Entries come in the groups' order, so each group's are next.
      while (entries[next] && entries[next]!.racinggroup === group.groupid) {
        const seq = entries[next]!.seq;
        const lanes: (Entry | undefined)[] = Array.from({ length: this.#lanes });
        for (let e = entries[next]; e && e.racinggroup === group.groupid && e.seq === seq; e = entries[++next]) {
          if (e.lane >= 1 && e.lane <= this.#lanes) lanes[e.lane - 1] = e;
        }
        this.#heat(seq, lanes);
      }
      this.#y += px(22);
    }
  }
}
