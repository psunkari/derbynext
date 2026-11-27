// /judging: design judging. Browse the cars, give awards to racers (or a
// one-off "ad hoc" award), and run the ballot: open or close voting, set a
// password, choose which awards are on it, and see the votes.

import { act, ask, type Reply } from './calls.ts';
import { action, byId, clear, confirmDialog, dialog, failed, field, h, input, onRaceChange, query, select, toast } from './ui.ts';

interface Award {
  awardid: number; awardname: string; awardtype: string; awardtypeid: number; adhoc: boolean; classid: number; rankid: number;
  racerid: number; firstname: string; lastname: string; carnumber: number | null; ballot_depth?: number;
  'eligible-classids'?: number[]; 'eligible-rankids'?: number[];
}
interface Racer { racerid: number; firstname: string; lastname: string; carnumber: number | string; carname: string;
  partition: string; classid: number; rankid: number; car_photo: string; headshot: string; passed: boolean }
type Tally = Reply<'ballot.results'>['awards'][number];

export function initJudgingPage(_toast?: (msg: string) => void): void {
  const root = byId('dn-judging-root');
  if (!root) return;
  let awards: Award[] = [];
  let racers: Racer[] = [];
  let balloting = 'closed';
  let phones = false;
  let password = '';
  let filter = '';

  const who = (id: number) => racers.find((r) => r.racerid === id);
  const label = (r: Racer) => `${r.carnumber ? `#${r.carnumber} ` : ''}${r.firstname} ${r.lastname}`;
  const eligible = (a: Award, r: Racer) => (!a['eligible-classids'] || a['eligible-classids'].includes(r.classid))
    && (!a['eligible-rankids'] || a['eligible-rankids'].includes(r.rankid));

  const setWinner = async (awardid: number, racerid: number) => {
    try {
      await action('award.winner', { awardid, racerid });
      await load();
    } catch (err) {
      failed(err);
    }
  };

  const racerDialog = (r: Racer) => {
    const held = awards.filter((a) => a.racerid === r.racerid);
    const open = awards.filter((a) => !a.adhoc && !a.racerid && eligible(a, r));
    const give = select([['', 'Choose an award…'], ...open.map((a): [string, string] => [String(a.awardid), a.awardname])], '');
    const adhoc = held.find((a) => a.adhoc);
    const special = input({ value: adhoc?.awardname ?? '', placeholder: 'e.g. Most Sparkles' });
    void dialog({
      title: label(r),
      wide: true,
      body: [
        r.car_photo ? h('img.dn-judging-big', { src: `/${r.car_photo.replace(/^\//, '')}`.replace('/200x200/', '/work/'), alt: '' }) : null,
        h('div.sub', null, [r.carname, r.partition].filter(Boolean).join(' · ')),
        held.filter((a) => !a.adhoc).length
          ? h('div.dn-list', null, held.filter((a) => !a.adhoc).map((a) => h('div.dn-list-item', null, h('div.grow', null, a.awardname),
            h('button.dn-icon-btn', { type: 'button', onclick: async (ev: Event) => {
              (ev.target as HTMLElement).closest('dialog')?.close();
              await setWinner(a.awardid, 0);
            } }, 'Take away'))))
          : h('p', null, 'No awards yet.'),
        open.length ? field('Give an award', give) : null,
        field('Special one-off award (leave empty for none)', special),
      ],
      ok: { label: 'Save', run: async () => {
        if (give.value) await action('award.winner', { awardid: Number(give.value), racerid: r.racerid });
        if (special.value.trim() !== (adhoc?.awardname ?? '')) await action('award.adhoc', { racerid: r.racerid, awardname: special.value.trim() });
        await load();
        toast('Awards updated');
      } },
    });
  };

  const awardRow = (a: Award) => {
    const options: [string, string][] = [['0', 'Nobody yet'], ...racers.filter((r) => r.passed && eligible(a, r))
      .map((r): [string, string] => [String(r.racerid), label(r)])];
    const sel = select(options, String(a.racerid || 0), { onchange: (ev: Event) => setWinner(a.awardid, Number((ev.target as HTMLSelectElement).value)) });
    return h('div.dn-list-item', null,
      h('div.grow', null, h('strong', null, a.awardname), h('div.sub', null, a.awardtype)), sel);
  };

  const results = async () => {
    try {
      const tallies: Tally[] = (await ask('ballot.results')).awards;
      void dialog({
        title: 'Ballot results',
        wide: true,
        body: tallies.length ? tallies.map((t) => h('div.dn-stack', { style: 'gap:6px' }, h('strong', null, t.awardname),
          t.candidates.length
            ? h('div.dn-list', null, t.candidates.map((c) => h('div.dn-list-item', null,
              h('div.grow', null, `#${c.carnumber} ${c.firstname} ${c.lastname}`), h('span.dn-badge', null, `${c.score} vote${c.score === 1 ? '' : 's'}`),
              h('button.dn-btn', { type: 'button', onclick: async (ev: Event) => {
                const winner = racers.find((r) => Number(r.carnumber) === c.carnumber && r.lastname === c.lastname);
                if (!winner) return;
                (ev.target as HTMLElement).closest('dialog')?.close();
                await setWinner(t.awardid, winner.racerid);
                toast(`${t.awardname}: ${c.firstname} ${c.lastname}`);
              } }, 'Give Award'))))
            : h('p.dn-kiosk-hint', null, 'No votes yet.'))) : h('p', null, 'No awards are on the ballot.'),
      });
    } catch (err) {
      failed(err);
    }
  };

  const ballotCard = () => {
    const regular = awards.filter((a) => !a.adhoc);
    // A race without the audience's phones has no ballot: judges give awards above
    if (!phones) {
      return h('div.dn-card.dn-stack', null,
        h('div.dn-page-head', null, h('h2.dn-section-title', null, 'Ballot'), h('span.dn-badge', null, 'No phone voting')),
        h('p', { style: 'margin:0' }, 'This race uses only its own devices, so there’s no voting on phones. Give each design award to its winner above.'),
        h('p.dn-kiosk-hint', null, 'If families’ phones can reach DerbyNext, choose “Everyone’s phones” on Plan the Race or the Families page.'));
    }
    return h('div.dn-card.dn-stack', null,
      h('div.dn-page-head', null, h('h2.dn-section-title', null, 'Ballot'),
        h(`span.dn-badge${balloting === 'open' ? '.ok' : ''}`, null, balloting === 'open' ? 'Voting is open' : 'Voting is closed')),
      h('div.dn-toolbar', null,
        h(`button.dn-btn${balloting === 'open' ? '' : '.dn-btn-primary'}`, { type: 'button', onclick: async () => {
          try {
            await act('ballot.open', { state: balloting === 'open' ? 'closed' : 'open' });
            balloting = balloting === 'open' ? 'closed' : 'open';
            draw();
          } catch (err) {
            failed(err);
          }
        } }, balloting === 'open' ? 'Close Voting' : 'Open Voting'),
        h('button.dn-btn', { type: 'button', onclick: results }, 'See Votes'),
        h('a.dn-btn', { href: 'vote', target: '_blank' }, 'The Ballot')),
      field('Ballot password (optional)', input({ value: password, placeholder: 'None', onchange: async (ev: Event) => {
        password = (ev.target as HTMLInputElement).value;
        await action('settings.write', { ballot_password: password }).catch(failed);
        toast('Password saved');
      } }), 'Voters type this before voting. Show it on a screen as a QR code, or announce it.'),
      h('div.dn-section-label', null, 'Votes each voter gets, per award'),
      regular.length ? h('div.dn-list', null, regular.map((a) => h('div.dn-list-item', null, h('div.grow', null, a.awardname),
        select([['0', 'Not on the ballot'], ...[1, 2, 3, 4, 5].map((n): [string, string] => [String(n), `${n} vote${n === 1 ? '' : 's'}`])],
          String(a.ballot_depth ?? 0), { onchange: async (ev: Event) => {
            await action('award.edit', { awardid: a.awardid, ballot_depth: Number((ev.target as HTMLSelectElement).value) }).catch(failed);
          } })))) : h('p.dn-kiosk-hint', null, 'Add awards on Set Up Awards first.'));
  };

  const draw = () => {
    const q = filter.trim().toLowerCase();
    const shown = racers.filter((r) => r.passed && (!q || label(r).toLowerCase().includes(q)));
    const gallery = h('div.dn-judging-gallery', null, shown.map((r) => {
      const held = awards.filter((a) => a.racerid === r.racerid);
      return h('button.dn-judging-car', { type: 'button', onclick: () => racerDialog(r) },
        r.car_photo ? h('img', { src: `/${r.car_photo.replace(/^\//, '')}`, alt: '', loading: 'lazy' }) : h('div.dn-vote-nophoto', null, 'No car photo'),
        h('div.who', null, h('strong', null, `#${r.carnumber}`), ' ', `${r.firstname} ${r.lastname}`),
        held.length ? h('div.won', null, held.map((a) => `🏆 ${a.awardname}`).join(' · ')) : null);
    }));
    const searchBox = input({ type: 'search', placeholder: 'Find a car', value: filter, oninput: (ev: Event) => {
      filter = (ev.target as HTMLInputElement).value;
      clear(galleryHolder, h('div.dn-judging-gallery'));
      draw();
      document.querySelector<HTMLInputElement>('.dn-judging-search')?.focus();
    } });
    searchBox.classList.add('dn-judging-search');
    const galleryHolder = h('div', null, gallery);
    const regular = awards.filter((a) => !a.adhoc);
    clear(root,
      h('div.dn-coord-grid', null,
        h('div.dn-stack', null,
          h('div.dn-card.dn-stack', null, h('h2.dn-section-title', null, 'Cars'), searchBox,
            h('p.dn-kiosk-hint', null, 'Tap a car to give it an award.'), galleryHolder)),
        h('div.dn-stack', null,
          h('div.dn-card.dn-stack', null,
            h('div.dn-page-head', null, h('h2.dn-section-title', null, 'Awards'), h('a.dn-btn', { href: 'awards-editor' }, 'Set Up Awards')),
            regular.length ? h('div.dn-list', null, regular.map(awardRow)) : h('p.dn-kiosk-hint', null, 'No judged awards yet.'),
            awards.some((a) => a.adhoc) ? [h('div.dn-section-label', null, 'Special awards'),
              h('div.dn-list', null, awards.filter((a) => a.adhoc).map((a) => {
                const r = who(a.racerid);
                return h('div.dn-list-item', null, h('div.grow', null, h('strong', null, a.awardname), h('div.sub', null, r ? label(r) : '')),
                  h('button.dn-icon-btn', { type: 'button', onclick: async () => {
                    if (!r || !await confirmDialog('Remove award?', `Take “${a.awardname}” from ${label(r)}?`, 'Remove', true)) return;
                    await action('award.adhoc', { racerid: r.racerid, awardname: '' }).catch(failed);
                    await load();
                  } }, '✕'));
              }))] : null),
          ballotCard())));
  };

  const load = async () => {
    const [list, rl, settings] = await Promise.all([query('award.list'), query('racer.list'),
      query('settings.list', { key: 'balloting,ballot_password,derbynext-public-phones' })]);
    awards = (list.awards as Award[] | undefined) ?? [];
    racers = (rl.racers as Racer[] | undefined) ?? [];
    const s = (settings.settings ?? {}) as Record<string, string>;
    balloting = s.balloting ?? 'closed';
    password = s.ballot_password ?? '';
    phones = (s['derbynext-public-phones'] ?? '') !== '' && s['derbynext-public-phones'] !== '0';
    draw();
  };
  load().catch(failed);
  onRaceChange((n) => { if (/^(award|racer|photo|ballot)/.test(n) && !document.querySelector('dialog[open]')) void load(); }, 800);
}
