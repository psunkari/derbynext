// Racer Photos and Car Photos (/photos): upload pictures, give them to racers,
// and crop or rotate them. Photos not given to anyone wait in the
// "Unassigned" tray; drag one onto a racer (or tap it, then tap the racer).
// Picture files dropped anywhere are uploaded; dropped on a racer, they're
// theirs. All image work happens here in the browser (photo-work.ts).

import type { CropRect, Repo } from './photo-work.ts';
import { cropPhoto, photoUrl, rotatePhoto, uploadPhoto } from './photo-work.ts';
import type { LibraryRacer, PhotoLibrary } from './types.ts';

const PHOTO_TYPE = 'application/x-derbynext-photo';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string | number | null): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

const hasFiles = (ev: DragEvent): boolean => Boolean(ev.dataTransfer?.types.includes('Files'));

export function initPhotosPage(showToast: (msg: string) => void = () => {}): void {
  const root = document.getElementById('dn-photos-root');
  if (!root) return;
  const repo: Repo = root.dataset['repo'] === 'car' ? 'car' : 'head';
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const grid = $<HTMLElement>('dn-photos-grid');
  const tray = $<HTMLElement>('dn-photos-tray');
  const trayCount = $<HTMLElement>('dn-photos-tray-count');
  const trouble = $<HTMLElement>('dn-photos-trouble');
  const uploads = $<HTMLElement>('dn-photos-uploads');
  const progress = $<HTMLElement>('dn-photos-progress');
  const search = $<HTMLInputElement>('dn-photos-search');
  const show = $<HTMLSelectElement>('dn-photos-show');
  const sort = $<HTMLSelectElement>('dn-photos-sort');
  const fileInput = $<HTMLInputElement>('dn-photos-file');
  const oneFileInput = $<HTMLInputElement>('dn-photos-file-one');
  const picking = $<HTMLElement>('dn-photos-picking');
  const dropOverlay = $<HTMLElement>('dn-photos-drop');

  let lib: PhotoLibrary | null = null;
  /** A photo tapped in the tray, waiting for a racer to be tapped */
  let picked: string | null = null;
  /** The racer an "Add photo" file choice is for */
  let addFor: number | null = null;

  /** Changes only when this page edits a photo, so pictures aren't fetched again on every refresh */
  let breaker = Date.now();
  const thumb = (name: string) => photoUrl(repo, '200x200', name, breaker);
  /** A drag in progress: redrawing would cancel it, so wait */
  let dragging = false;
  let pendingRender = false;
  /** The library last drawn, to skip redrawing when nothing changed */
  let drawn = '';
  document.addEventListener('dragstart', () => { dragging = true; });
  document.addEventListener('dragend', () => {
    dragging = false;
    if (pendingRender) render();
  });

  // ---------- talking to the server ----------
  const load = async (): Promise<void> => {
    try {
      const res = await fetch(`api/photos?repo=${repo}`);
      if (!res.ok) return;
      lib = (await res.json()) as PhotoLibrary;
      render();
    } catch {
      // try again on the next change
    }
  };

  const post = async (path: string, body: Record<string, unknown>, done?: string): Promise<boolean> => {
    try {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo, ...body }),
      });
      const data = (await res.json().catch(() => ({}))) as PhotoLibrary & { message?: string };
      if (!res.ok) {
        showToast(data.message ?? 'That didn’t work.');
        return false;
      }
      lib = data;
      render();
      if (done) showToast(done);
      return true;
    } catch {
      showToast('Network error.');
      return false;
    }
  };

  const assign = (racerid: number, photo: string | null) => {
    const racer = lib?.racers.find((r) => r.racerid === racerid);
    return post('api/photos/assign', { racerid, photo },
      photo ? `Photo given to ${racer?.name ?? 'racer'}` : `Photo taken away from ${racer?.name ?? 'racer'}`);
  };

  const upload = async (files: File[], racerid?: number): Promise<void> => {
    const pictures = files.filter((f) => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name));
    if (pictures.length === 0) {
      showToast('Those aren’t pictures.');
      return;
    }
    uploads.hidden = false;
    let ok = 0;
    for (const file of pictures) {
      const row = el('div', 'row');
      const status = el('span', '', 'Uploading…');
      row.append(el('span', 'dn-mono', file.name), status);
      uploads.appendChild(row);
      try {
        await uploadPhoto(repo, file, pictures.length === 1 ? racerid : undefined);
        status.textContent = 'Done';
        ++ok;
        setTimeout(() => row.remove(), 2500);
      } catch (err) {
        row.classList.add('error');
        status.textContent = (err as Error).message;
        setTimeout(() => row.remove(), 10000);
      }
      void load();
    }
    setTimeout(() => { if (!uploads.children.length) uploads.hidden = true; }, 2600);
    if (ok) showToast(ok === 1 ? 'Photo uploaded' : `${ok} photos uploaded`);
  };

  // ---------- tap a photo, then tap a racer ----------
  const pick = (name: string | null) => {
    picked = name;
    root.classList.toggle('picking', name !== null);
    picking.hidden = name === null;
    if (name) picking.querySelector('img')!.src = thumb(name);
    for (const t of tray.querySelectorAll<HTMLElement>('.dn-photo-thumb')) {
      t.classList.toggle('picked', t.dataset['photo'] === name);
    }
  };
  $<HTMLButtonElement>('dn-photos-picking-cancel').addEventListener('click', () => pick(null));
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && picked) pick(null); });

  // ---------- drawing ----------
  const trayThumb = (name: string): HTMLElement => {
    const t = el('div', 'dn-photo-thumb');
    t.dataset['photo'] = name;
    t.draggable = true;
    t.tabIndex = 0;
    t.title = name;
    const img = el('img');
    img.src = thumb(name);
    img.alt = name;
    img.loading = 'lazy';
    const edit = el('button', 'dn-photo-edit', 'Edit');
    edit.type = 'button';
    edit.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openEditor(name);
    });
    t.append(img, edit);
    t.addEventListener('click', () => pick(picked === name ? null : name));
    t.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') pick(picked === name ? null : name); });
    t.addEventListener('dragstart', (ev) => {
      ev.dataTransfer?.setData(PHOTO_TYPE, name);
      ev.dataTransfer?.setData('text/plain', name);
      if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'copyMove';
    });
    return t;
  };

  const racerCard = (r: LibraryRacer): HTMLElement => {
    const card = el('div', 'dn-racer-photo');
    card.dataset['racerid'] = String(r.racerid);
    const slot = el('div', `dn-photo-slot${r.photo ? ' has-photo' : ''}${r.lost ? ' lost' : ''}`);
    if (r.photo && !r.lost) {
      const img = el('img');
      img.src = thumb(r.photo);
      img.alt = r.name;
      img.loading = 'lazy';
      img.draggable = true;
      img.addEventListener('dragstart', (ev) => ev.dataTransfer?.setData(PHOTO_TYPE, r.photo!));
      slot.appendChild(img);
      slot.title = 'Edit this photo';
      slot.addEventListener('click', () => { if (!picked) openEditor(r.photo!, r); });
    } else {
      slot.textContent = r.lost ? `Photo ${r.photo} is missing` : (repo === 'car' ? 'No car photo' : 'No photo');
    }
    const who = el('div', 'who');
    who.append(el('span', 'car', r.carnumber ?? ''), el('span', 'name', r.name));
    const sub = el('div', 'sub', [r.className, r.carname].filter(Boolean).join(' · '));
    card.append(slot, who, sub);
    if (!r.photo || r.lost) {
      const add = el('button', 'dn-btn add', 'Add photo');
      add.type = 'button';
      add.addEventListener('click', (ev) => {
        ev.stopPropagation();
        addFor = r.racerid;
        oneFileInput.value = '';
        oneFileInput.click();
      });
      card.appendChild(add);
    }

    // Tap after picking a photo; drop a photo or picture files
    card.addEventListener('click', () => {
      if (!picked) return;
      const name = picked;
      pick(null);
      void assign(r.racerid, name);
    });
    card.addEventListener('dragover', (ev) => {
      if (!ev.dataTransfer || (!ev.dataTransfer.types.includes(PHOTO_TYPE) && !hasFiles(ev))) return;
      ev.preventDefault();
      ev.stopPropagation();
      dropOverlay.hidden = true;
      card.classList.add('drop-ok');
    });
    card.addEventListener('dragleave', () => card.classList.remove('drop-ok'));
    card.addEventListener('drop', (ev) => {
      card.classList.remove('drop-ok');
      if (!ev.dataTransfer) return;
      ev.preventDefault();
      ev.stopPropagation();
      dropOverlay.hidden = true;
      const name = ev.dataTransfer.getData(PHOTO_TYPE);
      if (name) void assign(r.racerid, name);
      else if (ev.dataTransfer.files.length) void upload([...ev.dataTransfer.files].slice(0, 1), r.racerid);
    });
    return card;
  };

  function render(): void {
    if (!lib) return;
    if (dragging) {
      pendingRender = true;
      return;
    }
    pendingRender = false;
    const snapshot = JSON.stringify({ ...lib, cacheBreaker: 0, breaker, q: search.value, s: show.value, o: sort.value });
    if (snapshot === drawn) return;
    drawn = snapshot;
    trouble.hidden = lib.trouble === null;
    trouble.textContent = lib.trouble ? `${lib.trouble} Photos can’t be uploaded until it’s fixed.` : '';
    const groupOption = sort.querySelector('option[value="group"]');
    if (groupOption) groupOption.textContent = `By ${lib.groupLabel.toLowerCase()}`;

    const unassigned = lib.photos.filter((p) => p.assignedTo.length === 0);
    trayCount.textContent = String(unassigned.length);
    tray.replaceChildren(...(unassigned.length
      ? unassigned.map((p) => trayThumb(p.name))
      : [el('div', 'dn-photos-empty', lib.photos.length ? 'Every photo has been given out.' : 'No photos yet. Upload some!')]));
    if (picked && !unassigned.some((p) => p.name === picked)) pick(null);
    else if (picked) pick(picked);

    const q = search.value.trim().toLowerCase();
    const racers = lib.racers
      .filter((r) => show.value === 'missing' ? !r.photo || r.lost : show.value === 'done' ? Boolean(r.photo) && !r.lost : true)
      .filter((r) => !q || r.name.toLowerCase().includes(q) || String(r.carnumber ?? '').includes(q)
        || r.carname.toLowerCase().includes(q))
      .sort((a, b) => {
        if (sort.value === 'car') return Number(a.carnumber ?? 0) - Number(b.carnumber ?? 0) || a.name.localeCompare(b.name);
        if (sort.value === 'group') return a.className.localeCompare(b.className) || a.name.localeCompare(b.name);
        return 0;  // the server sends them by name
      });
    grid.replaceChildren(...(racers.length
      ? racers.map(racerCard)
      : [el('div', 'dn-photos-empty', lib.racers.length ? 'Nobody matches.' : 'No racers registered yet.')]));
    const done = lib.racers.filter((r) => r.photo && !r.lost).length;
    progress.textContent = `${done} of ${lib.racers.length} have a photo`;
  }

  // ---------- uploading ----------
  $<HTMLButtonElement>('dn-photos-upload-btn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.length) void upload([...fileInput.files]);
    fileInput.value = '';
  });
  oneFileInput.addEventListener('change', () => {
    const racerid = addFor ?? undefined;
    addFor = null;
    if (oneFileInput.files?.length) void upload([oneFileInput.files[0]!], racerid);
  });
  let dragDepth = 0;
  document.addEventListener('dragenter', (ev) => {
    if (!hasFiles(ev)) return;
    ++dragDepth;
    dropOverlay.hidden = false;
  });
  document.addEventListener('dragleave', (ev) => {
    if (!hasFiles(ev)) return;
    if (--dragDepth <= 0) {
      dragDepth = 0;
      dropOverlay.hidden = true;
    }
  });
  document.addEventListener('dragover', (ev) => { if (hasFiles(ev)) ev.preventDefault(); });
  document.addEventListener('drop', (ev) => {
    dragDepth = 0;
    dropOverlay.hidden = true;
    if (!hasFiles(ev) || !ev.dataTransfer) return;
    ev.preventDefault();
    void upload([...ev.dataTransfer.files]);
  });
  // A photo dragged back from a racer onto the tray: take it away
  tray.addEventListener('dragover', (ev) => {
    if (ev.dataTransfer?.types.includes(PHOTO_TYPE)) ev.preventDefault();
  });
  tray.addEventListener('drop', (ev) => {
    const name = ev.dataTransfer?.getData(PHOTO_TYPE);
    if (!name || !lib) return;
    ev.preventDefault();
    const owner = lib.racers.find((r) => r.photo === name);
    if (owner) void assign(owner.racerid, null);
  });

  for (const control of [search, show, sort]) control.addEventListener('input', render);

  // ---------- the editor: crop, rotate, delete ----------
  const dialog = $<HTMLDialogElement>('dn-photo-editor');
  const stage = $<HTMLElement>('dn-photo-editor-stage');
  const image = $<HTMLImageElement>('dn-photo-editor-img');
  const cropBox = $<HTMLElement>('dn-photo-editor-crop');
  const cropBtn = dialog.querySelector<HTMLButtonElement>('[data-edit="crop"]')!;
  const unassignBtn = dialog.querySelector<HTMLButtonElement>('[data-edit="unassign"]')!;
  let editing: { name: string; racer?: LibraryRacer } | null = null;
  /** The crop, as fractions of the picture */
  let rect: CropRect | null = null;

  const drawCrop = () => {
    cropBox.hidden = rect === null;
    cropBtn.disabled = rect === null;
    if (!rect) return;
    const w = image.clientWidth;
    const h = image.clientHeight;
    Object.assign(cropBox.style, {
      left: `${rect.x * w}px`, top: `${rect.y * h}px`, width: `${rect.width * w}px`, height: `${rect.height * h}px`,
    });
  };

  const showImage = (breaker: number) => {
    rect = null;
    drawCrop();
    image.src = photoUrl(repo, 'work', editing!.name, breaker);
  };

  function openEditor(name: string, racer?: LibraryRacer): void {
    pick(null);
    const owner = racer ?? lib?.racers.find((r) => r.photo === name);
    editing = { name, racer: owner };
    $<HTMLElement>('dn-photo-editor-name').textContent = name;
    $<HTMLElement>('dn-photo-editor-who').textContent = owner ? owner.name : 'Not given to anyone';
    unassignBtn.hidden = !owner;
    showImage(Date.now());
    dialog.showModal();
  }
  image.addEventListener('load', drawCrop);
  window.addEventListener('resize', drawCrop);

  // Drag to draw a crop; drag inside it to move it; drag a corner to resize
  let gesture: { kind: 'new' | 'move' | string; x0: number; y0: number; start: CropRect | null } | null = null;
  const at = (ev: PointerEvent) => {
    const b = image.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (ev.clientX - b.left) / b.width)), y: Math.min(1, Math.max(0, (ev.clientY - b.top) / b.height)) };
  };
  stage.addEventListener('pointerdown', (ev) => {
    const p = at(ev);
    const handle = (ev.target as HTMLElement).dataset['h'];
    const kind = handle ?? (ev.target === cropBox ? 'move' : 'new');
    gesture = { kind, x0: p.x, y0: p.y, start: rect ? { ...rect } : null };
    stage.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });
  stage.addEventListener('pointermove', (ev) => {
    if (!gesture) return;
    const p = at(ev);
    const s = gesture.start;
    if (gesture.kind === 'new') {
      rect = { x: Math.min(p.x, gesture.x0), y: Math.min(p.y, gesture.y0), width: Math.abs(p.x - gesture.x0), height: Math.abs(p.y - gesture.y0) };
    } else if (gesture.kind === 'move' && s) {
      rect = {
        ...s,
        x: Math.min(1 - s.width, Math.max(0, s.x + p.x - gesture.x0)),
        y: Math.min(1 - s.height, Math.max(0, s.y + p.y - gesture.y0)),
      };
    } else if (s) {
      // A corner: the opposite corner stays put
      const left = gesture.kind.includes('w') ? p.x : s.x;
      const right = gesture.kind.includes('e') ? p.x : s.x + s.width;
      const top = gesture.kind.includes('n') ? p.y : s.y;
      const bottom = gesture.kind.includes('s') ? p.y : s.y + s.height;
      rect = { x: Math.min(left, right), y: Math.min(top, bottom), width: Math.abs(right - left), height: Math.abs(bottom - top) };
    }
    drawCrop();
  });
  stage.addEventListener('pointerup', () => {
    gesture = null;
    if (rect && (rect.width < 0.02 || rect.height < 0.02)) rect = null;
    drawCrop();
  });

  const busy = async (work: () => Promise<number | void>, done: string) => {
    if (!editing) return;
    stage.classList.add('busy');
    for (const b of dialog.querySelectorAll('button')) b.disabled = true;
    try {
      const newBreaker = await work();
      showToast(done);
      if (typeof newBreaker === 'number') {
        breaker = newBreaker;
        showImage(newBreaker);
      }
      await load();
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      stage.classList.remove('busy');
      for (const b of dialog.querySelectorAll('button')) b.disabled = false;
      drawCrop();
    }
  };

  dialog.addEventListener('click', (ev) => {
    const what = (ev.target as HTMLElement).closest<HTMLElement>('[data-edit]')?.dataset['edit'];
    if (!what || !editing) return;
    const name = editing.name;
    if (what === 'rotate-left') void busy(() => rotatePhoto(repo, name, 90), 'Rotated');
    else if (what === 'rotate-right') void busy(() => rotatePhoto(repo, name, -90), 'Rotated');
    else if (what === 'square') {
      // The biggest square in the middle, by the picture's shape
      const w = image.naturalWidth;
      const h = image.naturalHeight;
      const side = Math.min(w, h);
      rect = { x: (w - side) / 2 / w, y: (h - side) / 2 / h, width: side / w, height: side / h };
      drawCrop();
    } else if (what === 'crop' && rect) {
      const r = rect;
      void busy(() => cropPhoto(repo, name, r), 'Cropped');
    } else if (what === 'unassign' && editing.racer) {
      const racer = editing.racer;
      void assign(racer.racerid, null).then((ok) => { if (ok) dialog.close(); });
    } else if (what === 'delete') {
      if (!confirm(`Delete ${name}? It can’t be undone.`)) return;
      void post('api/photos/delete', { photo: name }, 'Photo deleted').then((ok) => { if (ok) dialog.close(); });
    }
  });

  // Other people's changes (another phone uploading, say)
  window.addEventListener('dn:state', () => void load());
  void load();
}
