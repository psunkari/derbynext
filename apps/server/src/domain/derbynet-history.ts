// HistoryActionFormatter: replays the ActionHistory log (each action's
// values, plus "*" entries recording their effects) against a small model of
// racers, groups, and rounds, and describes each step for the history page.
//
// Used only for history written before DerbyNext took over a race (a race
// that began in DerbyNet): DerbyNext writes its own plain-words events
// (domain/race-events.ts). Renames and racer edits update the model here, so
// later lines use the new names (DerbyNet's own page lost them).

import { escapeHtml } from '../http/html.ts';
import { jsonDecode, jsonEncode, jsonFormat, JsonFloat } from '../http/derbynet-json.ts';

type Value = unknown;
type Entry = Record<string, Value>;

function s(v: Value): string {
  if (v instanceof JsonFloat) return String(v.value);
  if (Array.isArray(v) || v instanceof Map || (typeof v === 'object' && v !== null)) return 'Array';
  if (v === null || v === undefined || v === false) return '';
  if (v === true) return '1';
  return String(v);
}

function toInt(v: Value): number {
  if (v instanceof JsonFloat) return Math.trunc(v.value);
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const m = /^\s*([+-]?\d+)/.exec(v);
    return m ? Number.parseInt(m[1]!, 10) : 0;
  }
  return 0;
}

function toNum(v: Value): number {
  if (v instanceof JsonFloat) return v.value;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const m = /^\s*([+-]?\d+(?:\.\d+)?)/.exec(v);
    return m ? Number(m[1]) : 0;
  }
  return 0;
}

function isTruthy(v: Value): boolean {
  if (v === undefined || v === null || v === false || v === '' || v === '0' || v === 0) return false;
  if (v instanceof JsonFloat) return v.value !== 0;
  return true;
}

const isset = (v: Value): boolean => v !== undefined && v !== null;

export class HistoryOutput {
  debug: boolean;
  html = '';
  constructor(debug: boolean) { this.debug = debug; }
  errorRow(msg: string): void {
    if (this.debug) this.html += `<tr><td colspan='3' style='background: #ffaaaa; font-weight: bold;'>${msg}</td></tr>`;
  }
}

class Table {
  entries: (Entry | null)[] = [];
  strays = new Map<number, Entry>();
  readonly idcol: string;
  readonly out: HistoryOutput;
  constructor(idcol: string, out: HistoryOutput) { this.idcol = idcol; this.out = out; }

  isList(): boolean { return this.strays.size === 0; }

  insert(v: Entry): Entry {
    if (isset(v[this.idcol])) this.out.errorRow(`Inappropriate Insert ${jsonEncode(v)}`);
    const row = { ...v, [this.idcol]: 1 + this.entries.length };
    this.entries.push(row);
    return row;
  }

  insertWithId(v: Entry): Entry {
    if (!isset(v[this.idcol])) this.out.errorRow(`Inappropriate InsertWithId ${jsonEncode(v)}`);
    const index = toInt(v[this.idcol]);
    if (index - 1 < 0) this.out.errorRow(`InsertWithId with bad id column ${jsonEncode(v)}`);
    if (1 + this.entries.length <= index) {
      while (1 + this.entries.length < index) this.entries.push(null);
      this.entries.push(v);
    } else if (index >= 1) {
      this.entries[index - 1] = v;
    } else {
      this.strays.set(index - 1, v);
    }
    return v;
  }

  get(id: Value): Entry | null {
    const n = toNum(id);
    if (n > 0 && n <= this.entries.length) return this.entries[Math.trunc(n) - 1] ?? null;
    return null;
  }

  getOrError(id: Value): Entry | null {
    const n = toInt(id);
    const v = n > 0 ? this.get(n) : null;
    if (!v) this.out.errorRow(`${this.idcol} not found: ${n}`);
    return v;
  }

  find(col: string, val: Value): Entry | null {
    return this.entries.find((e) => e && s(e[col]) === s(val)) ?? null;
  }

  delete(id: Value): void {
    const n = toNum(id);
    const count = this.entries.length;
    if (n > 0 && n === count) this.entries.pop();
    else if (n > 0 && n < count) this.entries[Math.trunc(n) - 1] = null;
    else this.out.errorRow(`Delete can't find ${s(id)} (${this.idcol})`);
  }

