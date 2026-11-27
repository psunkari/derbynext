// /mcheckin: check racers in from a phone. Scan a racer's barcode with the
// camera (or pick them from the list), then take their head shot and car
// photo and mark them passed. A QR code on the Check-In page lets a phone
// in without signing in.

import { cropPhoto, photoUrl, uploadPhoto } from './photo-work.ts';
import { ask, act, type Reply } from './calls.ts';
import { byId, checkbox, clear, failed, h, input, select, toast } from './ui.ts';

type Racer = NonNullable<Reply<'racer.list'>['racers']>[number];
interface Reader { decodeFromStream(s: MediaStream, v: HTMLVideoElement, cb: (r: { text: string } | undefined, e: unknown) => void): Promise<{ stop(): void }> }
declare const ZXingBrowser: { BrowserMultiFormatOneDReader: new () => Reader };
declare const FaceDetection: { head_shot_crop(c: HTMLCanvasElement): Promise<{ x: number; y: number; width: number; height: number } | null> };

export function initMobileCheckinPage(): void {
  const root = byId('dn-mcheckin-root');
  if (!root) return;
  let racer: Racer | null = null;
  let lastBarcode = '';
  let controls: { stop(): void } | null = null;
  let racers: Racer[] = [];

  const video = h('video.dn-mc-video', { autoplay: true, muted: true, playsinline: true });
  const camera = select([['', 'Camera']], '', { class: 'dn-mc-camera' });
  const flash = h('div.dn-mc-flash');
  const beep = h('audio', { src: '/img/barcode.mp3', preload: 'auto' });
  const autocrop = checkbox('Crop head shots to the face', true);
  const sheet = h('div.dn-mc-sheet', { hidden: true });
  const search = input({ type: 'search', placeholder: 'Find a racer by name or car number' });
  const list = h('div.dn-list.dn-mc-list');
  const listView = h('div.dn-mc-listview', { hidden: true }, search, list);
  const cameraView = h('div.dn-mc-cameraview', null, h('div.dn-mc-stage', null, video, flash,
    h('div.dn-mc-aim', null, 'Point at a racer\'s barcode')), camera);
  const toggle = h('button.dn-btn', { type: 'button' }, 'Racer List');

  const thumb = (repo: 'head' | 'car', url: string) => h('button.dn-mc-photo', { type: 'button', onclick: () => void capture(repo) },
    url ? h('img', { src: url, alt: '' }) : h('span', null, repo === 'head' ? '📷 Head shot' : '📷 Car'),
    h('small', null, url ? 'Tap to retake' : 'Tap to take'));

  const drawSheet = () => {
    if (!racer) {
      sheet.hidden = true;
      return;
    }
    const r = racer;
    sheet.hidden = false;
    clear(sheet,
      h('div.dn-mc-who', null,
        h('div', null, h('strong', null, `${r.firstname} ${r.lastname}`),
          h('div.sub', null, [r.carnumber ? `Car ${r.carnumber}` : '', r.carname, r.partition].filter(Boolean).join(' · '))),
        h('button.dn-icon-btn', { type: 'button', 'aria-label': 'Close', onclick: () => { racer = null; lastBarcode = ''; drawSheet(); } }, '✕')),
      h('div.dn-mc-photos', null, thumb('head', r.headshot), thumb('car', r.car_photo)),
      h(`button.dn-btn.dn-mc-pass${r.passed ? '.passed' : ''}`, { type: 'button', onclick: togglePassed },
        r.passed ? '✓ Passed inspection' : 'Not checked in — tap when passed'),
      autocrop.label);
  };

  const load = async (params: { barcode?: string; racerid?: number }) => {
    try {
      const found = (await ask('racer.list', params)).racers ?? [];
      if (!found.length) {
        toast('No racer has that barcode', 'warn');
        return;
      }
      racer = found[0]!;
      drawSheet();
    } catch (err) {
      failed(err);
    }
  };

  const announce = () => {
    flash.classList.remove('on');
    void flash.offsetWidth;
    flash.classList.add('on');
    beep.currentTime = 0;
    void beep.play().catch(() => {});
  };

  const togglePassed = async () => {
    if (!racer) return;
    const to = !racer.passed;
    try {
      await act('racer.pass', { racer: racer.racerid, value: to });
      racer.passed = to;
      drawSheet();
      toast(to ? 'Passed inspection' : 'Check-in undone');
    } catch (err) {
      failed(err);
    }
  };

  const capture = async (repo: 'head' | 'car') => {
    if (!racer || !video.videoWidth) {
      toast('The camera isn\'t ready yet', 'warn');
      return;
    }
    const r = racer;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d')!.drawImage(video, 0, 0);
    announce();
    try {
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't take the picture"))), 'image/jpeg', 0.92));
      const name = await uploadPhoto(repo, new File([blob], `mobile-${repo}-${r.racerid}.jpg`, { type: 'image/jpeg' }), r.racerid);
      if (repo === 'head' && autocrop.box.checked && typeof FaceDetection !== 'undefined') {
        const face = await FaceDetection.head_shot_crop(canvas).catch(() => null);
        if (face) {
          await cropPhoto(repo, name, { x: face.x / canvas.width, y: face.y / canvas.height,
            width: face.width / canvas.width, height: face.height / canvas.height });
        }
      }
      const url = photoUrl(repo, '200x200', name);
      if (repo === 'head') r.headshot = url;
      else r.car_photo = url;
      if (racer === r) drawSheet();
      toast(repo === 'head' ? 'Head shot saved' : 'Car photo saved');
    } catch (err) {
      failed(err);
    }
  };

  const startCamera = async () => {
    controls?.stop();
    controls = null;
    for (const t of (video.srcObject as MediaStream | null)?.getTracks() ?? []) t.stop();
    if (!navigator.mediaDevices) {
      clear(cameraView, h('div.dn-callout', null, 'This browser won\'t give the page a camera.',
        location.protocol === 'http:' ? ` Try https://${location.host}${location.pathname}.` : ''));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: camera.value
        ? { deviceId: camera.value } : { facingMode: 'environment' } });
      video.srcObject = stream;
      if (camera.options.length <= 1) {
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
        const current = stream.getVideoTracks()[0]?.getSettings().deviceId ?? '';
        clear(camera, devices.map((d, i) => h('option', { value: d.deviceId }, d.label || `Camera ${i + 1}`)));
        camera.value = current;
        camera.hidden = devices.length < 2;
      }
      if (typeof ZXingBrowser !== 'undefined') {
        controls = await new ZXingBrowser.BrowserMultiFormatOneDReader().decodeFromStream(stream, video, (result) => {
          const text = result?.text ?? '';
          // Racer barcodes on DerbyNet's printed cards start with PWD
          if (!text.startsWith('PWD') || text === lastBarcode) return;
          lastBarcode = text;
          announce();
          void load({ barcode: text });
        });
      }
    } catch (err) {
      clear(cameraView, h('div.dn-callout', null, `Couldn't open the camera: ${(err as Error).message}`));
    }
  };
  camera.addEventListener('change', () => void startCamera());

  const drawList = () => {
    const q = search.value.trim().toLowerCase();
    const shown = racers.filter((r) => !q || `${r.firstname} ${r.lastname} ${r.carnumber ?? ''}`.toLowerCase().includes(q));
    clear(list, shown.slice(0, 200).map((r) => h('button.dn-list-item.dn-mc-row', { type: 'button', onclick: () => {
      racer = r;
      showCamera();
      drawSheet();
    } }, h('div.grow', null, h('div', null, `${r.firstname} ${r.lastname}`),
      h('div.sub', null, [r.carnumber ? `Car ${r.carnumber}` : '', r.partition].filter(Boolean).join(' · '))),
    r.passed ? h('span.dn-badge.ok', null, 'Passed') : null)));
  };
  search.addEventListener('input', drawList);

  const showList = async () => {
    listView.hidden = false;
    cameraView.hidden = true;
    toggle.textContent = 'Camera';
    try {
      racers = (await ask('racer.list')).racers ?? [];
    } catch (err) {
      failed(err);
    }
    drawList();
    search.focus();
  };
  const showCamera = () => {
    listView.hidden = true;
    cameraView.hidden = false;
    toggle.textContent = 'Racer List';
  };
  toggle.addEventListener('click', () => (listView.hidden ? void showList() : showCamera()));

  clear(root,
    h('div.dn-mc-bar', null, h('strong', null, 'Mobile Check-In'), toggle),
    cameraView, listView, sheet, beep);
  void startCamera();
}
