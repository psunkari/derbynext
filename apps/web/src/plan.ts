// /plan: plan the race by answering questions (which club, lanes, timer,
// groups, runs, scoring, trophies) instead of visiting the settings pages.
// Shows how long racing will take as the answers change.

import { act } from './calls.ts';
import { action, busy, byId, checkbox, clear, failed, field, getJson, h, input, plural, select, toast } from './ui.ts';

interface Club { key: string; name: string; event: string; unit: string; group: string; groups: string[] }
type TimerKind = 'this-computer' | 'browser' | 'none';
interface PlanState {
  done: boolean; club: string; event: string; lanes: number; timer: TimerKind; groups: string[];
  runsPerLane: number; scoring: 'times' | 'points'; groupTrophies: number; overallTrophies: number; designAwards?: string[];
  racers: Record<string, number>;
  phones?: 'everyone' | 'ours';
  nameStyle?: 'initial' | 'full';
}
interface CopyableRace { id: string; label: string }
interface PlanReply {
  plan: PlanState; clubs: Club[]; designAwards?: string[]; estimate: { heatSeconds: number; measured: boolean };
  totalRacers?: number;
  copyableRaces?: CopyableRace[];
  /** A hosted race: its time zone, and the ones to choose from, plus its race date. */
  hosted?: { timeZone: string; timeZones: string[]; raceDate?: string };
}

/** Heats for a group: every car races each lane `runs` times; a small group still fills every lane once per run. */
export function heatsFor(racers: number, lanes: number, runs: number): number {
  return racers > 0 ? runs * Math.max(racers, lanes) : 0;
}

