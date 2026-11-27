// /practice: start and end the practice derby, and what to try while it's on.

import { act } from './calls.ts';
import { action, busy, byId, clear, getJson, h } from './ui.ts';

interface PracticeReply { state: '' | 'on' | 'done'; racers: number; raceStarted: boolean; groups: string[] }

function tryStep(title: string, detail: string, link?: { label: string; href: string }): HTMLElement {
  return h('li', null,
    h('div', { style: 'font-weight:600' }, title),
    h('div.dn-muted', null, detail),
    link ? h('a', { href: link.href, style: 'font-size:13px;color:var(--dn-link)' }, `${link.label} →`) : null);
}

export async function initPracticePage(): Promise<void> {
  const root = byId('dn-practice-root');
  if (!root) return;
  const data = await getJson<PracticeReply>('api/practice');

  if (data.state === 'on') {
    const end = h('button.dn-btn.dn-btn-primary', { type: 'button' }, 'End practice') as HTMLButtonElement;
    end.addEventListener('click', () => void busy(end, async () => {
      await act('practice.end', {});
      location.href = './';
    }));
    clear(root,
      h('div.dn-card.dn-stack', { style: 'max-width:680px' },
        h('h2', { style: 'margin:0;font-size:16px' }, 'Things to try'),
        h('ol.dn-practice-steps', null,
          tryStep('Check in a racer', 'Find a pretend racer and check them in, or take a check-in back.',
            { label: 'Check-in', href: 'checkin' }),
          tryStep('Put a screen up', 'Open the screen address on a TV, tablet or second window and watch it follow the race.',
            { label: 'Screens', href: 'kiosk-dashboard' }),
          tryStep('Run some heats', 'Make the racing order and start racing. The pretend timer finishes each heat by itself.',
            { label: 'Race Console', href: 'coordinator' }),
          tryStep('Fix a mistake', 'Check in the wrong racer, discard a heat or rerun one, then press Undo on the message that pops up.'),
          tryStep('Hand out awards', 'Reveal a winner on the screen.', { label: 'Present awards', href: 'awards' })),
        h('p', { style: 'margin:0;font-size:13px;color:var(--dn-muted)' },
          'When you end practice, the pretend racers, results and timer go away, and the race is exactly as it was before.'),
        h('div.dn-toolbar', null, end)));
    return;
  }

  const start = h('button.dn-btn.dn-btn-primary', { type: 'button' }, 'Start practice') as HTMLButtonElement;
  start.addEventListener('click', () => void busy(start, async () => {
    await act('practice.start', {});
    location.reload();
  }));
  if (data.raceStarted) start.disabled = true;
  clear(root,
    h('div.dn-card.dn-stack', { style: 'max-width:680px' },
      data.state === 'done' ? h('div.dn-callout', null, 'You have practiced already. You can run it again any time before racing.') : null,
      data.raceStarted ? h('div.dn-callout', null, 'The race has started, so it is too late to practice.') : null,
      h('p', { style: 'margin:0' },
        `Practice adds pretend racers to ${data.groups.length ? data.groups.join(', ') : 'a practice group'}, checks them in, `
        + 'and turns on a pretend timer, so you can run heats without a track. Every page shows a practice banner while it is on.'),
      h('p', { style: 'margin:0;color:var(--dn-muted);font-size:13px' },
        data.racers > 0
          ? `Your ${data.racers} real racers are safe: when practice ends, the race goes back exactly as it is now.`
          : 'When practice ends, the race goes back exactly as it is now.'),
      h('div.dn-toolbar', null, start)));
}
