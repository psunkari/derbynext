// HTML from tagged template literals. Interpolated values are escaped unless
// they are already Html, so pages can't inject markup by accident:
//
//   html`<div class="banner_title">${title}</div>`

export class Html {
  readonly #text: string;
  constructor(text: string) {
    this.#text = text;
  }
  toString(): string {
    return this.#text;
  }
}

/** Interpolation values: text is escaped; Html, arrays of either, and empty values are allowed. */
export type HtmlValue = Html | string | number | boolean | null | undefined | readonly HtmlValue[];

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };

/** Escapes text for HTML content or a quoted attribute (what PHP's htmlspecialchars with ENT_QUOTES does). */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

function render(value: HtmlValue): string {
  if (value instanceof Html) return value.toString();
  if (Array.isArray(value)) return value.map(render).join('');
  if (value === null || value === undefined || value === false) return '';
  return escapeHtml(String(value));
}

export function html(strings: TemplateStringsArray, ...values: HtmlValue[]): Html {
  let out = strings[0];
  values.forEach((v, i) => { out += render(v) + strings[i + 1]; });
  return new Html(out);
}

/** Markup that is trusted as is (fixed snippets, never user data). */
export function trusted(markup: string): Html {
  return new Html(markup);
}

/**
 * A value for an inline script, as a JavaScript literal. Slashes are escaped
 * (so "</script>" can't end the script) and non-ASCII is written as \uXXXX,
 * matching what DerbyNet's pages emit.
 */
export function jsLiteral(value: unknown): Html {
  return new Html(JSON.stringify(value)
    .replace(/\//g, '\\/')
    .replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
}