export function minutesText(minutes: number): string {
  if (minutes < 60) return plural(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${plural(hours, 'hour')}${rest ? ` ${plural(rest, 'minute')}` : ''}`;
}

function choice<T extends string>(name: string, options: [T, string, string?][], value: T, onChange: (v: T) => void): HTMLElement {
  return h('div.dn-choices', { role: 'radiogroup' }, options.map(([v, label, hint]) => {
    const radio = h('input', { type: 'radio', name, value: v, checked: v === value });
    radio.addEventListener('change', () => { if (radio.checked) onChange(v); });
    return h('label.dn-choice', null, radio, h('span', null, h('strong', null, label), hint ? h('small', null, hint) : null));
  }));
}

export async function initPlanPage(): Promise<void> {
  const root = byId('dn-plan-root');
  if (!root) return;
  let reply: PlanReply;
  try {
    reply = await getJson<PlanReply>('api/plan');
  } catch (err) {
    failed(err);
    return;
  }
  const { clubs, estimate } = reply;
  const plan = { ...reply.plan, groups: [...reply.plan.groups] };
  const racersIn = (g: string) => reply.plan.racers[g] ?? 0;
  const clubOf = (key: string) => clubs.find((c) => c.key === key) ?? clubs.at(-1)!;
  let eventEdited = plan.event !== clubOf(plan.club).event;
  let groupsEdited = reply.plan.done || plan.groups.some((g) => racersIn(g) > 0);

  // ---- Who's racing ----
  const eventName = input({ value: plan.event, maxlength: 60 });
  eventName.addEventListener('input', () => { eventEdited = true; plan.event = eventName.value; });
  const clubPick = choice('club', clubs.map((c) => [c.key, c.name, c.key === 'other' ? 'Name your own groups' : c.groups.join(', ')]),
    plan.club, (key) => {
      plan.club = key;
      const club = clubOf(key);
      if (!eventEdited) eventName.value = plan.event = club.event;
      if (!groupsEdited) {
        plan.groups = [...club.groups];
        drawGroups();
      }
      groupWord.textContent = club.group.toLowerCase();
      draw();
    });

  // ---- Groups ----
  const groupWord = h('span', null, clubOf(plan.club).group.toLowerCase());
  const groupList = h('ol.dn-plan-groups');
  const newGroup = input({ placeholder: 'Add a group', maxlength: 40 });
  const addGroup = () => {
    const name = newGroup.value.trim();
    if (name && !plan.groups.includes(name)) {
      plan.groups.push(name);
      groupsEdited = true;
      drawGroups();
      draw();
    }
    newGroup.value = '';
    newGroup.focus();
  };
  newGroup.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addGroup(); } });
  const drawGroups = () => {
    clear(groupList, plan.groups.length === 0 ? h('li.dn-kiosk-hint', null, 'No groups yet: add the first one below.') : null,
      plan.groups.map((g, i) => {
        const n = racersIn(g);
        const up = h('button.dn-btn.dn-btn-sm', { type: 'button', 'aria-label': `Move ${g} up`, disabled: i === 0 }, '↑');
        up.addEventListener('click', () => {
          plan.groups.splice(i - 1, 0, ...plan.groups.splice(i, 1));
          groupsEdited = true;
          drawGroups();
        });
        const remove = h('button.dn-btn.dn-btn-sm', { type: 'button', 'aria-label': `Remove ${g}`, disabled: n > 0,
          title: n > 0 ? 'It has racers, so it stays' : '' }, 'Remove');
        remove.addEventListener('click', () => {
          plan.groups.splice(i, 1);
          groupsEdited = true;
          drawGroups();
          draw();
        });
        return h('li', null, h('span.dn-plan-group-num', null, `${i + 1}.`), h('span.dn-plan-group-name', null, g),
          h('span.dn-kiosk-hint', null, n > 0 ? plural(n, 'racer') : ''), up, remove);
      }));
  };

  // ---- Track and timer ----
  const lanes = select(Array.from({ length: 12 }, (_, i): [string, string] => [String(i + 1), String(i + 1)]), String(plan.lanes));
  lanes.addEventListener('change', () => { plan.lanes = Number(lanes.value); drawRuns(); draw(); });
  const hosted = reply.hosted;
  const timerPick = choice<TimerKind>('timer', [
    // A hosted server is far from the track: the timer plugs into a laptop there
    ...(hosted ? [] : [['this-computer', 'Plugged into this computer', 'DerbyNext finds it on its own'] as [TimerKind, string, string]]),
    ['browser', 'Plugged into a laptop by the track', 'Open the Browser Timer page there, in Chrome or Edge'],
    ['none', 'No timer', 'Tap each heat\'s finishing order on a phone at the finish line'],
  ], plan.timer, (v) => { plan.timer = v; drawScoring(); });

  // ---- Hosted: the race's time zone and date ----
  const timeZone = hosted
    ? select(hosted.timeZones.map((z): [string, string] => [z, z.replace(/_/g, ' ')]), hosted.timeZone)
    : null;
  const raceDate = hosted ? input({ type: 'date', value: hosted.raceDate ?? '' }) : null;

  // ---- Racer name privacy on screens & standings ----
  plan.nameStyle ??= 'initial';
  const nameStylePick = choice<'initial' | 'full'>('name_style', [
    ['initial', 'First name and last initial (recommended)', 'Shows “Maya C.” on TVs, projectors, and standings for youth privacy; Check-In and personal certificates still use full names'],
    ['full', 'First and last name', 'Shows full last names on venue screens and standings'],
  ], plan.nameStyle, (v) => { plan.nameStyle = v; });

  // ---- Phones at the race: a question about the network ----
  plan.phones ??= 'ours';
  const phonesPick = choice<'everyone' | 'ours'>('phones', [
    ['everyone', 'Everyone’s phones', 'Venue Wi-Fi open to families, or a hosted server: families sign up, follow their racers and vote on their phones'],
    ['ours', 'Only our own devices', 'No network, or one only volunteers and the screens join (a laptop’s or a Raspberry Pi’s own Wi-Fi): nothing asks families to use a phone'],
  ], plan.phones, (v) => { plan.phones = v; });

  // ---- Racing ----
  const runs = select([], String(plan.runsPerLane));
  const drawRuns = () => {
    clear(runs, [1, 2, 3].map((n) => h('option', { value: String(n), selected: n === plan.runsPerLane },
      `${n === 1 ? 'Once' : n === 2 ? 'Twice' : 'Three times'} in every lane (${plural(n * plan.lanes, 'run')} each)`)));
  };
  runs.addEventListener('change', () => { plan.runsPerLane = Number(runs.value); draw(); });
  const scoringPick = choice<'times' | 'points'>('scoring', [
    ['times', 'Fastest times', 'Each car\'s average time decides'],
    ['points', 'Points', 'Points for each finishing place, for tracks without a precise timer'],
  ], plan.scoring, (v) => { plan.scoring = v; });
  const noTimerNote = h('p.dn-kiosk-hint', null, 'With no timer there are no times, so racing is scored by points for each finishing place.');
  // Without a timer there are only places, so points it is.
  const drawScoring = () => {
    const none = plan.timer === 'none';
    if (none) plan.scoring = 'points';
    for (const radio of scoringPick.querySelectorAll<HTMLInputElement>('input')) {
      radio.checked = radio.value === plan.scoring;
      radio.disabled = none && radio.value === 'times';
    }
    noTimerNote.hidden = !none;
  };

  // ---- Trophies ----
  const trophies = (value: number) => select([0, 1, 2, 3, 4, 5].map((n): [string, string] => [String(n), String(n)]), String(value));
  const groupTrophies = trophies(plan.groupTrophies);
  const overallTrophies = trophies(plan.overallTrophies);
  // A new plan offers the first three design awards; a saved one keeps its choice
  const chosen = new Set(reply.plan.done ? plan.designAwards ?? [] : (reply.designAwards ?? []).slice(0, 3));
  const designPick = h('div.dn-plan-awards', null, (reply.designAwards ?? []).map((name) => {
    const cb = checkbox(name, chosen.has(name));
    cb.box.addEventListener('change', () => { if (cb.box.checked) chosen.add(name); else chosen.delete(name); });
    return cb.label;
  }));

  // ---- How long ----
  const howLong = h('div.dn-plan-estimate');
  const draw = () => {
    const counts = plan.groups.map((g) => racersIn(g));
    const known = counts.some((n) => n > 0);
    const per = known ? counts : plan.groups.map(() => 10);
    const heats = per.reduce((sum, n) => sum + heatsFor(n, plan.lanes, plan.runsPerLane), 0);
    const minutes = Math.ceil((heats * estimate.heatSeconds) / 60);
    const racers = per.reduce((a, b) => a + b, 0);
    clear(howLong,
      h('div.dn-plan-estimate-big', null, plan.groups.length ? `About ${minutesText(minutes)} of racing` : 'Add groups to see how long racing takes'),
      plan.groups.length ? h('p', null,
        `${known ? '' : 'For example, with 10 racers in each group: '}${plural(racers, 'car')}, ${plural(heats, 'heat')} `
        + `at about ${estimate.heatSeconds} seconds a heat${estimate.measured ? ' (your race\'s own pace)' : ''}. `
        + 'Allow time for check-in, breaks and awards too.') : null);
  };

  const save = h('button.dn-btn.dn-btn-primary', { type: 'button' }, reply.plan.done ? 'Save Plan' : 'Save and Continue');
  save.addEventListener('click', () => void busy(save, async () => {
    try {
      const r = await act('plan.save', {
        club: plan.club, event: eventName.value.trim(), lanes: plan.lanes, timer: plan.timer,
        groups: plan.groups.join('\n'), runs: plan.runsPerLane, scoring: plan.scoring,
        group_trophies: Number(groupTrophies.value), overall_trophies: Number(overallTrophies.value),
        design_awards: (reply.designAwards ?? []).filter((n) => chosen.has(n)).join('\n'),
        phones: plan.phones ?? 'ours',
        name_style: plan.nameStyle ?? 'initial',
        ...(timeZone ? { time_zone: timeZone.value } : {}),
        ...(raceDate ? { race_date: raceDate.value } : {}),
      });
      const kept = (r['kept'] as string[] | undefined) ?? [];
      toast(kept.length ? `Saved. ${kept.join(', ')} still ${kept.length === 1 ? 'has' : 'have'} racers, so stayed.` : 'Plan saved', kept.length ? 'warn' : 'ok');
      setTimeout(() => { location.href = './'; }, kept.length ? 2500 : 700);
    } catch (err) {
      failed(err);
    }
  }));

  drawScoring();
  const card = (title: string, ...children: (HTMLElement | null)[]) =>
    h('section.dn-card.dn-stack', null, h('h2.dn-section-title', null, title), ...children);

  let copyCard: HTMLElement | null = null;
  if ((reply.totalRacers ?? 0) === 0) {
    const copyable = reply.copyableRaces ?? [];
    const srcSel = copyable.length
      ? select(copyable.map((r): [string, string] => [r.id, r.label]), copyable[0]!.id)
      : null;
    const fileIn = h('input', { type: 'file', accept: '.sqlite,.db,.zip', hidden: true });
    fileIn.addEventListener('change', () => {
      const f = fileIn.files?.[0];
      fileIn.value = '';
      if (!f) return;
      const fd = new FormData();
      fd.set('file', f, f.name);
      void fetch('api/race/copy-setup', { method: 'POST', body: fd })
        .then(async (r) => {
          const d = await r.json() as { ok?: boolean; groups?: number; awards?: number; message?: string };
          if (!r.ok || !d.ok) throw new Error(d.message || 'Could not copy setup.');
          toast(`Copied ${plural(d.groups ?? 0, 'group')} and ${plural(d.awards ?? 0, 'award')}`);
          setTimeout(() => location.reload(), 600);
        })
        .catch(failed);
    });
    copyCard = h('section.dn-card.dn-stack', null,
      h('div', { style: 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px' },
        h('div', null,
          h('strong', null, 'Have last year’s race?'),
          h('div.dn-kiosk-hint', null, 'Copy groups, custom awards, scenes, and track settings in one step (no racers or results).')),
        h('div.dn-toolbar', null,
          srcSel,
          srcSel ? h('button.dn-btn', { type: 'button', onclick: () => {
            void fetch('api/race/copy-setup', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ source: srcSel.value }),
            })
              .then(async (r) => {
                const d = await r.json() as { ok?: boolean; groups?: number; awards?: number; message?: string };
                if (!r.ok || !d.ok) throw new Error(d.message || 'Could not copy setup.');
                toast(`Copied ${plural(d.groups ?? 0, 'group')} and ${plural(d.awards ?? 0, 'award')}`);
                setTimeout(() => location.reload(), 600);
              })
              .catch(failed);
          } }, 'Copy Setup') : null,
          h('button.dn-btn', { type: 'button', onclick: () => fileIn.click() }, 'From .zip / .sqlite…'),
          fileIn)));
  }

  clear(root,
    copyCard,
    card('Who is racing?', clubPick, field('What is the event called?', eventName),
      h('div', null, h('div.dn-field-label', null, 'Racer names on screens & standings'), nameStylePick),
      raceDate ? field('When is the race?', raceDate, 'Photos, videos and sign-ups are deleted 30 days after the race date.') : null,
      timeZone ? field('Which time zone is the race in?', timeZone) : null),
    card('Groups', h('p.dn-kiosk-hint', null, 'Racers race and win trophies in their ', groupWord, '. The order here is the racing order.'),
      groupList, h('div.dn-toolbar', null, newGroup, (() => {
        const b = h('button.dn-btn', { type: 'button' }, 'Add');
        b.addEventListener('click', addGroup);
        return b;
      })()),
      h('p.dn-kiosk-hint', null, 'Need subgroups, Grand Finals, or custom group labels? ',
        h('a', { href: 'racing-groups', style: 'color:var(--dn-link)' }, 'Advanced Groups & Finals'), '.')),
    card('The track', field('How many lanes?', lanes), h('div', null, h('div.dn-field-label', null, 'Where is the timer?'), timerPick)),
    card('Phones at the race', h('div', null, h('div.dn-field-label', null, 'Whose phones can reach DerbyNext?'), phonesPick),
      h('p.dn-kiosk-hint', null, 'Volunteers’ phones (Mobile Check-In, the finish line, judging) work either way. You can change this later on the Families page.')),
    card('Racing', field('Each car races', runs), h('div', null, h('div.dn-field-label', null, 'Who wins?'), scoringPick, noTimerNote)),
    card('Trophies', h('div.dn-form-row', null, field('For the fastest in each group', groupTrophies), field('For the fastest overall', overallTrophies)),
      h('div', null, h('div.dn-field-label', null, 'Design awards (judges pick the winners)'), designPick),
      h('p.dn-kiosk-hint', null, 'Trophies for the fastest come from the results by themselves. Manage or add custom awards on ',
        h('a', { href: 'awards?tab=setup', style: 'color:var(--dn-link)' }, 'Awards'), '.')),
    h('section.dn-card.dn-stack.dn-plan-summary', null, howLong, h('div.dn-toolbar', null, save, h('a.dn-btn', { href: './' }, 'Cancel'))));
  drawGroups();
  drawRuns();
  draw();
}
