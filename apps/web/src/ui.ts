// Shared helpers for DerbyNext's pages: the race API, building elements,
// dialogs and messages.

import type { ActionName, QueryName } from '../../server/src/calls/catalog.ts';

export class ApiError extends Error {
  code: string;
  status: number;
  data: Record<string, unknown>;
  constructor(message: string, code: string, status: number, data: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.status = status;
    this.data = data;
  }
}

export type ApiValue = string | number | boolean | null | undefined | ApiValue[] | { [key: string]: ApiValue };
export type ApiResult = Record<string, unknown> & { ok?: boolean };

async function readReply(res: Response): Promise<ApiResult> {
  const data = (await res.json().catch(() => ({ ok: false, message: `${res.status} ${res.statusText}` }))) as ApiResult;
  if (!res.ok || data.ok === false) {
    const message = typeof data.message === 'string' ? data.message
      : typeof data.error === 'string' ? data.error : `${res.status} ${res.statusText}`;
    const code = typeof data.code === 'string' ? data.code : typeof data.error === 'string' ? data.error : 'failure';
    throw new ApiError(message, code, res.status, data);
  }
  return data;
}

/** Calls with their own handlers, outside calls/catalog.ts. */
type HandledAction = 'setup.nodata' | 'snapshot.put' | 'timer-message';
export type KnownAction = ActionName | HandledAction;

/** Runs one of the race's actions by name (act() in calls.ts also checks what's sent and returned). */
export async function action(name: KnownAction, values: Record<string, ApiValue> | FormData = {}): Promise<ApiResult> {
  let init: RequestInit;
  if (values instanceof FormData) {
    values.set('action', name);
    init = { method: 'POST', body: values };
  } else {
    init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(values) };
  }
  return readReply(await fetch(`api/actions/${encodeURIComponent(name)}`, init));
}

/** Asks one of the race's queries by name (ask() in calls.ts also checks what's sent and returned). */
export async function query(name: QueryName | 'snapshot.get', params: Record<string, string | number | undefined> = {}): Promise<ApiResult> {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) search.set(k, String(v));
  const qs = search.toString();
  return readReply(await fetch(`api/queries/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`));
}

export async function getJson<T = ApiResult>(url: string): Promise<T> {
  return (await readReply(await fetch(url))) as T;
}

export async function postJson<T = ApiResult>(url: string, body: unknown): Promise<T> {
  return (await readReply(await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))) as T;
}

type Child = Node | string | number | null | undefined | false | Child[];
type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;

type TagOnly<S extends string> = S extends `${infer T}#${string}` ? T : S;
/** The tag in an element spec: "button#id.cls" -> "button". */
type TagOf<S extends string> = S extends `${infer A}.${string}` ? TagOnly<A> : TagOnly<S>;
type ElementOf<S extends string> = TagOf<S> extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[TagOf<S>] : HTMLElement;

/** h('button#go.dn-btn', {onclick}, 'Go'): an element with id, classes, attributes, listeners and children. */
export function h<S extends string>(spec: S, attrs: Attrs | null = null, ...children: Child[]): ElementOf<S> {
  const [tagAndId, ...classes] = spec.split('.');
  const [tag, id] = tagAndId!.split('#');
  const el = document.createElement(tag!) as ElementOf<S>;
  if (id) el.id = id;
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (typeof v === 'function') el.addEventListener(k.replace(/^on/, ''), v);
    else if (k === 'class') el.className = [el.className, String(v)].filter(Boolean).join(' ');
    else if (k === 'value' && 'value' in el) (el as HTMLInputElement).value = String(v);
    else if (k === 'checked' && 'checked' in el) (el as HTMLInputElement).checked = Boolean(v);
    else if (k === 'text') el.textContent = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

export function append(parent: Node, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(parent, c);
    else parent.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

export function clear(el: Element, ...children: Child[]): void {
  el.replaceChildren();
  append(el, children);
}

export interface Undo {
  run: () => Promise<unknown>;
  /** Said after undoing, e.g. "Check-in taken back". */
  done?: string;
}

/** A short message; with `undo`, it stays a little longer with an Undo button. */
export function toast(message: string, kind: 'ok' | 'warn' | 'err' = 'ok', undo?: Undo): void {
  const box = document.getElementById('dn-toasts');
  if (!box) return;
  const el = h('div.dn-toast', null, h(`span.dn-dot.${kind}`), h('span', null, message));
  if (undo) {
    const btn = h('button.dn-toast-undo', { type: 'button' }, 'Undo') as HTMLButtonElement;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await undo.run();
        el.remove();
        toast(undo.done ?? 'Undone');
      } catch (err) {
        el.remove();
        failed(err);
      }
    });
    el.appendChild(btn);
  }
  box.appendChild(el);
  setTimeout(() => el.remove(), undo ? 10000 : kind === 'ok' ? 3000 : 6000);
}

/** Shows what went wrong with an action. */
export function failed(err: unknown): void {
  toast(err instanceof Error ? err.message : String(err), 'err');
}

