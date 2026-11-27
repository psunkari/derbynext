// The part of PDFKit's API DerbyNext uses (PDFKit ships no types of its own).

declare module 'pdfkit' {
  import type { EventEmitter } from 'node:events';

  type Color = string | [number, number, number];

  export interface PDFGradient {
    stop(offset: number, color: Color, opacity?: number): PDFGradient;
  }

  export interface PDFImage {
    width: number;
    height: number;
  }

  interface TextOptions {
    lineBreak?: boolean;
    baseline?: 'alphabetic' | 'top' | 'bottom' | 'middle' | 'hanging' | 'ideographic';
  }

  interface DocumentOptions {
    autoFirstPage?: boolean;
    compress?: boolean;
    margin?: number;
    size?: [number, number];
    info?: Record<string, string | Date>;
  }

  class PDFDocument extends EventEmitter {
    constructor(options?: DocumentOptions);
    addPage(options?: { size?: [number, number]; margin?: number }): this;
    save(): this;
    restore(): this;
    transform(a: number, b: number, c: number, d: number, e: number, f: number): this;
    opacity(alpha: number): this;
    registerFont(name: string, src: Buffer): this;
    font(name: string): this;
    fontSize(size: number): this;
    fillColor(color: Color | PDFGradient): this;
    strokeColor(color: Color): this;
    lineWidth(width: number): this;
    lineCap(cap: 'butt' | 'round' | 'square'): this;
    text(text: string, x: number, y: number, options?: TextOptions): this;
    moveTo(x: number, y: number): this;
    lineTo(x: number, y: number): this;
    bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): this;
    closePath(): this;
    rect(x: number, y: number, w: number, h: number): this;
    fill(color?: Color | PDFGradient): this;
    stroke(color?: Color): this;
    fillAndStroke(fill?: Color, stroke?: Color): this;
    openImage(src: Buffer): PDFImage;
    image(src: PDFImage, x: number, y: number, options?: { width?: number; height?: number }): this;
    linearGradient(x1: number, y1: number, x2: number, y2: number): PDFGradient;
    end(): void;
  }

  export default PDFDocument;
}
