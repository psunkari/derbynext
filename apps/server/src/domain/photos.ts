// Photo repositories ('head' for racer photos, 'car' for car photos), their
// renders (scaled or cropped sizes kept in subfolders), and /photo URLs.
// Their files are the race's files (media/race-files.ts): the disk locally,
// the media store when hosted.

import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { Settings } from '../db/settings.ts';
import type { TypedDb } from '../db/typed-db.ts';
import { LocalFiles, type RaceFiles, raceFiles } from '../media/race-files.ts';

export const RENDER_ORIGINAL = 'original';
export const RENDER_CROPPED = 'cropped';
export const RENDER_WORKING = 'work';

const NUMERIC = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;

function isNumericStr(s: string): boolean {
  return s !== '' && NUMERIC.test(s);
}

function urlencode(s: string): string {
  return encodeURIComponent(s)
    .replace(/%20/g, '+')
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A')
    .replace(/~/g, '%7E');
}

function phpDirname(p: string): string {
  if (p === '') return '';
  if (!p.includes('/')) return '.';
  const d = p.replace(/\/+[^/]*$/, '');
  return d === '' ? '/' : d;
}

function phpBasename(p: string): string {
  return p === '' ? '' : basename(p);
}

export class PhotoRepository {
  readonly name: string;
  readonly directory: string;
  readonly columnName: string;
  readonly cwd: string;
  readonly renders = new Map<string, PhotoRender>();
  /** Where the photos are: the disk, or (hosted) the race's media. */
  readonly files: RaceFiles;

  constructor(name: string, directory: string, columnName: string, cwd: string, files: RaceFiles = new LocalFiles()) {
    this.name = name;
    this.directory = directory;
    this.columnName = columnName;
    this.cwd = cwd;
    this.files = files;
  }

  /** A path made absolute (and, on the disk, with links followed); false if it can't be. */
  #realpath(p: string): string | false {
    const abs = p === '' ? this.cwd : isAbsolute(p) ? p : resolve(this.cwd, p);
    if (this.files.hosted) return resolve(abs);
    try {
      return realpathSync(abs);
    } catch {
      return false;
    }
  }

  /** The repository's folder, absolute. */
  folder(): string {
    return this.directory === '' ? this.cwd : isAbsolute(this.directory) ? this.directory : resolve(this.cwd, this.directory);
  }

  /** "ok", "readonly" (folder not writable), or "trouble" (no folder). */
  status(): 'ok' | 'readonly' | 'trouble' {
    return this.files.folderStatus(this.folder());
  }

  /** True if the file lives anywhere under this repository's folder. */
  recognizedPath(imagefile: string): boolean {
    let imagepath = this.#realpath(phpDirname(imagefile));
    const mine = this.#realpath(this.directory);
    while (imagepath !== false && imagepath.length > 1) {
      if (imagepath === mine) return true;
      const next = dirname(imagepath);
      if (next === imagepath) return false;
      imagepath = next;
    }
    return false;
  }

  lookup(label: string): PhotoRender | undefined {
    let render = this.renders.get(label);
    if (!render) {
      if (label.includes('x')) {
        const at = label.indexOf('x');
        const maxw = label.slice(0, at);
        const maxh = label.slice(at + 1);
        if (isNumericStr(maxw) && isNumericStr(maxh)) {
          render = this.makeRender(label, Number(maxw), Number(maxh), RENDER_CROPPED);
        }
      } else if (label.endsWith('h')) {
        const maxh = label.slice(0, -1);
        if (isNumericStr(maxh)) render = this.makeRender(label, 0, Number(maxh), RENDER_CROPPED);
      }
    }
    return render;
  }

  lookupOrAny(label: string): PhotoRender | undefined {
    return this.lookup(label) ?? this.renders.values().next().value;
  }

  makeRender(label: string, maxWidth: number, maxHeight: number, antecedent: string): PhotoRender {
    const render = new PhotoRender(this, label, maxWidth, maxHeight, antecedent);
    this.renders.set(label, render);
    return render;
  }

  fileExists(p: string): boolean {
    return p !== '' && this.files.exists(isAbsolute(p) ? p : resolve(this.cwd, p));
  }

  /** A path made absolute (relative ones are from the working folder). */
  absolute(p: string): string {
    return isAbsolute(p) ? p : resolve(this.cwd, p);
  }
}

export class PhotoRender {
  readonly repository: PhotoRepository;
  readonly label: string;
  readonly directory: string;
  readonly antecedent: string;
  readonly maxWidth: number;
  readonly maxHeight: number;

  constructor(repository: PhotoRepository, label: string, maxWidth: number, maxHeight: number, antecedent: string) {
    this.repository = repository;
    this.label = label;
    this.antecedent = antecedent;
    this.maxWidth = maxWidth;
    this.maxHeight = maxHeight;
    let directory = repository.directory;
    if (label !== RENDER_ORIGINAL) {
      directory += sep + (antecedent !== RENDER_CROPPED ? `0-${label}` : `${maxWidth}x${maxHeight}`);
    }
    this.directory = directory;
  }

  filePath(imagename: string): string {
    return (this.directory.endsWith(sep) ? this.directory : this.directory + sep) + imagename;
  }