  makeEmpty(): void {
    this.entries = [];
    this.strays.clear();
  }

  toJson(): unknown {
    if (this.isList()) return this.entries;
    const object = new Map<string, unknown>(this.entries.map((e, i) => [String(i), e]));
    for (const [k, v] of this.strays) object.set(String(k), v);
    return object;
  }
}

export class HistoryActionFormatter {
  readonly #out: HistoryOutput;
  readonly #racers: Table;
  readonly #classes: Table;
  readonly #ranks: Table;
  readonly #partitions: Table;
  readonly #rounds: Table;
  readonly #settings = new Map<string, Value>();
  #roundid: Value = null;
  #heat: Value = null;
  #actionString = '';
  #action = new Map<string, Value>();

  constructor(out: HistoryOutput) {
    this.#out = out;
    this.#racers = new Table('racerid', out);
    this.#classes = new Table('classid', out);
    this.#ranks = new Table('rankid', out);
    this.#partitions = new Table('partitionid', out);
    this.#rounds = new Table('roundid', out);
  }

  #dumpModel(): string {
    return "<pre style='text-align: left;'>\n" + jsonFormat({
      classes: this.#classes.toJson(), ranks: this.#ranks.toJson(), rounds: this.#rounds.toJson(),
      partitions: this.#partitions.toJson(), racers: this.#racers.toJson(),
    }, { pretty: true }) + '</pre>';
  }

  #a(key: string): Value { return this.#action.get(key); }

  setAction(actionString: string): void {
    this.#actionString = escapeHtml(actionString);
    const decoded = jsonDecode(actionString);
    this.#action = new Map();
    if (decoded instanceof Map) {
      for (const [k, v] of decoded) this.#action.set(String(k), typeof v === 'string' ? escapeHtml(v) : v);
    }
    const tables: [Table, string][] = [
      [this.#racers, 'Racers'],
      [this.#classes, 'Classes'],
      [this.#ranks, 'Ranks'],
      [this.#partitions, 'Partitions'],
      [this.#rounds, 'Rounds'],
    ];
    const broken = tables.find(([t]) => !t.isList());
    if (broken) {
      this.#out.errorRow(`${broken[1]} are not a list!`);
      this.#out.html += `<tr><td colspan='3'>${this.#dumpModel()}</td></tr>`;
    }
    for (const [table, name, id] of [[this.#racers, 'Racers', 'racerid'], [this.#rounds, 'Rounds', 'roundid']] as const) {
      if (table.strays.has(-1)) {
        this.#out.errorRow(`${name} are broken (${id} -1)!`);
        this.#out.html += `<tr><td colspan='3'>${this.#dumpModel()}</td></tr>`;
      }
    }
  }

  currentHeatString(): string {
    if (this.#shouldShowCurrentHeat() && isset(this.#roundid) && isset(this.#heat)) {
      return this.#heatString(this.#roundid, this.#heat);
    }
    return '';
  }

  #racerString(racer: Entry | Map<string, Value> | null): string {
    const get = (k: string): Value => (racer instanceof Map ? racer.get(k) : racer?.[k]);
    let out = `<b>${s(get('firstname'))} ${s(get('lastname'))}</b>`;
    if (isset(get('carnumber'))) out += `, ${s(get('carnumber'))}`;
    if (isset(get('rankid'))) {
      const r = this.#ranks.getOrError(get('rankid'));
      if (r) out += ', ' + s(r.rank);
    } else if (isset(get('classid'))) {
      const c = this.#classes.getOrError(get('classid'));
      if (c) out += ', ' + s(c.class);
    } else if (isset(get('partition'))) {
      out += ', ' + s(get('partition'));
    }
    return out;
  }

  #roundString(roundid: Value): string {
    const round = this.#rounds.getOrError(roundid);
    if (!round) return `Roundid <b>${s(roundid)}</b>`;
    const c = this.#classes.getOrError(round.classid) ?? { class: `<b>No class ${s(round.classid)}</b>` };
    const rno = toInt(round.round) === 1 ? '' : `, round ${s(round.round)}`;
    return `${s(c.class)}${rno}`;
  }

  #heatString(roundid: Value, heat: Value): string {
    return `${this.#roundString(roundid)}, heat ${s(heat)}`;
  }

  #effectOnlyRow(): string {
    if (this.#out.debug) {
      this.#out.html += `<tr><td colspan='3' style='background: #dddddd;'>Processed <b>${this.#actionString}</b></td></tr>\n`;
    }
    return '';
  }

  #partitionLabelLc(): string {
    const label = this.#settings.get('partition-label');
    return (isTruthy(label) ? s(label) : 'Den').toLowerCase();
  }

  #formatLaneResults(msg: string): string {
    let anyTimes = false;
    for (const [key, val] of this.#action) {
      if (key.startsWith('lane')) {
        msg += ` ${key}: ${s(val)}s`;
        anyTimes = true;
      } else if (!anyTimes && key.startsWith('place')) {
        msg += ` lane${key.slice(5)}: #${s(val)}`;
      }
    }
    return msg;
  }

  process(): string {
    const a = (k: string) => this.#a(k);
    switch (s(a('action'))) {
      case 'award.*delete': case 'award.adhoc': case 'award.delete': case 'award.edit': case 'award.import':
      case 'award.order': case 'award.present': case 'award.winner': case 'award.xbs':
        return '';
      case 'class.*create':
        this.#classes.insertWithId({ classid: a('classid'), class: a('class') });
        return this.#effectOnlyRow();
      case 'class.*delete':
        this.#classes.delete(a('classid'));
        return this.#effectOnlyRow();
      case 'class.add':
        return 'Add class ' + s(a('name'));
      case 'class.delete':
        return `Delete class ${s(this.#classes.getOrError(a('classid'))?.class)}`;
      case 'class.edit': {
        const c = this.#classes.get(a('classid'));
        if (c && isset(a('name')) && s(c.class) !== s(a('name'))) {
          const old = s(c.class);
          c.class = a('name');
          return `Rename group ${old} to ${s(a('name'))}`;
        }
        return this.#effectOnlyRow();
      }
      case 'class.order':
        return 'Re-order racing groups';
      case 'database.execute':
        if (s(a('script')) === 'update-schema') return 'Update Database Schema';
        break;
      case 'database.purge':
        switch (s(a('purge'))) {
          case 'awards': return 'Deleted All Awards';
          case 'racers': return 'Deleted All Racers';
          case 'results': return 'Deleted All Race Results';
          case 'schedules': return 'Deleted All Racing Schedules';
        }
        break;
      case 'heat.*advance':
        this.#roundid = a('roundid');
        this.#heat = a('heat');
        return this.#effectOnlyRow();
      case 'heat.select':
        if (isset(a('now_racing')) && !isTruthy(a('now_racing'))) return 'Stop racing';
        if (isset(a('roundid'))) {
          return isset(a('heat'))
            ? 'Heat select: ' + this.#heatString(a('roundid'), a('heat'))
            : 'Start racing: ' + this.#roundString(a('roundid'));
        }
        if (isset(a('now_racing'))) return 'Start racing';
        return `<div style='font-weight: bold;'>${this.#actionString}</div>`;
      case 'kiosk.assign':
        return '';
      case 'partition.*create':
        this.#partitions.insertWithId({ partitionid: a('partitionid'), name: a('name'), rankid: a('rankid') });
        return this.#effectOnlyRow();
      case 'partition.*structure':
        return this.#partitionStructure();
      case 'partition.add':
        return `Add ${this.#partitionLabelLc()} ${s(a('name'))}`;
      case 'partition.apply-rule': {
        const rule = s(a('rule'));
        return 'Racing groups: ' + (rule === 'by-partition' ? `Race each ${this.#partitionLabelLc()} as a group.`
          : rule === 'one-group' ? 'Race as one big group.' : 'Custom racing groups.');
      }
      case 'partition.delete': {
        const p = this.#partitions.get(a('partitionid'));
        this.#partitions.delete(a('partitionid'));
        return `Delete ${this.#partitionLabelLc()} ${s(p?.name)}`;
      }
      case 'partition.edit': {
        const p = this.#partitions.get(a('partitionid'));
        if (!isset(a('name'))) break;
        const old = s(p?.name);
        if (p) p.name = a('name');
        return `Rename ${this.#partitionLabelLc()} ${old} to ${s(a('name'))}`;
      }
      case 'partition.move': {
        const p = this.#partitions.getOrError(a('div_id'));
        if (toNum(a('group_id')) < 0) {
          return `Move ${this.#partitionLabelLc()} ${s(p?.name)} to its own racing group`;
        }
        const c = this.#classes.getOrError(a('group_id'));
        return `Move ${this.#partitionLabelLc()} ${s(p?.name)} to racing group ${s(c?.class)}`;
      }
      case 'partition.order': case 'photo.assign': case 'photo.crop': case 'photo.delete': case 'photo.rotate':
      case 'photo.upload':
        return '';
      case 'racer.*create':
        this.#racers.insertWithId({
          racerid: a('racerid'), firstname: a('firstname'), lastname: a('lastname'), carnumber: a('carnumber'),
          carname: a('carname'), partitionid: a('partitionid'), rankid: a('rankid'), classid: a('classid'),
        });
        return this.#effectOnlyRow();
      case 'racer.*delete':
        this.#racers.delete(a('racerid'));
        return this.#effectOnlyRow();
      case 'racer.*renumber': {
        const results = a('results');
        const racerids = results instanceof Map ? [...results.keys()] : Array.isArray(results) ? results.map((_, i) => i) : [];
        for (const racerid of racerids) this.#racers.getOrError(racerid);
        return this.#effectOnlyRow();
      }
      case 'racer.bulk':
        switch (s(a('what'))) {
          case 'checkin': return isTruthy(a('value')) ? 'Check in racers in bulk' : 'Cancel check-ins in bulk';
          case 'number': return 'Renumber racers';
          case 'eligibility': return `Make racers ${isTruthy(a('value')) ? 'eligible' : 'ineligible'} in bulk`;
        }
        return 'Delete racer ' + this.#racerString(this.#racers.get(a('racer')));
      case 'racer.delete':
        return 'Delete racer ' + this.#racerString(this.#racers.get(a('racer')));
      case 'racer.edit': {
        const r = this.#racers.get(a('racer') ?? a('racerid'));
        if (r) {
          for (const [from, to] of [['firstname', 'firstname'], ['lastname', 'lastname'], ['carno', 'carnumber'], ['carname', 'carname'],
            ['rankid', 'rankid'], ['partitionid', 'partitionid']] as const) {
            if (isset(a(from))) r[to] = a(from);
          }
        }
        return this.#effectOnlyRow();
      }
      case 'racer.add': case 'racer.import':
        return this.#racerAdded();
      case 'racer.pass':
        return this.#racerPassed();
      case 'rank.*create':
        this.#ranks.insertWithId({ rankid: a('rankid'), rank: a('rank'), classid: a('classid') });
        return this.#effectOnlyRow();
      case 'rank.*delete':
        this.#ranks.delete(a('rankid'));
        return this.#effectOnlyRow();
      case 'rank.add':
        return `Add ${this.#partitionLabelLc()} ${s(a('name'))}`;
      case 'rank.delete':
        return `Delete ${this.#partitionLabelLc()} ${s(this.#ranks.getOrError(a('rankid'))?.rank)}`;
      case 'rank.edit': {
        const r = this.#ranks.getOrError(a('rankid'));
        const old = s(r?.rank);
        if (r && isset(a('name'))) r.rank = a('name');
        return old === s(a('name')) ? this.#effectOnlyRow() : `Rename subgroup ${old} to ${s(a('name'))}`;
      }
      case 'rank.move': {
        const rank = this.#ranks.getOrError(a('rankid'));
        if (toNum(a('classid')) < 0) {
          return `Move ${this.#partitionLabelLc()} ${s(rank?.rank)} into its own racing group`;
        }
        const c = this.#classes.getOrError(a('classid'));
        return `Move ${this.#partitionLabelLc()} ${s(rank?.rank)} into racing group ${s(c?.class)}`;
      }
      case 'rank.order':
        return 'Re-order subgroups';
      case 'replay.message': case 'replay.test':
        return '';
      case 'result.write':
        return this.#formatLaneResults('Manually-entered results:');
      case 'round.*create':
        this.#rounds.insertWithId({ roundid: a('roundid'), classid: a('classid'), round: a('round') });
        return this.#effectOnlyRow();
      case 'scene.apply':
        return '';
      case 'schedule.generate':
        return 'Generate schedule for ' + this.#roundString(a('roundid'));
      case 'schedule.*reschedule':
        return this.#effectOnlyRow();
      case 'schedule.reschedule':
        if (isTruthy(a('dry-run'))) return '';
        return 'Adjust schedule for ' + this.#roundString(a('roundid'));
      case 'schedule.unschedule':
        return 'Unschedule round ' + this.#roundString(a('roundid'));
      case 'settings.write': {
        let msg = 'Write setting(s):';
        for (const [key, val] of this.#action) {
          if (key !== 'action' && !key.endsWith('-checkbox')) {
            this.#settings.set(key, val);
            // Passwords aren't shown
            msg += ` <b>${key}</b>: ${key.includes('password') ? '(hidden)' : jsonFormat(val, { unescapedSlashes: true })}`;
          }
        }
        return msg;
      }
      case 'timer.*overdue':
        return 'Timer contact lost.';
      case 'timer-message':
        switch (s(a('message'))) {
          case 'HELLO': return 'Timer makes contact';
          case 'IDENTIFIED': return 'Timer is identified';
          case 'FLAGS': return '';
          case 'STARTED': return 'Heat started';
          case 'FINISHED': return this.#formatLaneResults('Heat finished:');
        }
    }
    if (this.#out.debug) {
      return `<div style='background: #ffaaaa; font-weight: bold;'>Unformatted: ${this.#actionString}</div>`;
    }
    return '';
  }

  #partitionStructure(): string {
    this.#classes.makeEmpty();
    this.#ranks.makeEmpty();
    this.#rounds.makeEmpty();
    const partitions = this.#a('partitions');
    const list: Value[] = partitions instanceof Map ? [...partitions.values()] : Array.isArray(partitions) ? partitions : [];
    for (const part of list) {
      const field = (k: string): Value => (part instanceof Map ? part.get(k) : undefined);
      if (!this.#partitions.get(field('partitionid'))) {
        this.#out.errorRow(`Partition structure failure #0: ${jsonEncode(part instanceof Map ? Object.fromEntries(part) : part)}`);
      }
      if (!this.#ranks.get(field('rankid'))) this.#ranks.insertWithId({ rankid: field('rankid') });
      if (!this.#classes.get(field('classid'))) this.#classes.insertWithId({ classid: field('classid') });
      if (!this.#rounds.get(field('roundid'))) this.#rounds.insertWithId({ roundid: field('roundid'), round: 1 });
    }
    return this.#effectOnlyRow();
  }

  #racerAdded(): string {
    const a = this.#action;
    if (isset(a.get('carno'))) a.set('carnumber', a.get('carno'));
    if (isset(a.get('first-last'))) {
      const firstLast = s(a.get('first-last')).trim();
      a.set('first-last', firstLast);
      const comma = firstLast.indexOf(',');
      if (comma >= 0) {
        a.set('firstname', firstLast.slice(comma + 1).trim());
        a.set('lastname', firstLast.slice(0, comma).trim());
      } else {
        const space = firstLast.lastIndexOf(' ');
        if (space >= 0) {
          a.set('firstname', firstLast.slice(0, space).trim());
          a.set('lastname', firstLast.slice(space + 1).trim());
        } else {
          a.set('firstname', '');
          a.set('lastname', null);
        }
      }
    }
    return `${s(a.get('action')) === 'racer.add' ? 'Add' : 'Import'} racer ${this.#racerString(a)}`;
  }

  #racerPassed(): string {
    const a = this.#action;
    let racer: Entry | null = null;
    if (isset(a.get('racer'))) {
      racer = this.#racers.get(a.get('racer'));
    } else if (isset(a.get('barcode'))) {
      const barcode = s(a.get('barcode'));
      racer = barcode.startsWith('PWDid') ? this.#racers.get(barcode.slice(5)) : this.#racers.find('carnumber', barcode.slice(3));
    }
    const verb = isset(a.get('value')) && !isTruthy(a.get('value')) ? '<b>Cancel</b> check-in of ' : 'Check in ';
    if (!racer) {
      this.#out.errorRow(`${verb} unmatched: <b>${jsonEncode(Object.fromEntries(a))}</b>`);
      return '';
    }
    return `${verb} ${this.#racerString(racer)}`;
  }

  #shouldShowCurrentHeat(): boolean {
    const action = s(this.#a('action'));
    if (action === 'timer-message') return ['STARTED', 'FINISHED', 'MALFUNCTION'].includes(s(this.#a('message')));
    return action === 'result.write';
  }
}
