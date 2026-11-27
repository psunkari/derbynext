// /checkin: check racers in. Find racers (by name, car number, or a scanned
// barcode), mark them passed, add and edit racers, take their photos, make
// bulk changes, and let a phone check racers in.

import { act, ask } from './calls.ts';
import { drawQr } from './qr.ts';
import { cropPhoto, photoUrl, uploadPhoto } from './photo-work.ts';
import {
  action, byId, checkbox, clear, confirmDialog, dialog, failed, field, getJson, h, input, onRaceChange, select,
  toast,
} from './ui.ts';

interface Racer {
  racerid: number; carnumber: number | string; firstname: string; lastname: string; carname: string; note: string;
  partitionid: number; partition: string; partitionOrder: number; group: string; subgroup: string;
  passed: boolean; exclude: boolean; xbs: boolean; scheduled: boolean; raced: boolean; headshot: string; carphoto: string;
}
interface Table {
  labels: { partition: string; partitions: string };
  useXbs: boolean;
  xbsName: string;
  numbering: { smallest: number; byPartition: boolean };
  barcodeAction: 'locate' | 'checkin' | 'racer-photo' | 'car-photo';
  may: { add: boolean; edit: boolean; revert: boolean; photos: boolean; xbs: boolean; setUp: boolean; familyLink?: boolean };
  partitions: { partitionid: number; name: string; count: number }[];
  nextCarNumbers: { partitionid: number; next_carnumber: number }[];
  racers: Racer[];
}
declare const QRCode: new (el: HTMLElement, opts: { text: string; width: number; height: number }) => unknown;
declare const FaceDetection: { head_shot_crop(c: HTMLCanvasElement | HTMLImageElement): Promise<{ x: number; y: number; width: number; height: number } | null> } | undefined;

type Order = 'name' | 'car' | 'partition';
type Show = 'all' | 'passed' | 'pending';

