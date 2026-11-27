// What every printable document has: a name, the options a person can set
// on the print page (with their defaults), and a way to draw itself on a
// PrintCanvas. Racer and award documents draw one copy per racer or award,
// laid out several to a page; summary documents draw once.

import type { TypedDb } from '../db/typed-db.ts';
import type { Settings } from '../db/settings.ts';
import { PrintCanvas } from './canvas.ts';
import type { Orientation, PageSize } from './canvas.ts';
import { DocumentLayout } from './layout.ts';
import type { ImageSource, Surface } from './surface.ts';

export type OptionType = 'bool' | 'string' | 'int' | 'radio' | 'emblems';

export interface OptionSpec {
  type: OptionType;
  desc: string;
  default?: unknown;
  /** For radio options */
  values?: { value: string; desc: string }[];
}

export type OptionSpecs = Record<string, OptionSpec>;

/** What documents may look up while drawing. */
export interface PrintContext {
  db: TypedDb;
  settings: Settings;
  /** The time zone "today" is in. */
  timezone: string;
  /** Pictures that come with DerbyNext, by path under website/print/docs. */
  docImage(path: string): ImageSource;
  /** image_file_path(): a picture by name from the race's imagery or the image set, if any. */
  imageFile(stem: string): ImageSource | undefined;
  /** A photo's file, if it's in the race's photo folders; '' otherwise. */
  /** A photo to draw: its file (locally), or (hosted) the picture loaded by loadPhotos; '' if it isn't a race photo. */
  photoPath(path: string): string | ImageSource;
  /** Hosted: loads these photos from the race's media for photoPath (one racer's at a time). */
  loadPhotos(paths: string[]): Promise<void>;
  /**
   * A racer's family code for the sign-up page, and the full link to it
   * when the club has fixed the server's address (config-url); otherwise
   * the address isn't known until race day, so there's no link.
   */
  familyLink(racerid: number): Promise<{ code: string; url: string | null }>;
}

/** The most walk-in blanks (in all) or skipped labels a request may ask for. */
export const MAX_BLANKS = 500;

export abstract class PrintableDocument<Subject> {
  protected readonly ctx: PrintContext;
  protected readonly surface: Surface;
  protected options: Record<string, unknown> = {};
  #canvas: PrintCanvas | undefined;
  #layout: DocumentLayout | undefined;

  constructor(ctx: PrintContext, surface: Surface) {
    this.ctx = ctx;
    this.surface = surface;
  }

  abstract readonly name: string;
  abstract availableOptions(): OptionSpecs;
  /** Sets up the page size and layout; options are set by then. */
  abstract start(): void;
  abstract drawOneAt(x: number, y: number, subject: Subject): void | Promise<void>;

  setOptions(options: Record<string, unknown>): void {
    this.options = options;
  }

  /** The option's value as given, or its default (a null value counts as not given). */
  option(key: string): unknown {
    const given = this.options[key];
    return given !== undefined && given !== null ? given : this.availableOptions()[key]?.default ?? null;
  }

  /**
   * A text option, ready to print. (DerbyNet printed these as their UTF-8
   * bytes, garbling any accented letters.)
   */
  protected textOption(key: string): string {
    const v = this.option(key);
    return v === null || v === false ? '' : v === true ? '1' : String(v);
  }

  /** use_groups(): whether there's more than one group. */
  protected async useGroups(): Promise<boolean> {
    return Number(await this.ctx.db.value<number>('SELECT COUNT(*) AS n FROM Classes') ?? 0) > 1;
  }

  protected get pdf(): PrintCanvas {
    if (!this.#canvas) throw new Error('The document has not been started');
    return this.#canvas;
  }

  protected get layout(): DocumentLayout {
    if (!this.#layout) throw new Error('The document has no layout');
    return this.#layout;
  }

  protected initializePdf(orientation: Orientation, size: PageSize): void {
    this.#canvas = new PrintCanvas(this.surface, orientation, size);
  }

  protected initializeLayout(docWidth: number, docHeight: number): void {
    this.#layout = new DocumentLayout(this.pdf, docWidth, docHeight);
  }

  /** Draws one copy in the next spot on the page. */
  async drawOne(subject: Subject): Promise<void> {
    const { x, y } = this.layout.nextTopLeft();
    await this.drawOneAt(x, y, subject);
  }

  /** The image file's picture, for documents that draw photos. */
  protected image(ref: string | ImageSource, x: number, y: number, w = 0, h = 0): void {
    this.pdf.image(typeof ref === 'string' ? this.ctx.photoPath(ref) : ref, x, y, w, h);
  }

  finish(): Promise<Buffer> {
    return this.pdf.finish();
  }
}

/** A document drawn once, not per racer or award. */
export abstract class SummaryDocument extends PrintableDocument<void> {
  abstract draw(): void | Promise<void>;
  async drawOneAt(): Promise<void> {
    await this.draw();
  }
}

/** PHP's truthiness, for option values from the print page's JSON. */
export function truthy(v: unknown): boolean {
  return !(v === false || v === null || v === undefined || v === 0 || v === '' || v === '0'
    || (Array.isArray(v) && v.length === 0));
}
