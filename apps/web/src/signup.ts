// /signup: a parent adds their own racers from the organizer's link: name,
// group, car name and a car photo from the phone's camera. The page only
// ever shows this family's racers. /family-signup: the organizer's side,
// to open or close sign-up and share the link.

import { act } from './calls.ts';
import { prepareUpload } from './photo-work.ts';
import { downloadQrPng, drawQr } from './qr.ts';
import { action, busy, byId, clear, failed, field, h, input, plural, select, toast } from './ui.ts';

interface RacerHeat { group: string; round: number; heat: number; lane: number; time: number | null; place: number | null }
interface RacerFollow { next: (RacerHeat & { heatsAway: number | null; now: boolean }) | null; results: RacerHeat[]; heatsLeft: number }
interface FamilyRacer {
  racerid: number; firstname: string; lastname: string; carnumber: string | number; carname: string;
  group: string; checkedIn: boolean; carphoto: string | null; race?: RacerFollow;
  summary?: { heats: number; best: number | null; average: number | null; awards: string[] } | null;
}
interface SignupReply {
  open: boolean; event: string; groupWord: string; groups: string[]; family: string; racers: FamilyRacer[]; usePoints?: boolean; shared?: boolean;
}

const ORDINALS = ['', '1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th'];

/** Where a family's racer is in the race: racing now, up next, and their own heats so far. */
function raceBox(r: FamilyRacer, usePoints: boolean): HTMLElement {
  const box = h('div.dn-signup-race', { 'data-racer': r.racerid });
  const race = r.race;
  if (!race || (!race.next && race.results.length === 0)) return box;
  const n = race.next;
  if (n) {
    const where = `heat ${n.heat}, lane ${n.lane}`;
    box.appendChild(h(`div.dn-signup-next${n.now ? '.now' : ''}`, null,
      n.now ? `Racing now: lane ${n.lane}!`
        : n.heatsAway === 1 ? `Up next: ${where}`
          : n.heatsAway !== null ? `In ${n.heatsAway} heats: ${where}`
            : `${n.group} ${where}, when ${n.group} race`));
  } else {
    box.appendChild(h('div.dn-signup-next.done', null, `All done: ${race.results.length} heats raced`));
  }
  const sum = r.summary;
  if (sum) {
    // Shared by the organizers after the awards: what to keep
    box.appendChild(h('div.dn-signup-keep', null,
      sum.awards.map((a) => h('div.dn-signup-award', null, `🏆 ${a}`)),
      h('div', null, [`${plural(sum.heats, 'heat')} raced`,
        !usePoints && sum.best !== null ? `best ${sum.best.toFixed(3)} s` : '',
        !usePoints && sum.average !== null ? `average ${sum.average.toFixed(3)} s` : ''].filter(Boolean).join(' · ')),
      h('a.dn-btn.dn-btn-primary', { href: `api/signup/certificate?racerid=${r.racerid}`, target: '_blank' },
        `${r.firstname}’s certificate (PDF)`)));
  }
  if (race.results.length) {
    box.appendChild(h('table.dn-signup-results', null,
      h('tr', null, h('th', null, 'Heat'), h('th', null, 'Lane'), h('th', null, usePoints ? 'Place' : 'Time'), usePoints ? null : h('th', null, 'Place')),
      race.results.map((x) => h('tr', null, h('td', null, String(x.heat)), h('td', null, String(x.lane)),
        usePoints ? null : h('td', null, x.time === null ? '—' : x.time >= 9.99 ? 'Didn’t finish' : `${x.time.toFixed(3)} s`),
        h('td', null, x.place ? ORDINALS[x.place] ?? String(x.place) : '—')))));
  }
  return box;
}

/** Where a parent types the family code from a check-in card; it reloads the page with their racers. */
function codeForm(tok: string): HTMLElement {
  const code = input({ placeholder: 'K7Q-4PX', autocomplete: 'off', autocapitalize: 'characters', spellcheck: false });
  const note = h('p.dn-signup-error', null);
  const box = h('form.dn-stack', null,
    field('Family code (on the check-in card)', code),
    note,
    h('div.dn-toolbar', null, h('button.dn-btn.dn-btn-primary', { type: 'submit' }, 'Show our racers')));
  box.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void (async () => {
      try {
        await call(`api/signup?${new URLSearchParams({ tok, code: code.value })}`);
        location.replace(`signup${tok ? `?tok=${encodeURIComponent(tok)}` : ''}`);
      } catch (err) {
        note.textContent = (err as Error).message;
      }
    })();
  });
  return box;
}

