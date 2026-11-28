// /scenes: make and edit scenes. A scene says what each named screen shows
// (Main, and any others added); applying it on the Screens switches them all.

import { displaySettings } from './kiosk-settings.ts';
import { kioskPreviewUrl, pageLabel } from './kiosks.ts';
import type { KiosksResponse, SceneItem } from './types.ts';
import { action, byId, clear, confirmDialog, dialog, failed, field, getJson, h, input, select } from './ui.ts';

export function initScenesPage(): void {
  const root = byId('dn-scenes-root');
  if (!root) return;
  let data: KiosksResponse;
  let sceneid = Number(new URLSearchParams(location.search).get('scene') ?? '') || 0;
  const extraNames: string[] = [];
  const previews = new Set<string>();

  const names = () => {
    const all = [...data.screenNames];
    for (const n of extraNames) if (!all.includes(n)) all.push(n);
    if (!all.includes('Main')) all.unshift('Main');
    return all;
  };

  const setKiosk = async (scene: SceneItem, name: string, page: string, params?: Record<string, unknown>) => {
    try {
      await action('scene.setkiosk', {
        sceneid: scene.sceneid, kiosk_name: name, page: page || '0',
        ...(page && params ? { params: JSON.stringify(params) } : {}),
      });
      await load(true);
    } catch (err) {
      failed(err);
    }
  };

  const screenCard = (scene: SceneItem, name: string) => {
    const assigned = scene.kiosks.find((k) => k.name === name);
    const page = assigned?.page ?? '';
    const options: [string, string][] = [['', 'Nothing (leave as is)'],
      ...data.pages.map((p): [string, string] => [p.full, pageLabel(p.brief)])];
    const chooser = select(options, page, {
      onchange: (ev: Event) => setKiosk(scene, name, (ev.target as HTMLSelectElement).value, {}),
    });
    const settings = page
      ? displaySettings({ name, address: name, page, pageName: assigned?.pageName ?? '', parameters: assigned?.parameters ?? {},
        age: 0, reload: false }, data, (params) => void setKiosk(scene, name, page, params))
      : null;
    const key = `${scene.sceneid}|${name}`;
    const showing = previews.has(key);
    return h('div.dn-card.dn-stack', { style: 'gap:10px' },
      h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px' },
        h('strong', null, name),
        page ? h('button.dn-btn', { type: 'button', onclick: () => {
          if (showing) previews.delete(key);
          else previews.add(key);
          draw();
        } }, showing ? 'Hide Preview' : 'Preview') : null),
      field('Shows', chooser),
      settings,
      page && showing ? h('div.dn-kiosk-preview', null,
        h('iframe', { src: kioskPreviewUrl(page, assigned?.parameters ?? {}), title: `Preview of ${name}` })) : null);
  };

  const newScene = () => {
    const name = input({ placeholder: 'e.g. Awards' });
    void dialog({
      title: 'New scene',
      body: field('Name', name),
      ok: {
        label: 'Make Scene',
        run: async () => {
          const n = name.value.trim();
          if (!n) throw new Error('Give the scene a name.');
          if (data.scenes.some((s) => s.name.toLowerCase() === n.toLowerCase())) throw new Error(`There's already a scene called ${n}.`);
          const reply = await action('scene.add', { name: n });
          sceneid = Number(reply['scene-id']) || sceneid;
          await load(true);
        },
      },
    });
  };

  const addScreen = () => {
    const name = input({ placeholder: 'e.g. Aux3' });
    void dialog({
      title: 'Add a screen name',
      body: [h('p', null, 'Scenes find screens by name. Name a screen the same on the Screens to have it follow scenes.'),
        field('Screen name', name)],
      ok: {
        label: 'Add',
        run: () => {
          const n = name.value.trim();
          if (!n) throw new Error('Give the screen a name.');
          if (names().some((x) => x.toLowerCase() === n.toLowerCase())) throw new Error(`${n} is already listed.`);
          extraNames.push(n);
          draw();
        },
      },
    });
  };

  const isStandalone = location.pathname.endsWith('/scenes');

  const draw = () => {
    if (!data.scenes.some((s) => s.sceneid === sceneid)) sceneid = data.scenes[0]?.sceneid ?? 0;
    const scene = data.scenes.find((s) => s.sceneid === sceneid);
    const tabs = h('div.dn-tabs', null, data.scenes.map((s) =>
      h(`button${s.sceneid === sceneid ? '.active' : ''}`, { type: 'button', onclick: () => {
        sceneid = s.sceneid;
        if (isStandalone) history.replaceState(null, '', `?scene=${s.sceneid}`);
        draw();
      } }, s.name)));
    clear(root,
      h('div.dn-toolbar', null,
        h('button.dn-btn.dn-btn-primary', { type: 'button', onclick: newScene }, 'New Scene'),
        h('button.dn-btn', { type: 'button', onclick: addScreen }, 'Add Screen Name'),
        scene ? h('button.dn-btn.dn-btn-danger', { type: 'button', onclick: async () => {
          if (!await confirmDialog('Delete scene?', `Delete the ${scene.name} scene?`, 'Delete', true)) return;
          try {
            await action('scene.delete', { sceneid: scene.sceneid });
            await load(true);
          } catch (err) {
            failed(err);
          }
        } }, 'Delete Scene') : null),
      data.scenes.length ? tabs : null,
      scene
        ? h('div.dn-grid', null, names().map((n) => screenCard(scene, n)))
        : h('div.dn-card.dn-empty', null, 'There are no scenes yet. Make one to get started.'));
  };

  const load = async (notify = false) => {
    data = await getJson<KiosksResponse>('api/kiosks');
    draw();
    if (notify) window.dispatchEvent(new CustomEvent('dn:state'));
  };
  load().catch(failed);
}
