// Race settings, kept in the RaceInfo table as key/value text.

import { plural } from '../text/english.ts';
import { SETTINGS_WRITE } from './typed-db.ts';
import type { RaceInfoRow, SettingsSnapshot, TypedDb } from './typed-db.ts';

export class Settings implements SettingsSnapshot {
  readonly #db: TypedDb;
  readonly #values: Map<string, string>;

  private constructor(db: TypedDb, values: Map<string, string>) {
    this.#db = db;
    this.#values = values;
    db.track(this);
  }

  /** Takes RaceInfo as it is now (after SQL changed it directly; TypedDb reads it once for all snapshots). */
  refresh(rows: RaceInfoRow[]): void {
    this.#values.clear();
    for (const row of rows) this.#values.set(row.itemkey, String(row.itemvalue ?? ''));
  }

  /** Another snapshot on this connection wrote a setting. */
  changed(key: string, value: string | undefined): void {
    if (value === undefined) this.#values.delete(key);
    else this.#values.set(key, value);
  }

  /**
   * The race's settings as they are now: read once (one query), then read
   * without waiting. Every write this process makes on the connection keeps
   * every copy right (TypedDb tracks them): set and remove update them, and
   * SQL that changes RaceInfo refreshes them. Changes from elsewhere (another
   * server, a person with a SQL tool) aren't seen, so something that lives
   * longer than a request loads them again rather than keeping a copy.
   */
  static async load(db: TypedDb): Promise<Settings> {
    const values = new Map<string, string>();
    for (const row of await db.all<{ itemkey: string; itemvalue: string | null }>('SELECT itemkey, itemvalue FROM RaceInfo ORDER BY raceinfoid')) {
      values.set(row.itemkey, String(row.itemvalue ?? ''));
    }
    return new Settings(db, values);
  }

  /** The stored text, or undefined when the setting has never been written. */
  get(key: string): string | undefined {
    return this.#values.get(key);
  }

  /** Stores a setting (as text, or NULL when null), serialized in a transaction to avoid duplicate RaceInfo rows. */
  async set(key: string, value: string | number | null): Promise<void> {
    const bound = value === null ? null : String(value);
    await this.#db.transaction(async () => {
      const updated = await this.#db.run(SETTINGS_WRITE + 'UPDATE RaceInfo SET itemvalue = :value WHERE itemkey = :key', { key, value: bound });
      if (updated.changes === 0) {
        await this.#db.run(SETTINGS_WRITE + 'INSERT INTO RaceInfo(itemkey, itemvalue) VALUES(:key, :value)', { key, value: bound });
      } else if (updated.changes > 1) {
        await this.#db.run(
          SETTINGS_WRITE + 'DELETE FROM RaceInfo WHERE itemkey = :key AND raceinfoid < (SELECT MAX(raceinfoid) FROM RaceInfo WHERE itemkey = :key2)',
          { key, key2: key },
        );
      }
    });
    for (const s of this.#db.snapshots()) s.changed(key, bound ?? '');
  }

  /**
   * The setting's value, made with make() and stored if it isn't there (or
   * fails good()). In a transaction, so callers at the same time all get
   * the one value made first (a secret made twice would differ).
   */
  async getOrCreate(key: string, make: () => string, good: (v: string) => boolean = (v) => v !== ''): Promise<string> {
    return this.#db.transaction(async () => {
      const stored = await this.#db.value<string>('SELECT itemvalue FROM RaceInfo WHERE itemkey = :key ORDER BY raceinfoid', { key });
      if (stored !== undefined && good(String(stored))) {
        this.#values.set(key, String(stored));
        return String(stored);
      }
      const value = make();
      await this.set(key, value);
      return value;
    });
  }

  /** Forgets every setting whose name starts with one of these. */
  async removeStartingWith(...prefixes: string[]): Promise<void> {
    for (const key of [...this.#values.keys()]) {
      if (prefixes.some((p) => key.startsWith(p))) await this.remove(key);
    }
  }

  /** Forgets a setting (as if never written). */
  async remove(key: string): Promise<void> {
    await this.#db.run(SETTINGS_WRITE + 'DELETE FROM RaceInfo WHERE itemkey = :key', { key });
    for (const s of this.#db.snapshots()) s.changed(key, undefined);
  }

  string(key: string, fallback: string): string {
    return this.get(key) ?? fallback;
  }

  /** On/off settings are stored as text; "" and "0" mean off. */
  boolean(key: string, fallback = false): boolean {
    const v = this.get(key);
    return v === undefined ? fallback : v !== '' && v !== '0';
  }

  /** A whole-number setting; unset or not a number gives the fallback. */
  integer(key: string, fallback: number): number {
    const v = this.get(key);
    if (v === undefined) return fallback;
    const n = Number.parseInt(v, 10);
    return Number.isNaN(n) ? fallback : n;
  }

  /** Lanes on the track, 0 until the timer or coordinator has reported it. */
  laneCount(): number {
    return Math.max(0, this.integer('lane_count', 0));
  }

  /** Each lane's color name (for css/lane-colors.css), "none" where unassigned. */
  laneColors(): string[] {
    const n = this.laneCount();
    const raw = this.string('lane-colors', '');
    const colors = raw === '' || raw === '0' ? [] : raw.split(',');
    while (colors.length < n) colors.push('none');
    return colors;
  }

  /** What racers are grouped by, and what the groups are called. */
  labels(): Labels {
    const supergroup = this.string('supergroup-label', 'Pack');
    const partition = this.string('partition-label', 'Den');
    const rule = this.string('group-formation-rule', 'by-partition');
    const named = (singular: string): Label => ({ singular, plural: plural(singular) });
    const partitionLabel = named(partition);
    if (rule === 'one-group') {
      return { supergroup: named(supergroup), partition: partitionLabel,
        group: { singular: 'Group', plural: 'Groups' }, subgroup: partitionLabel };
    }
    if (rule === 'by-partition') {
      return { supergroup: named(supergroup), partition: partitionLabel,
        group: partitionLabel, subgroup: { singular: 'Subgroup', plural: 'Subgroups' } };
    }
    return { supergroup: named(supergroup), partition: partitionLabel,
      group: { singular: 'Group', plural: 'Groups' }, subgroup: { singular: 'Subgroup', plural: 'Subgroups' } };
  }
}

export interface Label { singular: string; plural: string }
export interface Labels { supergroup: Label; partition: Label; group: Label; subgroup: Label }