async function call(url: string, init?: RequestInit): Promise<SignupReply> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({})) as SignupReply & { message?: string };
  if (!res.ok) throw new Error(data.message ?? 'Something went wrong. Try again.');
  return data;
}

export async function initSignupPage(): Promise<void> {
  const root = byId('dn-signup-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as { tok: string; family: string; code?: string; codes?: boolean };
  const tok = props.tok;
  let data: SignupReply;
  try {
    data = await call(`api/signup?${new URLSearchParams({ tok, family: props.family, code: props.code ?? '' })}`);
  } catch (err) {
    // No family on this phone yet: the code on a check-in card brings one
    clear(root, h('div.dn-signup-card.dn-stack', null, h('h1', null, 'Sign-up'), h('p', null, (err as Error).message),
      props.codes ? codeForm(tok) : null));
    return;
  }
  // The family's own link from here on, so a reload or bookmark keeps working
  if (props.family || props.code) history.replaceState(null, '', `signup${tok ? `?tok=${encodeURIComponent(tok)}` : ''}`);

  const post = (path: string, body: Record<string, unknown>) => call(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tok, ...body }),
  });

  const form = (r?: FamilyRacer): HTMLElement => {
    const first = input({ value: r?.firstname ?? '', autocomplete: 'off', autocapitalize: 'words' });
    const last = input({ value: r?.lastname ?? (data.racers[0]?.lastname ?? ''), autocomplete: 'off', autocapitalize: 'words' });
    const group = select([['', `Choose a ${data.groupWord.toLowerCase()}`], ...data.groups.map((g): [string, string] => [g, g])], r?.group ?? '');
    const carname = input({ value: r?.carname ?? '', placeholder: 'Optional', autocomplete: 'off' });
    const save = h('button.dn-btn.dn-btn-primary', { type: 'submit' }, r ? 'Save' : 'Add racer') as HTMLButtonElement;
    const box = h('form.dn-signup-card.dn-stack', null,
      h('h2', null, r ? `Change ${r.firstname}` : data.racers.length ? 'Add another racer' : 'Add your racer'),
      h('div.dn-form-row', null, field('First name', first), field('Last name', last)),
      field(data.groupWord, group),
      field('Car name', carname),
      h('div.dn-toolbar', null,
        r ? h('button.dn-btn', { type: 'button', onclick: () => draw() }, 'Cancel') : null, save));
    box.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void busy(save, async () => {
        data = await post('api/signup/racer', {
          racerid: r?.racerid ?? 0, firstname: first.value, lastname: last.value, group: group.value, carname: carname.value,
        });
        toast(r ? 'Saved' : `${first.value.trim()} is signed up`);
        draw();
        startLive();
      });
    });
    return box;
  };

  const photoPicker = (r: FamilyRacer): HTMLElement => {
    const file = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true }) as HTMLInputElement;
    const btn = h('button.dn-btn', { type: 'button' }, r.carphoto ? 'New car photo' : 'Add a car photo') as HTMLButtonElement;
    btn.addEventListener('click', () => file.click());
    file.addEventListener('change', () => {
      const chosen = file.files?.[0];
      if (!chosen) return;
      void busy(btn, async () => {
        const ready = await prepareUpload(chosen);
        const body = new FormData();
        body.append('tok', tok);
        body.append('racerid', String(r.racerid));
        body.append('photo', ready, ready.name);
        data = await call('api/signup/photo', { method: 'POST', body });
        toast('Photo added');
        draw();
      });
    });
    return h('span', null, btn, file);
  };

  const racerCard = (r: FamilyRacer): HTMLElement => {
    const remove = h('button.dn-btn', { type: 'button' }, 'Remove') as HTMLButtonElement;
    remove.addEventListener('click', () => {
      if (!confirm(`Take ${r.firstname} off the race?`)) return;
      void busy(remove, async () => {
        data = await post('api/signup/remove', { racerid: r.racerid });
        toast(`${r.firstname} removed`);
        draw();
      });
    });
    const edit = h('button.dn-btn', { type: 'button' }, 'Change') as HTMLButtonElement;
    edit.addEventListener('click', () => {
      const card = edit.closest('.dn-signup-racer');
      card?.replaceWith(form(r));
    });
    return h('div.dn-signup-card.dn-signup-racer', null,
      h('div.dn-signup-car', null, r.carphoto ? h('img', { src: r.carphoto, alt: '' }) : h('span', null, '🚗')),
      h('div.dn-signup-who', null,
        h('div.dn-signup-name', null, `${r.firstname} ${r.lastname}`),
        h('div.dn-signup-meta', null, [r.group, `Car #${r.carnumber}`, r.carname && `“${r.carname}”`].filter(Boolean).join(' · ')),
        r.checkedIn ? h('div.dn-signup-in', null, '✓ Checked in') : null,
        raceBox(r, Boolean(data.usePoints)),
        data.open && !r.checkedIn ? h('div.dn-toolbar', null, photoPicker(r), edit, remove) : null));
  };

  const familyLink = new URL(`signup?family=${encodeURIComponent(data.family)}`, document.baseURI).href;
  const copyFamilyBtn = h('button.dn-btn', { type: 'button' }, 'Copy family link');
  copyFamilyBtn.addEventListener('click', () => {
    navigator.clipboard?.writeText(familyLink).then(() => toast('Family link copied'), failed);
  });
  let liveState: 'live' | 'reconnecting' | 'off' = data.racers.length ? 'live' : 'off';
  const liveBadge = h('span.dn-live-pill', null);
  const updateLiveBadge = () => {
    if (liveState === 'off') {
      liveBadge.hidden = true;
      return;
    }
    liveBadge.hidden = false;
    liveBadge.className = `dn-live-pill${liveState === 'reconnecting' ? ' warn' : ''}`;
    liveBadge.textContent = liveState === 'live' ? '● Live updates' : 'Reconnecting…';
  };
  updateLiveBadge();

  let editingRacer = false;
  const draw = () => {
    editingRacer = false;
    updateLiveBadge();
    clear(root,
      h('header.dn-signup-head', null,
        h('img', { src: '/img/derbynext-logo.svg', alt: '', width: 40, height: 40 }),
        h('div', { style: 'flex:1;min-width:0' },
          h('div.dn-signup-event', null, data.event),
          h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap' },
            h('h1', null, data.racers.length ? 'Your racers' : 'Sign up to race'),
            liveBadge))),
      data.racers.length ? data.racers.map(racerCard) : null,
      data.open ? form() : data.racers.length ? null : h('div.dn-signup-card', null, h('p', null,
        'Sign-up is closed. To change anything, ask at the check-in table on race day.')),
      data.shared ? h('div.dn-signup-card', null,
        h('p', { style: 'margin:0 0 8px' }, h('strong', null, 'Official Results'), ' — download the full race results:'),
        h('div.dn-toolbar', null,
          h('a.dn-btn', { href: 'api/results/export.csv' }, 'Download CSV'),
          h('a.dn-btn', { href: 'api/results/export.pdf' }, 'Download PDF'))) : null,
      h('p.dn-signup-note', null, 'Only you can see your racers on this page.'),
      props.codes ? h('details.dn-signup-note', null,
        h('summary', null, 'Have a family code from a check-in card?'), codeForm(tok)) : null,
      data.racers.length ? h('details.dn-signup-note', null,
        h('summary', null, 'Use this on another phone'),
        h('p', null, 'Open this link on the other phone to see and change these racers there too. Keep it to your family.'),
        h('div.dn-stack-sm', null,
          h('input.dn-input', { value: familyLink, readOnly: true, onclick: (ev: Event) => (ev.target as HTMLInputElement).select() }),
          h('div.dn-toolbar', null, copyFamilyBtn))) : null);
  };
  draw();

  // Follow along: when anything happens at the race, refresh check-in, heats, awards, and shared results
  let pending: ReturnType<typeof setTimeout> | undefined;
  let sse: EventSource | null = null;
  const refresh = async () => {
    try {
      const fresh = await call('api/signup');
      const structuralChange = fresh.shared !== data.shared
        || fresh.open !== data.open
        || fresh.racers.length !== data.racers.length
        || fresh.racers.some((fr) => {
          const prev = data.racers.find((r) => r.racerid === fr.racerid);
          return !prev || prev.checkedIn !== fr.checkedIn || JSON.stringify(prev.summary ?? null) !== JSON.stringify(fr.summary ?? null);
        });
      data = { ...data, open: fresh.open, shared: fresh.shared, usePoints: fresh.usePoints, racers: fresh.racers };
      if (structuralChange && !editingRacer) {
        draw();
      } else {
        for (const r of fresh.racers) {
          const old = root.querySelector(`.dn-signup-race[data-racer="${r.racerid}"]`);
          old?.replaceWith(raceBox(r, Boolean(fresh.usePoints)));
        }
      }
    } catch {
      // try again on the next change
    }
  };
  const startLive = () => {
    if (sse || !data.racers.length) return;
    liveState = 'live';
    updateLiveBadge();
    sse = new EventSource('_derbynext/changes');
    sse.addEventListener('open', () => {
      liveState = 'live';
      updateLiveBadge();
    });
    sse.addEventListener('change', () => {
      liveState = 'live';
      updateLiveBadge();
      clearTimeout(pending);
      pending = setTimeout(() => void refresh(), 500);
    });
    sse.addEventListener('error', () => {
      liveState = 'reconnecting';
      updateLiveBadge();
    });
    setInterval(() => void refresh(), 30000);
  };
  root.addEventListener('focusin', (ev) => {
    if ((ev.target as HTMLElement)?.closest('.dn-signup-racer form')) editingRacer = true;
  });
  startLive();
}