  findSourceRender(imageName: string): PhotoRender | false {
    if (!this.antecedent) return false;
    const source = this.repository.lookup(this.antecedent);
    if (!source) return false;
    return this.repository.fileExists(source.filePath(imageName)) ? source : source.findSourceRender(imageName);
  }

  bestAvailableFilePath(imagename: string): string | false {
    const p = this.filePath(imagename);
    if (this.repository.fileExists(p)) return p;
    const source = this.findSourceRender(imagename);
    return source ? source.filePath(imagename) : false;
  }

  cacheBreakerValue(imagefile: string): number | string {
    if (imagefile === '') return '';
    const p = this.bestAvailableFilePath(phpBasename(imagefile));
    if (p === false) return 0;
    return Math.floor((this.repository.files.stat(this.repository.absolute(p))?.mtimeMs ?? 0) / 1000) || 0;
  }

  renderUrl(imagefile: string): string {
    if (imagefile === '') return '';
    const base = phpBasename(imagefile);
    return `photo/${this.repository.name}/file/${this.label}/${urlencode(base)}/${this.cacheBreakerValue(base)}`;
  }

  /** Where to write this render of a photo (folders are made when it's written). */
  targetFilePath(imagename: string): string {
    return this.filePath(imagename);
  }

  findOrMakeImageFile(imageName: string): string | null {
    const found = this.findImageFile(imageName);
    if (found !== null && typeof found !== 'string') throw new Error('This render needs resizing');
    return found;
  }

  findImageFile(imageName: string): string | null | { unscaled: string } {
    const target = this.targetFilePath(imageName);
    if (this.repository.fileExists(target)) return target;
    const source = this.findSourceRender(imageName);
    if (!source) return null;
    const sourcePath = source.filePath(imageName);
    if (sourcePath.endsWith('.svg')) return sourcePath;
    if (this.maxWidth === 0 && this.maxHeight === 0) return sourcePath;
    return { unscaled: sourcePath };
  }

  urlForFile(imagefile: string | null | undefined, racerid: number | string | null | undefined): string {
    const file = imagefile ?? '';
    const repo = this.repository;
    if (repo.recognizedPath(file)) return this.renderUrl(phpBasename(file));
    const original = repo.lookupOrAny(RENDER_ORIGINAL)!;
    if (!repo.fileExists(file) && repo.fileExists(original.filePath(phpBasename(file)))) {
      return this.renderUrl(phpBasename(file));
    }
    return `photo/${repo.name}/racer/${racerid ?? ''}/unrec-${Math.floor(Date.now() / 1000)}`;
  }

  urlForRow(row: Record<string, unknown>): string {
    const file = row[this.repository.columnName];
    const racerid = row.racerid;
    return this.urlForFile(
      file === null || file === undefined ? '' : String(file),
      racerid === null || racerid === undefined ? '' : (racerid as number | string),
    );
  }

  urlElementsForRow(row: Record<string, unknown>): { basename: string; 'cache-breaker': number | string } | null {
    const filepath = row[this.repository.columnName];
    if (filepath === null || filepath === undefined || filepath === '' || filepath === '0' || filepath === 0) return null;
    const base = phpBasename(String(filepath));
    return { basename: base, 'cache-breaker': this.cacheBreakerValue(base) };
  }
}

function standardRenders(repo: PhotoRepository): PhotoRepository {
  repo.makeRender(RENDER_ORIGINAL, 0, 0, '');
  repo.makeRender(RENDER_CROPPED, 0, 0, RENDER_ORIGINAL);
  repo.makeRender(RENDER_WORKING, 600, 600, RENDER_ORIGINAL);
  return repo;
}

export class Photos {
  readonly #db: TypedDb;
  readonly #settings: Settings;
  readonly #cwd: string;
  readonly files: RaceFiles;
  #head?: PhotoRepository;
  #car?: PhotoRepository;

  private constructor(db: TypedDb, cwd: string, settings: Settings, files: RaceFiles) {
    this.#db = db;
    this.#settings = settings;
    this.#cwd = cwd;
    this.files = files;
  }

  /** The race's photo folders, from its settings now, and its files. */
  static async load(db: TypedDb, cwd: string): Promise<Photos> {
    return new Photos(db, cwd, await Settings.load(db), await raceFiles());
  }

  head(): PhotoRepository {
    return this.#head ??= standardRenders(
      new PhotoRepository('head', this.#settings.string('photo-directory', ''), 'imagefile', this.#cwd, this.files),
    );
  }

  car(): PhotoRepository {
    if (!this.#car) {
      const dir = this.#settings.get('car-photo-directory') ?? this.#settings.string('photo-directory', '');
      this.#car = standardRenders(new PhotoRepository('car', dir, 'carphoto', this.#cwd, this.files));
    }
    return this.#car;
  }

  repository(name: string | null | undefined): PhotoRepository | undefined {
    if (name === 'head') return this.head();
    if (name === 'car') return this.car();
    return undefined;
  }

  async photosOnNowRacing(): Promise<string> {
    let v = this.#settings.get('photos-on-now-racing');
    if (v === undefined || v === '' || v === '0') {
      v = this.#settings.boolean('show-racer-photos') ? 'head' : '0';
      await this.#settings.set('photos-on-now-racing', v);
      await this.#settings.remove('show-racer-photos');
    }
    return v;
  }
}
