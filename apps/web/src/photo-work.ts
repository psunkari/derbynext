// Image work for photos, done in the browser: cropping, rotating and making
// scaled copies on a canvas, then sending the results to the server
// (/api/photos/edit), which only stores files. The server's replies list the
// scaled versions still missing ("renders"); makeRenders makes and sends them.

export type Repo = 'head' | 'car';

export interface RenderToMake {
  label: string;
  max_width: number;
  max_height: number;
  from: string;
}

/** A picture in the repository, as a render: "original", "cropped", "work", "200x200"... */
export function photoUrl(repo: Repo, render: string, name: string, breaker: number | string = Date.now()): string {
  return `photo/${repo}/file/${render}/${encodeURIComponent(name)}/${breaker}`;
}

export function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Could not load ${url}`));
    img.src = url;
  });
}

/** Canvas writes png and jpeg; a gif is kept as png data under its name (browsers go by the data). */
function outputType(name: string): string {
  return /\.jpe?g$/i.test(name) ? 'image/jpeg' : 'image/png';
}

export function canvasOf(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

export function toBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not encode the picture'))), type, 0.9);
  });
}

/** The size a picture takes scaled to fit maxW x maxH (0 means no limit that way), keeping its shape. */
export function fit(width: number, height: number, maxW: number, maxH: number): { width: number; height: number } {
  if (maxH === 0 || (maxW > 0 && width / height > maxW / maxH)) {
    return { width: maxW, height: Math.max(1, Math.floor(height * maxW / width)) };
  }
  return { width: Math.max(1, Math.floor(width * maxH / height)), height: maxH };
}

async function postEdit(repo: Repo, name: string, render: string, blob: Blob): Promise<{ renders: RenderToMake[]; cacheBreaker: number }> {
  const form = new FormData();
  form.append('repo', repo);
  form.append('name', name);
  form.append('render', render);
  form.append('image', blob, name);
  const res = await fetch('api/photos/edit', { method: 'POST', body: form });
  const data = (await res.json().catch(() => ({}))) as { renders?: RenderToMake[]; cacheBreaker?: number; message?: string };
  if (!res.ok) throw new Error(data.message ?? 'Saving the picture failed');
  return { renders: data.renders ?? [], cacheBreaker: data.cacheBreaker ?? Date.now() };
}

/** Makes and sends each missing scaled version, one at a time. */
export async function makeRenders(repo: Repo, name: string, renders: RenderToMake[], breaker: number | string = Date.now()): Promise<void> {
  for (const r of renders) {
    const img = await loadImage(photoUrl(repo, r.from, name, breaker));
    const size = fit(img.naturalWidth, img.naturalHeight, r.max_width, r.max_height);
    const canvas = canvasOf(size.width, size.height);
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, size.width, size.height);
    await postEdit(repo, name, r.label, await toBlob(canvas, outputType(name)));
  }
}

export interface CropRect { x: number; y: number; width: number; height: number }

/** Crops the original photo; rect is a fraction (0-1) of the picture each way. */
export async function cropPhoto(repo: Repo, name: string, rect: CropRect): Promise<number> {
  const img = await loadImage(photoUrl(repo, 'original', name));
  const W = img.naturalWidth;
  const H = img.naturalHeight;
  const x = Math.max(0, Math.round(rect.x * W));
  const y = Math.max(0, Math.round(rect.y * H));
  const w = Math.min(W - x, Math.round(rect.width * W));
  const h = Math.min(H - y, Math.round(rect.height * H));
  if (w <= 0 || h <= 0) throw new Error('Nothing to crop');
  const canvas = canvasOf(w, h);
  canvas.getContext('2d')!.drawImage(img, x, y, w, h, 0, 0, w, h);
  const result = await postEdit(repo, name, 'cropped', await toBlob(canvas, outputType(name)));
  await makeRenders(repo, name, result.renders, result.cacheBreaker);
  return result.cacheBreaker;
}

/** Rotates the original photo a quarter turn (degrees counter-clockwise: 90, -90 or 180). */
export async function rotatePhoto(repo: Repo, name: string, angle: number): Promise<number> {
  const img = await loadImage(photoUrl(repo, 'original', name));
  const quarter = ((angle % 360) + 360) % 360;
  const sideways = quarter === 90 || quarter === 270;
  const canvas = canvasOf(sideways ? img.naturalHeight : img.naturalWidth, sideways ? img.naturalWidth : img.naturalHeight);
  const ctx = canvas.getContext('2d')!;
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(-quarter * Math.PI / 180);  // canvas turns clockwise
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  const result = await postEdit(repo, name, 'original', await toBlob(canvas, outputType(name)));
  await makeRenders(repo, name, result.renders, result.cacheBreaker);
  return result.cacheBreaker;
}

const ACCEPTED = new Set(['image/jpeg', 'image/png', 'image/gif']);
/** Pictures bigger than this each way are scaled down before uploading. */
const MAX_SIDE = 3000;

/**
 * A picture ready to upload: JPEGs and PNGs are always redrawn through a
 * canvas so EXIF orientation is baked in and EXIF/GPS location metadata is
 * stripped before leaving the device; small GIFs pass through as-is.
 */
export async function prepareUpload(file: File): Promise<File> {
  if (file.type === 'image/gif' && file.size < 4 * 1024 * 1024) return file;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    if (ACCEPTED.has(file.type)) return file;
    throw new Error(`${file.name} isn't a picture this browser can read (use JPEG or PNG).`);
  }
  const scaled = bitmap.width > MAX_SIDE || bitmap.height > MAX_SIDE;
  const size = scaled
    ? fit(bitmap.width, bitmap.height, MAX_SIDE, MAX_SIDE)
    : { width: bitmap.width, height: bitmap.height };
  const canvas = canvasOf(size.width, size.height);
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, size.width, size.height);
  bitmap.close();
  const keepPng = file.type === 'image/png' && !scaled;
  const mime = keepPng ? 'image/png' : 'image/jpeg';
  const ext = keepPng ? 'png' : 'jpg';
  const blob = await toBlob(canvas, mime);
  const stem = file.name.replace(/\.[^.]*$/, '') || 'photo';
  return new File([blob], `${stem}.${ext}`, { type: mime });
}

/** Uploads a picture (to a racer, if racerid is given) and makes its scaled versions. Returns its stored name. */
export async function uploadPhoto(repo: Repo, file: File, racerid?: number): Promise<string> {
  const ready = await prepareUpload(file);
  const form = new FormData();
  form.append('repo', repo);
  if (racerid) form.append('racerid', String(racerid));
  form.append('photo', ready, ready.name);
  const res = await fetch('api/photos/upload', { method: 'POST', body: form });
  const data = (await res.json().catch(() => ({}))) as { name?: string; renders?: RenderToMake[]; message?: string };
  if (!res.ok || !data.name) throw new Error(data.message ?? `Uploading ${file.name} failed`);
  await makeRenders(repo, data.name, data.renders ?? []);
  return data.name;
}
