// Lays out copies of a printable document on sheets of paper: as many per
// page as fit, evenly spaced and centered unless adjusted. nextTopLeft()
// gives where each copy goes, starting a new page when one fills up.

import type { PrintCanvas } from './canvas.ts';

export interface LayoutParameters {
  doc: { width: number; height: number };
  alloc: { width: number; height: number };
  margins: { left: number; top: number };
  gap: { h: number; v: number };
}

export class DocumentLayout {
  readonly #canvas: PrintCanvas;
  readonly #docWidth: number;
  readonly #docHeight: number;
  /** Each copy sits in a cell this size; the excess over the document's size is the gap between copies. */
  #allocWidth: number;
  #allocHeight: number;
  #leftMargin = 0;
  #topMargin = 0;
  #perPage: number;
  #perRow: number;
  #count = 0;

  constructor(canvas: PrintCanvas, docWidth: number, docHeight: number) {
    if (!(docWidth > 0) || !(docHeight > 0)) throw new Error('A printable needs a size');
    this.#canvas = canvas;
    this.#docWidth = docWidth;
    this.#docHeight = docHeight;
    this.#perRow = Math.floor(canvas.pageWidth / docWidth);
    this.#allocWidth = canvas.pageWidth / this.#perRow;
    const perColumn = Math.floor(canvas.pageHeight / docHeight);
    this.#allocHeight = canvas.pageHeight / perColumn;
    this.#perPage = this.#perRow * perColumn;
    this.#centerMargins();
  }

  #centerMargins(): void {
    const horizontalGap = this.#allocWidth - this.#docWidth;
    const printedWidth = this.#perRow * this.#allocWidth - horizontalGap;
    this.#leftMargin = (this.#canvas.pageWidth - printedWidth) / 2;
    const perColumn = this.#perPage / this.#perRow;
    const verticalGap = this.#allocHeight - this.#docHeight;
    const printedHeight = perColumn * this.#allocHeight - verticalGap;
    this.#topMargin = (this.#canvas.pageHeight - printedHeight) / 2;
  }

  setHorizontalGap(gap: number): void {
    this.#allocWidth = this.#docWidth + gap;
    this.#centerMargins();
  }

  setVerticalGap(gap: number): void {
    this.#allocHeight = this.#docHeight + gap;
    this.#centerMargins();
  }

  /** Fixes the left (and right) margin, spreading as many copies as fit across. */
  setLeftMargin(left: number): void {
    this.#leftMargin = left;
    const perColumn = this.#perPage / this.#perRow;
    const printableWidth = this.#canvas.pageWidth - 2 * left;
    this.#perRow = Math.floor(printableWidth / this.#docWidth);
    const gap = (printableWidth - this.#perRow * this.#docWidth) / (this.#perRow - 1);
    this.#allocWidth = this.#docWidth + gap;
    this.#perPage = this.#perRow * perColumn;
  }

  /** Fixes the top (and bottom) margin, spreading as many copies as fit down. */
  setTopMargin(top: number): void {
    this.#topMargin = top;
    const printableHeight = this.#canvas.pageHeight - 2 * top;
    const perColumn = Math.floor(printableHeight / this.#docHeight);
    const gap = (printableHeight - perColumn * this.#docHeight) / (perColumn - 1);
    this.#allocHeight = this.#docHeight + gap;
    this.#perPage = this.#perRow * perColumn;
  }

  /** For label sheets with exact measurements. */
  setRawParameters(topMargin: number, leftMargin: number, horizontalGap: number, verticalGap: number,
    perRow: number, perPage: number): void {
    this.#topMargin = topMargin;
    this.#leftMargin = leftMargin;
    this.#allocHeight = this.#docHeight + verticalGap;
    this.#allocWidth = this.#docWidth + horizontalGap;
    this.#perPage = perPage;
    this.#perRow = perRow;
  }

  parameters(): LayoutParameters {
    return {
      doc: { width: this.#docWidth, height: this.#docHeight },
      alloc: { width: this.#allocWidth, height: this.#allocHeight },
      margins: { left: this.#leftMargin, top: this.#topMargin },
      gap: { h: this.#allocWidth - this.#docWidth, v: this.#allocHeight - this.#docHeight },
    };
  }

  /** Where the next copy's top left corner goes, starting a page if needed. */
  nextTopLeft(): { x: number; y: number } {
    const onPage = this.#count % this.#perPage;
    ++this.#count;
    if (onPage === 0) {
      this.#canvas.addPage();
      this.#canvas.setMargins(0, 0, 0);
      this.#canvas.setAutoPageBreak(false);
    }
    const row = Math.floor(onPage / this.#perRow);
    const col = onPage % this.#perRow;
    return { x: this.#leftMargin + col * this.#allocWidth, y: this.#topMargin + row * this.#allocHeight };
  }
}
