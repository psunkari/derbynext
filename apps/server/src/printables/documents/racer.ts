// Documents with one copy per racer (or per walk-in car number).

import { PrintableDocument } from '../document.ts';

export interface Racer {
  /** 0 for a walk-in's blank */
  racerid: number;
  carnumber: number;
  firstname: string;
  lastname: string;
  carname: string;
  classid: number;
  class: string;
  rankid: number;
  rank: string;
  partitionid: number;
  /** Photo files as the database names them (a smaller copy when there is one), or '' */
  imagefile: string;
  carphoto: string;
  imagefileFullrez: string;
  carphotoFullrez: string;
  note: string | null;
  /** What the barcode says */
  barcode: string;
}

export abstract class RacerDocument extends PrintableDocument<Racer> {}