/** Runs an action from a button, disabling it meanwhile and reporting failure. */
export async function busy<T>(button: HTMLButtonElement | null, work: () => Promise<T>): Promise<T | undefined> {
  if (button) button.disabled = true;
  try {
    return await work();
  } catch (err) {
    failed(err);
    return undefined;
  } finally {
    if (button) button.disabled = false;
  }
}

export interface DialogOptions {
  title: string;
  body: Child;
  /** The main button; return false to keep the dialog open. */
  ok?: { label: string; danger?: boolean; run: () => Promise<boolean | undefined | void> | boolean | undefined | void };
  cancel?: string;
  wide?: boolean;
}

/** A modal dialog; resolves true when the main button finished, false when cancelled. */
export function dialog(opts: DialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const error = h('div.dn-dialog-error');
    error.hidden = true;
    const okBtn = opts.ok
      ? h(`button.dn-btn.${opts.ok.danger ? 'dn-btn-danger' : 'dn-btn-primary'}`, { type: 'submit' }, opts.ok.label)
      : null;
    const cancelBtn = h('button.dn-btn', { type: 'button' }, opts.cancel ?? (opts.ok ? 'Cancel' : 'Close'));
    const form = h('form.dn-dialog-inner', { method: 'dialog' },
      h('header', null, h('h2', null, opts.title)),
      h('div.dn-dialog-body', null, opts.body),
      error,
      h('footer', null, cancelBtn, okBtn));
    const dlg = h(`dialog.dn-dialog${opts.wide ? '.wide' : ''}`, null, form);
    let result = false;
    const close = () => dlg.close();
    cancelBtn.addEventListener('click', close);
    dlg.addEventListener('close', () => {
      dlg.remove();
      resolve(result);
    });
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!opts.ok) return close();
      okBtn!.disabled = true;
      error.hidden = true;
      try {
        const keep = await opts.ok.run();
        if (keep === false) return;
        result = true;
        close();
      } catch (err) {
        error.textContent = err instanceof Error ? err.message : String(err);
        error.hidden = false;
      } finally {
        okBtn!.disabled = false;
      }
    });
    document.body.appendChild(dlg);
    dlg.showModal();
    const first = form.querySelector<HTMLElement>('.dn-dialog-body input, .dn-dialog-body select, .dn-dialog-body textarea');
    first?.focus();
  });
}

export function confirmDialog(title: string, message: Child, label = 'OK', danger = false): Promise<boolean> {
  return dialog({ title, body: typeof message === 'string' ? h('p', null, message) : message, ok: { label, danger, run: () => {} } });
}

/** A labelled form field. */
export function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return h('label.dn-field', null, h('span', null, label), control, hint ? h('small', null, hint) : null);
}

export function input(attrs: Attrs = {}): HTMLInputElement {
  return h('input.dn-input', { type: 'text', ...attrs });
}

export function select(options: [string, string][], value?: string, attrs: Attrs = {}): HTMLSelectElement {
  const el = h('select.dn-select', attrs, options.map(([v, label]) => h('option', { value: v }, label)));
  if (value !== undefined) el.value = value;
  return el;
}

export function checkbox(label: string, checked: boolean, attrs: Attrs = {}): { label: HTMLLabelElement; box: HTMLInputElement } {
  const box = h('input', { type: 'checkbox', checked, ...attrs });
  return { label: h('label.dn-check', null, box, h('span', null, label)), box };
}

/** Calls back when the race changes (another page or the timer did something). */
export function onRaceChange(callback: (action: string) => void, delayMs = 300): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  window.addEventListener('dn:change', (ev) => {
    const name = (ev as CustomEvent<string>).detail;
    clearTimeout(timer);
    timer = setTimeout(() => callback(name), delayMs);
  });
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

/**
 * Lets the user drag a list's items (by their .dn-drag handle) into a new
 * order; calls back with the items in their new order after a drop.
 */
export function makeSortable(list: HTMLElement, onReorder: (items: HTMLElement[]) => void): void {
  list.addEventListener('pointerdown', (down) => {
    const handle = (down.target as HTMLElement).closest('.dn-drag');
    if (!handle || !list.contains(handle)) return;
    const item = handle.closest<HTMLElement>('[data-sort-id]');
    if (!item || item.parentElement !== list) return;
    down.preventDefault();
    const items = () => [...list.querySelectorAll<HTMLElement>(':scope > [data-sort-id]')];
    const start = items().indexOf(item);
    item.classList.add('dragging');
    let target: HTMLElement | null = null;
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientY - down.clientY) < 4) return;
      moved = true;
      target?.classList.remove('drop-before');
      target = null;
      for (const other of items()) {
        const box = other.getBoundingClientRect();
        if (ev.clientY < box.top + box.height / 2) {
          target = other;
          break;
        }
      }
      if (target === item) target = null;
      target?.classList.add('drop-before');
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      item.classList.remove('dragging');
      target?.classList.remove('drop-before');
      if (!moved) return;
      if (target) list.insertBefore(item, target);
      else list.appendChild(item);
      if (items().indexOf(item) !== start) onReorder(items());
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}