export function initFamilySignupPage(): void {
  const root = byId('dn-family-signup-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as {
    open: boolean; url: string; signedUp: number; shared: boolean; codes: boolean; phones: boolean; hosted?: boolean;
  };
  let open = props.open;
  const qr = h('div.dn-qr-box');
  const toggle = h('button.dn-btn', { type: 'button' }) as HTMLButtonElement;
  const state = h('div');
  const draw = () => {
    toggle.textContent = open ? 'Close sign-up' : 'Open sign-up';
    toggle.className = open ? 'dn-btn' : 'dn-btn dn-btn-primary';
    clear(state, open
      ? h('p', null, h('strong', null, 'Sign-up is open. '), 'Families can add racers until you close it.')
      : h('p', null, h('strong', null, 'Sign-up is closed. '), 'Open it to let families add racers.'));
    qr.hidden = !open;
    linkBox.hidden = !open;
  };
  toggle.addEventListener('click', () => void busy(toggle, async () => {
    open = (await act('signup.open', { open: !open })).open;
    draw();
  }));
  const link = input({ value: props.url, readOnly: true });
  link.addEventListener('click', () => link.select());
  const copy = h('button.dn-btn', { type: 'button' }, 'Copy link');
  copy.addEventListener('click', () => {
    navigator.clipboard?.writeText(props.url).then(() => toast('Link copied'), failed);
  });
  const downloadQr = h('button.dn-btn', { type: 'button' }, 'Download QR (PNG)') as HTMLButtonElement;
  downloadQr.addEventListener('click', () => void busy(downloadQr, async () => {
    await downloadQrPng(props.url, 'derbynext-signup-qr.png');
    toast('QR code downloaded');
  }));
  const linkBox = h('div.dn-stack', null,
    field('The sign-up link, for the newsletter or an email', link),
    h('div.dn-toolbar', null, copy, downloadQr, h('a.dn-btn', { href: props.url, target: '_blank' }, 'See what families see')));
  void drawQr(qr, props.url, 180);
  let shared = props.shared;
  const shareBtn = h('button.dn-btn', { type: 'button' }) as HTMLButtonElement;
  const shareText = h('p', { style: 'margin:0' });
  const drawShare = () => {
    shareBtn.textContent = shared ? 'Stop sharing results' : 'Share results with families';
    shareBtn.className = shared ? 'dn-btn' : 'dn-btn dn-btn-primary';
    clear(shareText, shared
      ? [h('strong', null, 'Results are shared. '), 'Each family’s page shows their own racer’s awards, times and a certificate to download.']
      : [h('strong', null, 'After the awards: '), 'share results, and each family’s page shows their own racer’s awards, times and a certificate. They never see other children’s results.']);
  };
  shareBtn.addEventListener('click', () => void busy(shareBtn, async () => {
    shared = (await act('signup.share', { share: !shared })).shared;
    drawShare();
  }));
  drawShare();
  let codes = props.codes;
  const codesBtn = h('button.dn-btn', { type: 'button' }) as HTMLButtonElement;
  const codesText = h('div.dn-stack', null);
  const drawCodes = () => {
    codesBtn.textContent = codes ? 'Turn off family codes' : 'Turn on family codes';
    codesBtn.className = codes ? 'dn-btn' : 'dn-btn dn-btn-primary';
    clear(codesText,
      h('p', { style: 'margin:0' }, codes
        ? [h('strong', null, 'Family codes are on. '), 'Check-in cards print with each family’s code and QR code so families can follow their racer on race day.']
        : [h('strong', null, 'Family codes are off. '), 'Turn them on to print a code on each check-in card that families use to follow their racer on race day.']),
      h('p.dn-kiosk-hint', null, props.hosted
        ? 'Reprint check-in cards after turning family codes on or off. Each code works only for this race.'
        : 'Families’ phones must be able to reach this computer: on the venue’s Wi-Fi, or at a fixed address set in the config-url file (then cards also get a QR code). Without that, leave codes off. Reprint check-in cards after changing this.'));
  };
  codesBtn.addEventListener('click', () => void busy(codesBtn, async () => {
    codes = (await act('signup.codes', { on: !codes })).on;
    drawCodes();
  }));
  drawCodes();
  // Whose phones reach DerbyNext: everything below is only for a race that uses families' phones
  let phones = props.phones;
  const phonesBtn = h('button.dn-btn', { type: 'button' }) as HTMLButtonElement;
  const phonesText = h('div.dn-stack', null);
  const familyCards: HTMLElement[] = [];
  const drawPhones = () => {
    phonesBtn.textContent = phones ? 'Only our own devices' : 'Use families’ phones';
    phonesBtn.className = phones ? 'dn-btn' : 'dn-btn dn-btn-primary';
    clear(phonesText,
      h('p', { style: 'margin:0' }, phones
        ? [h('strong', null, 'Families’ phones: on. '), 'Families can sign up, follow their racers, see shared results and vote on their phones, as you choose below.']
        : [h('strong', null, 'Only our own devices. '), 'Nothing asks families or the audience to use a phone: no sign-up, family pages, family links or codes, shared results or phone voting, and no screen shows a QR code for them. Volunteers’ phones still work.']),
      h('p.dn-kiosk-hint', null, props.hosted
        ? 'Turn this on when you want parents to sign up and follow their own racers from their phones.'
        : 'Use families’ phones only when they can reach this computer: on the venue’s Wi-Fi, or a hosted server.'));
    for (const c of familyCards) c.hidden = !phones;
  };
  phonesBtn.addEventListener('click', () => void busy(phonesBtn, async () => {
    phones = (await act('phones.set', { everyone: !phones })).everyone;
    // What families can do depends on it, so start again from the server's view
    if (phones) location.reload();
    else drawPhones();
  }));
  const phonesCard = h('div.dn-card.dn-stack', { style: 'max-width:720px;margin-bottom:16px' },
    h('h2.dn-section-title', null, 'Phones at the race'), phonesText, h('div.dn-toolbar', null, phonesBtn));
  clear(root, phonesCard, h('div.dn-card.dn-stack', { style: 'max-width:720px' },
    state,
    h('div.dn-qr-card', null, qr, linkBox),
    h('p.dn-kiosk-hint', null, props.signedUp
      ? `${plural(props.signedUp, 'racer')} signed up so far; they're on the Check-In page with everyone else.`
      : 'Racers families add appear on the Check-In page with everyone else.'),
    h('div.dn-toolbar', null, toggle)),
  h('div.dn-card.dn-stack', { style: 'max-width:720px;margin-top:16px' },
    h('h2.dn-section-title', null, 'Results for families'), shareText, h('div.dn-toolbar', null, shareBtn)),
  h('div.dn-card.dn-stack', { style: 'max-width:720px;margin-top:16px' },
    h('h2.dn-section-title', null, 'Family codes on race day'), codesText, h('div.dn-toolbar', null, codesBtn)));
  familyCards.push(...([...root.children] as HTMLElement[]).filter((c) => c !== phonesCard));
  draw();
  drawPhones();
}
