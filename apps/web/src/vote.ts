// /vote: the award ballot, for voters' phones. Pick an award, then tap cars
// to vote for them (up to the award's limit). Votes are saved as they're made.

import { act, ask } from './calls.ts';
import { ApiError, action, byId, clear, dialog, failed, h, input, query } from './ui.ts';

interface Props {
  open: boolean;
  phones?: boolean;
  subgroups: boolean;
  awards: { awardid: number; name: string; classids: number[]; rankids: number[] }[];
  cars: { racerid: number; carnumber: string; classid: number; group: string; rankid: number; subgroup: string;
    thumb: string | null; photo: string | null }[];
}
type Ballot = Record<string, { max_votes?: number; votes: number[] }>;

export function initVotePage(): void {
  const root = byId('dn-vote-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as Props;
  const cars = new Map(props.cars.map((c) => [c.racerid, c]));
  let ballot: Ballot = {};
  let password = '';

  const carTile = (racerid: number, small = false) => {
    const car = cars.get(racerid);
    return h(`div.dn-vote-car${small ? '.small' : ''}`, null,
      car?.thumb ? h('img', { src: car.thumb, alt: '' }) : h('div.dn-vote-nophoto', null, 'No photo'),
      h('div.carno', null, car?.carnumber ?? '?'));
  };

  const draw = () => {
    const awards = props.awards.filter((a) => ballot[String(a.awardid)]?.max_votes);
    if (awards.length === 0) {
      clear(root, h('div.dn-card.dn-empty', null, 'There are no awards to vote on right now.'));
      return;
    }
    clear(root,
      h('p.dn-vote-hint', null, 'Tap an award, then tap the cars you want to vote for.'),
      awards.map((award) => {
        const entry = ballot[String(award.awardid)]!;
        const max = entry.max_votes ?? 1;
        return h('button.dn-vote-award', { type: 'button', onclick: () => pick(award) },
          h('div.name', null, award.name),
          h('div.sub', null, entry.votes.length
            ? `You voted for ${entry.votes.length} of ${max}`
            : `Vote for up to ${max}`),
          entry.votes.length ? h('div.dn-vote-picks', null, entry.votes.map((id) => carTile(id, true))) : null);
      }));
  };

  const pick = (award: Props['awards'][number]) => {
    const entry = ballot[String(award.awardid)]!;
    const max = entry.max_votes ?? 1;
    const status = h('div.dn-vote-status');
    const eligible = props.cars.filter((c) => award.classids.includes(c.classid) && award.rankids.includes(c.rankid));
    const tiles = new Map<number, HTMLElement>();
    const refresh = () => {
      status.textContent = `${entry.votes.length} of ${max} chosen`
        + (entry.votes.length >= max ? ' — tap a chosen car to change your vote' : '');
      for (const [id, tile] of tiles) tile.classList.toggle('chosen', entry.votes.includes(id));
    };
    const toggle = async (racerid: number) => {
      const before = entry.votes.slice();
      if (entry.votes.includes(racerid)) entry.votes = entry.votes.filter((v) => v !== racerid);
      else if (entry.votes.length < max) entry.votes.push(racerid);
      else if (max === 1) entry.votes = [racerid];
      else return;
      refresh();
      try {
        await act('vote.cast', { awardid: award.awardid, votes: entry.votes });
      } catch (err) {
        entry.votes = before;
        refresh();
        failed(err);
      }
    };
    const grid = h('div.dn-vote-grid', null, eligible.map((car) => {
      const tile = h('div.dn-vote-choice', null,
        h('button.pick', { type: 'button', 'aria-label': `Car ${car.carnumber}`, onclick: () => toggle(car.racerid) },
          carTile(car.racerid),
          h('div.group', null, props.subgroups ? `${car.group} · ${car.subgroup}` : car.group),
          h('div.check', null, '✓')),
        car.photo ? h('button.dn-icon-btn.zoom', { type: 'button', 'aria-label': 'Bigger photo',
          onclick: () => zoom(car.racerid) }, '⤢') : null);
      tiles.set(car.racerid, tile);
      return tile;
    }));
    refresh();
    void dialog({
      title: award.name,
      wide: true,
      cancel: 'Done',
      body: [status, eligible.length ? grid : h('div.dn-empty', null, 'No cars can win this award.')],
    }).then(draw);
  };

  const zoom = (racerid: number) => {
    const car = cars.get(racerid)!;
    void dialog({ title: `Car ${car.carnumber}`, wide: true,
      body: h('img.dn-vote-big', { src: car.photo ?? '', alt: `Car ${car.carnumber}` }) });
  };

  const askPassword = (wrong: boolean) => {
    const pw = input({ type: 'password', autocomplete: 'off' });
    clear(root, h('form.dn-card.dn-stack.dn-vote-password', {
      onsubmit: (ev: Event) => {
        ev.preventDefault();
        password = pw.value;
        void load();
      },
    }, h('h2', null, 'Ballot password'),
    h('p', null, wrong ? "That isn't the ballot password. Please try again." : 'Please enter the password for the ballot.'),
    pw, h('button.dn-btn.dn-btn-primary', { type: 'submit' }, 'Continue')));
    pw.focus();
  };

  const load = async () => {
    try {
      ballot = (await ask('ballot.get', { password })).ballot;
      draw();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'password') askPassword(password !== '');
      else clear(root, h('div.dn-card.dn-empty', null, err instanceof Error ? err.message : String(err)));
    }
  };

  if (props.phones === false) {
    clear(root, h('div.dn-card.dn-empty', null, h('h2', null, 'No voting on phones'),
      h('p', null, 'This race doesn’t use phones for voting. The judges choose the winners.')));
    return;
  }
  if (props.open) void load();
  else clear(root, h('div.dn-card.dn-empty', null, h('h2', null, 'Voting is closed'),
    h('p', null, 'This page will open the ballot as soon as voting starts.')));

  // Reload when voting opens or closes
  setInterval(async () => {
    try {
      const reply = await query('settings.list', { key: 'balloting' });
      const open = ((reply.settings as Record<string, string> | undefined)?.balloting ?? 'closed') === 'open';
      if (open !== props.open) location.reload();
    } catch {
      // Try again next time
    }
  }, 5000);
}