export function initCheckinPage(_toast?: (msg: string) => void): void {
  const root = byId('dn-checkin-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as { mobileUrl: string };
  let data: Table;
  let order: Order = 'name';
  let show: Show = 'all';
  let den = '';
  let highlight = 0;

  const search = input({ type: 'search', placeholder: 'Find by name or car number, or scan a barcode', autocomplete: 'off' });
  const denSelect = select([['', 'Everyone']]);
  const progress = h('div.dn-checkin-progress');
  const tbody = h('tbody');
  const cards = h('div.dn-checkin-cards');
  const showPills = h('div.dn-segmented');
  const orderSelect = select([['name', 'Sort by name'], ['car', 'Sort by car number'], ['partition', 'Sort by den']], 'name');

  const name = (r: Racer) => `${r.firstname} ${r.lastname}`.trim();
  const sorted = () => {
    const by = (r: Racer): (string | number)[] => order === 'car' ? [Number(r.carnumber) || 0, r.lastname, r.firstname]
      : order === 'partition' ? [r.partitionOrder, r.lastname, r.firstname] : [r.lastname.toLowerCase(), r.firstname.toLowerCase()];
    return [...data.racers].sort((a, b) => {
      const ka = by(a);
      const kb = by(b);
      for (let i = 0; i < ka.length; i++) if (ka[i]! < kb[i]!) return -1; else if (ka[i]! > kb[i]!) return 1;
      return 0;
    });
  };
  const visible = () => {
    const q = search.value.trim().toLowerCase();
    return sorted().filter((r) => (show === 'all' || (show === 'passed') === r.passed)
      && (!den || String(r.partitionid) === den)
      && (!q || name(r).toLowerCase().includes(q) || String(r.carnumber).includes(q) || r.lastname.toLowerCase().startsWith(q)));
  };
  const nextCarNumber = (partitionid: number) =>
    data.nextCarNumbers.find((n) => n.partitionid === partitionid)?.next_carnumber ?? '';

  const setPassed = async (r: Racer, passed: boolean, undoing = false): Promise<void> => {
    if (!passed && !data.may.revert) {
      toast('Only the race coordinator can undo a check-in', 'warn');
      return;
    }
    if (!passed && r.raced) {
      toast(`${name(r)} has already raced, so can't be un-checked`, 'warn');
      return;
    }
    try {
      await act('racer.pass', { racer: r.racerid, value: passed });
      r.passed = passed;
      draw();
      // Undo takes back a mistaken tap, when this person may take a check-in back.
      if (!undoing && (passed ? data.may.revert && !r.raced : true)) {
        toast(passed ? `${name(r)} checked in` : `Check-in taken back for ${name(r)}`, 'ok', {
          run: () => setPassed(r, !passed, true),
          done: passed ? `Check-in taken back for ${name(r)}` : `${name(r)} checked in again`,
        });
      }
    } catch (err) {
      failed(err);
    }
  };

  const setXbs = async (r: Racer, value: boolean) => {
    try {
      await action('award.xbs', { racer: r.racerid, value: value ? 1 : 0 });
      r.xbs = value;
    } catch (err) {
      failed(err);
    }
  };

  /** A link the racer's family opens on their phone to follow them through the race. */
  const familyLink = (r: Racer) => {
    void act('family.link', { racer: r.racerid }).then((res) => {
      const url = `${location.origin}${res.path}`;
      const box = h('div.dn-qr-box', { style: 'align-self:center' });
      const link = input({ value: url, readonly: true });
      void drawQr(box, url, 200);
      void dialog({
        title: `Follow ${name(r)}`,
        body: [h('p', null, `${r.firstname}’s family scans this to follow ${r.firstname} on their phone: the next heat, lane and times. They see only ${r.firstname}.`),
          box, field('Or send them this link', link)],
      });
    }).catch(failed);
  };

  const editRacer = (r?: Racer) => {
    const first = input({ value: r?.firstname ?? '' });
    const last = input({ value: r?.lastname ?? '' });
    const partitions = data.partitions.length ? data.partitions : [{ partitionid: 0, name: 'Default', count: 0 }];
    const part = select(partitions.map((p): [string, string] => [String(p.partitionid), p.name]),
      String(r?.partitionid ?? partitions[0]!.partitionid));
    const carno = input({ value: r ? String(r.carnumber) : String(nextCarNumber(Number(part.value))), inputmode: 'numeric' });
    let carnoTouched = Boolean(r);
    carno.addEventListener('input', () => { carnoTouched = true; });
    part.addEventListener('change', () => { if (!carnoTouched) carno.value = String(nextCarNumber(Number(part.value))); });
    const carname = input({ value: r?.carname ?? '' });
    const from = input({ value: r?.note ?? '' });
    const eligible = checkbox('Eligible for trophies', !r?.exclude);
    void dialog({
      title: r ? `Edit ${name(r)}` : 'New racer',
      wide: true,
      body: [
        h('div.dn-form-row', null, field('First name', first), field('Last name', last)),
        h('div.dn-form-row', null, field(data.labels.partition, part), field('Car number', carno)),
        h('div.dn-form-row', null, field('Car name', carname), field('From (optional)', from)),
        eligible.label,
        r && data.may.familyLink ? h('button.dn-btn', { type: 'button', style: 'align-self:flex-start', onclick: (ev: Event) => {
          (ev.target as HTMLElement).closest('dialog')?.close();
          familyLink(r);
        } }, 'Family link…') : null,
        r && data.may.edit ? h('button.dn-btn.dn-btn-danger', { type: 'button', style: 'align-self:flex-start', onclick: async (ev: Event) => {
          (ev.target as HTMLElement).closest('dialog')?.close();
          if (!await confirmDialog('Delete racer?', `Delete car ${r.carnumber}: ${name(r)}? Their results go too.`, 'Delete', true)) return;
          try {
            await act('racer.delete', { racer: r.racerid });
            await load();
            toast(`${name(r)} deleted`, 'ok', {
              run: async () => {
                await act('racer.undelete', {});
                await load();
              },
              done: `${name(r)} is back`,
            });
          } catch (err) {
            failed(err);
          }
        } }, 'Delete Racer') : null,
      ],
      ok: {
        label: r ? 'Save' : 'Add Racer',
        run: async () => {
          if (!first.value.trim() && !last.value.trim()) throw new Error('Give the racer a name.');
          const values = { firstname: first.value.trim(), lastname: last.value.trim(), carno: carno.value.trim(),
            carname: carname.value.trim(), note_from: from.value.trim(), partitionid: Number(part.value),
            exclude: eligible.box.checked ? 0 : 1 };
          const reply = await action(r ? 'racer.edit' : 'racer.add', r ? { racer: r.racerid, ...values } : values);
          if (Array.isArray(reply.warnings) && reply.warnings.length) toast(String(reply.warnings[0]), 'warn');
          await load();
          if (!r) {
            const added = data.racers.find((x) => x.firstname === values.firstname && x.lastname === values.lastname
              && String(x.carnumber) === values.carno);
            if (added) flash(added.racerid);
          }
        },
      },
    });
  };

  /** Take a photo with this computer's camera, or choose a file. */
  const photoDialog = (r: Racer, repo: 'head' | 'car', thenCheckIn = false) => {
    const video = h('video.dn-checkin-video', { autoplay: true, muted: true, playsinline: true });
    const file = h('input', { type: 'file', accept: 'image/*' });
    const crop = checkbox('Crop to the face', true);
    const status = h('p.dn-kiosk-hint');
    let stream: MediaStream | null = null;
    const stop = () => { for (const t of stream?.getTracks() ?? []) t.stop(); };
    const save = async (picture: File, source?: HTMLCanvasElement) => {
      status.textContent = 'Saving…';
      const name2 = await uploadPhoto(repo, picture, r.racerid);
      if (repo === 'head' && crop.box.checked && source && typeof FaceDetection !== 'undefined') {
        const face = await FaceDetection.head_shot_crop(source).catch(() => null);
        if (face) {
          await cropPhoto(repo, name2, { x: face.x / source.width, y: face.y / source.height,
            width: face.width / source.width, height: face.height / source.height });
        }
      }
      if (repo === 'head') r.headshot = photoUrl(repo, '200x200', name2);
      else r.carphoto = photoUrl(repo, '200x200', name2);
      if (thenCheckIn && !r.passed) await setPassed(r, true);
      draw();
      toast(repo === 'head' ? 'Racer photo saved' : 'Car photo saved');
    };
    const capture = async () => {
      if (!video.videoWidth) throw new Error("The camera isn't ready.");
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d')!.drawImage(video, 0, 0);
      const blob = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('No picture'))), 'image/jpeg', 0.92));
      await save(new File([blob], `checkin-${repo}-${r.racerid}.jpg`, { type: 'image/jpeg' }), canvas);
    };
    file.addEventListener('change', async () => {
      const f = file.files?.[0];
      if (!f) return;
      try {
        await save(f);
        stop();
        (file.closest('dialog') as HTMLDialogElement | null)?.close();
      } catch (err) {
        status.textContent = (err as Error).message;
      }
    });
    if (navigator.mediaDevices) {
      navigator.mediaDevices.getUserMedia({ video: { facingMode: repo === 'car' ? 'environment' : 'user' } })
        .then((s) => { stream = s; video.srcObject = s; })
        .catch((err) => { status.textContent = `No camera: ${(err as Error).message}. Choose a file instead.`; });
    }
    void dialog({
      title: `${repo === 'head' ? 'Photo of' : 'Car photo for'} ${name(r)}`,
      wide: true,
      body: [video, repo === 'head' ? crop.label : null, field('Or choose a picture', file), status],
      ok: { label: thenCheckIn ? 'Take Photo & Check In' : 'Take Photo', run: capture },
    }).then(stop);
  };

  const flash = (racerid: number) => {
    highlight = racerid;
    draw();
    document.querySelector(`[data-racerid="${racerid}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => { highlight = 0; draw(); }, 1500);
  };

  /** A scanned barcode: find the racer, then do what the barcode setting says. */
  const barcode = async (code: string) => {
    try {
      const found = (await ask('racer.list', { barcode: code })).racers ?? [];
      if (found.length !== 1) {
        toast('No racer has that barcode', 'warn');
        return;
      }
      await load();
      const r = data.racers.find((x) => x.racerid === found[0]!.racerid);
      if (!r) return;
      search.value = '';
      show = 'all';
      den = '';
      flash(r.racerid);
      if (data.barcodeAction === 'checkin') await setPassed(r, true);
      else if (data.barcodeAction === 'racer-photo') photoDialog(r, 'head');
      else if (data.barcodeAction === 'car-photo') photoDialog(r, 'car');
    } catch (err) {
      failed(err);
    }
  };
  search.addEventListener('keydown', (ev) => {
    const v = search.value.trim();
    if (ev.key === 'Enter' && v.startsWith('PWD')) {
      ev.preventDefault();
      void barcode(v);
    }
  });
  search.addEventListener('input', () => {
    const v = search.value.trim();
    // Barcode scanners type the code and a full stop (or Enter)
    if (v.startsWith('PWD') && v.endsWith('.')) void barcode(v);
    else draw();
  });

  const barcodeSettings = () => {
    const choice = select([['locate', 'Find the racer'], ['checkin', 'Check the racer in'],
      ['racer-photo', "Take the racer's photo"], ['car-photo', 'Take the car photo']], data.barcodeAction);
    void dialog({
      title: 'Barcode scanner',
      body: [h('p', null, 'A USB barcode scanner types into the search box. When it reads a racer card:'), field('Then', choice)],
      ok: { label: 'Save', run: async () => {
        await act('checkin.barcode-action', { scan: choice.value as Table['barcodeAction'] });
        data.barcodeAction = choice.value as Table['barcodeAction'];
      } },
    });
  };

  const mobile = () => {
    const box = h('div.dn-checkin-qr');
    const url = input({ value: props.mobileUrl });
    const drawQr = () => {
      clear(box);
      if (typeof QRCode !== 'undefined') new QRCode(box, { text: url.value, width: 240, height: 240 });
    };
    url.addEventListener('input', drawQr);
    void dialog({
      title: 'Check in from a phone',
      body: [h('p', null, 'Each helper scans this with their phone to check racers in and take car photos, without signing in. Several phones can check in at once, and the code works for the rest of the day.'),
        box, field('Address', url, "Change the computer's address if the phone can't reach this one."),
        h('a.dn-btn', { href: 'mcheckin' }, 'Open Mobile Check-In here')],
    });
    drawQr();
  };

  const bulk = () => {
    const what = select([['checkin', 'Check in'], ['undo', 'Undo check-in'], ['number', 'Renumber cars'],
      ['eligible', 'Make eligible for trophies'], ['exclude', 'Make not eligible for trophies']], 'checkin');
    const who = select([['all', 'Everyone'], ...data.partitions.map((p): [string, string] => [`d${p.partitionid}`, p.name])], 'all');
    const custom = checkbox('Number from a custom start', false);
    const start = input({ type: 'number', value: data.numbering.smallest, disabled: true });
    custom.box.addEventListener('change', () => { start.disabled = !custom.box.checked; });
    const numbering = h('div.dn-stack', null, custom.label, field('First number', start),
      h('p.dn-kiosk-hint', null, `Standard numbering starts at ${data.numbering.smallest}`
        + (data.numbering.byPartition ? `, with the hundreds going up for each ${data.labels.partition.toLowerCase()}.` : '.')));
    const sync = () => { numbering.hidden = what.value !== 'number'; };
    what.addEventListener('change', sync);
    sync();
    void dialog({
      title: 'Change many racers',
      body: [h('div.dn-form-row', null, field('Change', what), field('For', who)), numbering],
      ok: { label: 'Apply', run: async () => {
        const v = what.value;
        if (v === 'checkin' || v === 'undo') await action('racer.bulk', { what: 'checkin', who: who.value, value: v === 'checkin' ? 1 : 0 });
        else if (v === 'number') await action('racer.bulk', { what: 'number', who: who.value, auto: custom.box.checked ? 0 : 1, start: start.value });
        else await action('racer.bulk', { what: 'eligibility', who: who.value, value: v === 'eligible' ? 1 : 0 });
        await load();
        toast('Done');
      } },
    });
  };

  const photoCell = (r: Racer, repo: 'head' | 'car') => {
    const url = repo === 'head' ? r.headshot : r.carphoto;
    return h('button.dn-checkin-thumb', { type: 'button', title: data.may.photos ? 'Take a photo' : '',
      disabled: !data.may.photos, onclick: () => photoDialog(r, repo, repo === 'head' && !r.passed) },
    url ? h('img', { src: url, alt: '', loading: 'lazy' }) : h('span', null, repo === 'head' ? '👤' : '🚗'));
  };
  const passToggle = (r: Racer) => h(`button.dn-checkin-pass${r.passed ? '.passed' : ''}`, {
    type: 'button', onclick: () => setPassed(r, !r.passed), 'aria-pressed': r.passed ? 'true' : 'false',
  }, r.passed ? '✓ Passed' : 'Check In');
  const xbsBox = (r: Racer) => (data.useXbs
    ? h('input', { type: 'checkbox', checked: r.xbs, title: data.xbsName, onchange: (ev: Event) => setXbs(r, (ev.target as HTMLInputElement).checked) })
    : null);

  const draw = () => {
    const passed = data.racers.filter((r) => r.passed).length;
    const total = data.racers.length;
    clear(progress, h('div.dn-progress', null, h('div.dn-progress-bar', { style: `width:${total ? Math.round((passed / total) * 100) : 0}%` })),
      h('span', null, `${passed} of ${total} checked in`));
    clear(showPills, (['all', 'pending', 'passed'] as Show[]).map((s) => h(`a${s === show ? '.active' : ''}`, { href: '#', onclick: (ev: Event) => {
      ev.preventDefault();
      show = s;
      draw();
    } }, s === 'all' ? 'All' : s === 'passed' ? 'Passed' : 'Not yet')));
    const list = visible();
    clear(tbody, list.map((r) => h(`tr${r.exclude ? '.excluded' : ''}${highlight === r.racerid ? '.flash' : ''}`, { 'data-racerid': r.racerid },
      h('td', null, photoCell(r, 'head')),
      h('td.num', null, String(r.carnumber)),
      h('td', null, h('strong', null, `${r.lastname}, ${r.firstname}`), r.exclude ? h('div.sub', null, 'Not eligible for trophies') : null),
      h('td', null, r.partition),
      h('td', null, r.carname, r.note ? h('div.sub', null, `From ${r.note}`) : null),
      h('td', null, photoCell(r, 'car')),
      data.useXbs ? h('td', null, xbsBox(r)) : null,
      h('td', null, passToggle(r)),
      h('td', null, data.may.edit ? h('button.dn-icon-btn', { type: 'button', onclick: () => editRacer(r) }, 'Edit') : null))));
    clear(cards, list.map((r) => h(`div.dn-checkin-card${r.exclude ? '.excluded' : ''}${highlight === r.racerid ? '.flash' : ''}`, { 'data-racerid': r.racerid },
      photoCell(r, 'head'),
      h('div.grow', null, h('div', null, h('strong', null, name(r))),
        h('div.sub', null, [`Car ${r.carnumber}`, r.partition, r.carname].filter(Boolean).join(' · '))),
      passToggle(r),
      data.may.edit ? h('button.dn-icon-btn', { type: 'button', 'aria-label': `Edit ${name(r)}`, onclick: () => editRacer(r) }, '✎') : null)));
    if (!list.length) {
      clear(tbody, h('tr', null, h('td', { colspan: 9 }, h('div.dn-empty', null, data.racers.length ? 'No racers match.' : 'No racers yet.'))));
      clear(cards, h('div.dn-empty', null, data.racers.length ? 'No racers match.' : 'No racers yet.'));
    }
  };

  const load = async () => {
    data = await getJson<Table>('api/checkin-table');
    const before = denSelect.value;
    clear(denSelect, h('option', { value: '' }, `Every ${data.labels.partition.toLowerCase()}`),
      data.partitions.map((p) => h('option', { value: String(p.partitionid) }, `${p.name} (${p.count})`)));
    denSelect.value = data.partitions.some((p) => String(p.partitionid) === before) ? before : '';
    den = denSelect.value;
    draw();
  };

  denSelect.addEventListener('change', () => { den = denSelect.value; draw(); });
  orderSelect.addEventListener('change', () => { order = orderSelect.value as Order; draw(); });

  const toolbar = h('div.dn-toolbar');
  const head = h('thead', null, h('tr', null, h('th', null, 'Photo'), h('th.num', null, 'Car'), h('th', null, 'Name'),
    h('th', null, ''), h('th', null, 'Car name'), h('th', null, 'Car photo'), h('th#dn-checkin-xbs-head', null, ''), h('th', null, 'Passed?'), h('th', null, '')));
  clear(root,
    h('div.dn-card.dn-stack', { style: 'gap:12px' },
      h('div.dn-checkin-tools', null, search, denSelect, orderSelect),
      h('div.dn-checkin-tools', null, showPills, progress)),
    toolbar,
    h('div.dn-card.dn-checkin-table', { style: 'padding:0' }, h('div.dn-table-wrap', null, h('table.dn-table', null, head, tbody))),
    cards);

  load().then(() => {
    head.querySelectorAll('th')[3]!.textContent = data.labels.partition;
    const xbsHead = byId('dn-checkin-xbs-head');
    if (xbsHead) {
      if (data.useXbs) xbsHead.textContent = data.xbsName;
      else xbsHead.remove();
    }
    clear(toolbar,
      data.may.add ? h('button.dn-btn.dn-btn-primary', { type: 'button', onclick: () => editRacer() }, 'New Racer') : null,
      h('button.dn-btn', { type: 'button', onclick: bulk }, 'Change Many…'),
      h('button.dn-btn', { type: 'button', onclick: mobile }, 'Phone Check-In'),
      h('button.dn-btn', { type: 'button', onclick: barcodeSettings }, 'Barcode Scanner'),
      data.may.setUp ? h('a.dn-btn', { href: 'racing-groups' }, `Edit ${data.labels.partitions}`) : null,
      data.may.setUp ? h('a.dn-btn', { href: 'import?what=roster' }, 'Import Roster') : null);
    search.focus();
    // The home checklist's "Check in on phones" opens straight to the code
    if (location.hash === '#phones') mobile();
  }).catch(failed);
  onRaceChange((n) => { if (/^(racer|photo|award\.xbs|partition|class|rank|database|snapshot)/.test(n)) void load(); }, 500);
}
