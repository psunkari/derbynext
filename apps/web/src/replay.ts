// /replay and /camera: instant replay.
//
// /replay runs on the computer driving the hall's big screen. It records
// the last few seconds from a camera (on this computer, or a phone running
// /camera), shows a kiosk page full screen, and when a heat finishes slides
// the slow-motion replay over it. The replay engine does the media
// work (website/js/circular-frame-buffer.js, video-capture.js, and the
// WebRTC signaling in viewer-/camera-signaling.js); this is its page.
//
// /camera turns a phone or laptop into a remote camera for /replay.

import { act } from './calls.ts';
import { action, byId, checkbox, clear, field, h, input, select } from './ui.ts';

interface Recorder {
  start_recording(): void;
  stop_recording(): void;
  set_recording_length(ms: number): void;
  on_resize(cb: (w: number, hgt: number) => void): void;
  playback(canvas: HTMLCanvasElement, count: number, rate: number,
    onPreCanvas: (c: HTMLCanvasElement) => void, onFirstDone: () => void, onDone: () => void): void;
}
declare const CircularFrameBuffer: new (stream: MediaStream, lengthMs: number) => Recorder;
declare const VideoCapture: new (stream: MediaStream) => { stop(cb: (blob: Blob | null) => void): void };
declare const RemoteCamera: new (id: string, ideal: { width: number; height: number }, onStream: (s: MediaStream) => void) => { close(): void };
declare const MessagePoller: new (id: string, onMessage: (msg: { cmd: string }) => void, topics: string[]) => unknown;
declare const ViewClientManager: new (onAdd: () => void) => { setstream(s: MediaStream): void; ideal(): { width: number; height: number } };
declare function make_id_string(stem: string): string;

const REMOTE = 'remote';

/** The cameras on this device, as select options (plus a remote camera). */
async function cameraChoices(includeRemote: boolean): Promise<[string, string][]> {
  const out: [string, string][] = [];
  if (navigator.mediaDevices) {
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    for (const [i, d] of devices.filter((x) => x.kind === 'videoinput').entries()) out.push([d.deviceId, d.label || `Camera ${i + 1}`]);
  }
  if (includeRemote) out.push([REMOTE, 'Remote camera (a phone running the Camera page)']);
  return out;
}

function stopStream(video: HTMLVideoElement): void {
  const stream = video.srcObject as MediaStream | null;
  for (const t of stream?.getTracks() ?? []) t.stop();
  video.srcObject = null;
}

function cameraWarning(): HTMLElement | null {
  if (navigator.mediaDevices) return null;
  const https = `https://${location.host}${location.pathname}`;
  return h('div.dn-callout', null, h('strong', null, 'This browser won\'t give the page a camera.'),
    location.protocol === 'http:' ? [' Cameras need a secure page: try ', h('a', { href: https }, https), '.'] : null);
}

export function initReplayPage(): void {
  const root = byId('dn-replay-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as { kioskUrl: string; websocketUrl: string; uploadVideos: boolean };
  (window as unknown as { g_websocket_url: string }).g_websocket_url = props.websocketUrl;
  const uploadVideos = props.uploadVideos && typeof window.MediaRecorder !== 'undefined';
  const options = { count: 2, rate: 50, length: 4000 };
  let recorder: Recorder | null = null;
  let remote: { close(): void } | null = null;
  let videoRoot = '';
  let preempted = false;
  let replayTimer = 0;

  const preview = h('video.dn-replay-preview', { autoplay: true, muted: true, playsinline: true });
  const waiting = h('p.dn-kiosk-hint', { hidden: true }, 'Waiting for the remote camera to connect…');
  const streamInfo = h('p.dn-kiosk-hint', { hidden: true });
  const camera = select([['', 'Looking for cameras…']]);
  const kioskUrl = input({ value: props.kioskUrl });
  const delay = input({ type: 'number', min: 0, step: 0.1, value: '0' });
  const fullscreen = checkbox('Go full screen', true);
  const interior = h('iframe.dn-replay-full', { hidden: true, title: 'Screen display' });
  const shield = h('div.dn-replay-full.dn-replay-shield', { hidden: true, title: 'Click for replay set-up; right-click to test a replay' });
  const canvas = h('canvas.dn-replay-full');
  const playback = h('div.dn-replay-full.dn-replay-playback', null, canvas);
  const setup = h('div.dn-replay-setup');

  const parseOptions = (cmd: string) => {
    const [, length, count, rate] = cmd.split(' ');
    options.length = Number.parseInt(length ?? '', 10) || options.length;
    options.count = Number.parseInt(count ?? '', 10) || options.count;
    options.rate = Number.parseInt(rate ?? '', 10) || options.rate;
    recorder?.set_recording_length(options.length);
  };
  const tellKiosk = (msg: string) => interior.contentWindow?.postMessage(msg, '*');

  const upload = async (name: string, blob: Blob | null) => {
    if (!blob) return;
    const form = new FormData();
    form.append('video', blob, `${name}.mkv`);
    await action('video.upload', form).catch((err) => console.log('video upload failed', err));
  };

  const startPlayback = (name: string, doUpload: boolean) => {
    if (!recorder) return;
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    tellKiosk('replay-started');
    playback.classList.add('showing');
    let capture: InstanceType<typeof VideoCapture> | null = null;
    recorder.playback(canvas, options.count, options.rate,
      (pre) => { if (doUpload && name) capture = new VideoCapture(pre.captureStream()); },
      () => {
        if (capture) {
          capture.stop((blob) => void upload(name, blob));
          capture = null;
        }
      },
      () => {
        playback.classList.remove('showing');
        tellKiosk('replay-ended');
        recorder?.start_recording();
      });
  };

  const replay = (name: string) => {
    if (!recorder) return;
    const doUpload = uploadVideos;
    clearTimeout(replayTimer);
    replayTimer = 0;
    recorder.stop_recording();
    const wait = (Number(delay.value) || 0) * 1000;
    if (wait > 0) setTimeout(() => startPlayback(name, doUpload), wait);
    else startPlayback(name, doUpload);
  };

  const onMessage = (cmd: string) => {
    if (cmd.startsWith('TEST')) {
      parseOptions(cmd);
      replay(videoRoot);
    } else if (cmd.startsWith('START')) {
      videoRoot = cmd.slice(6).trim();
      preempted = false;
    } else if (cmd.startsWith('REPLAY')) {
      parseOptions(cmd);
      if (!preempted) replay(videoRoot);
    } else if (cmd.startsWith('CANCEL')) {
      clearTimeout(replayTimer);
    } else if (cmd.startsWith('RACE_STARTS')) {
      parseOptions(cmd);
      const name = videoRoot;
      replayTimer = window.setTimeout(() => {
        preempted = true;
        replay(name);
      }, options.length);
    }
  };

  let inFlight = false;
  const poll = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      const reply = await act('replay.message', { status: '0' });
      for (const cmd of reply.replay) onMessage(cmd);
    } catch {
      // Try again next time
    } finally {
      inFlight = false;
    }
  };
  if (props.websocketUrl) {
    new MessagePoller(make_id_string('replay-'), (msg) => onMessage(msg.cmd), ['replay-commands']);
    setInterval(() => void poll(), 5000);
  } else {
    setInterval(() => void poll(), 250);
  }

  const onStream = (stream: MediaStream) => {
    waiting.hidden = true;
    recorder = new CircularFrameBuffer(stream, options.length);
    // The buffer keeps recording only while it is the page's g_recorder
    (window as unknown as { g_recorder: Recorder }).g_recorder = recorder;
    recorder.start_recording();
    preview.srcObject = stream;
  };

  const chooseCamera = async () => {
    stopStream(preview);
    remote?.close();
    remote = null;
    streamInfo.hidden = true;
    if (camera.value === REMOTE) {
      waiting.hidden = false;
      remote = new RemoteCamera(make_id_string('viewer-'), { width: window.innerWidth, height: window.innerHeight }, (stream) => {
        onStream(stream);
        streamInfo.hidden = false;
        streamInfo.textContent = 'Recording from the remote camera';
        recorder?.on_resize((w, hgt) => { if (w > 0) streamInfo.textContent = `Recording at ${w}×${hgt}`; });
      });
    } else if (navigator.mediaDevices) {
      try {
        onStream(await navigator.mediaDevices.getUserMedia({ video: {
          ...(camera.value ? { deviceId: camera.value } : {}), width: { ideal: window.innerWidth }, height: { ideal: window.innerHeight } } }));
        if (!camera.value) void refreshCameras();
      } catch (err) {
        streamInfo.hidden = false;
        streamInfo.textContent = `Couldn't open the camera: ${(err as Error).message}`;
      }
    }
  };

  const refreshCameras = async () => {
    const before = camera.value;
    const choices = await cameraChoices(true);
    clear(camera, choices.map(([v, label]) => h('option', { value: v }, label)));
    camera.value = choices.some(([v]) => v === before) ? before : choices[0]?.[0] ?? '';
    if (camera.value !== before) await chooseCamera();
  };
  camera.addEventListener('change', () => void chooseCamera());
  navigator.mediaDevices?.addEventListener('devicechange', () => void refreshCameras());

  const showSetup = () => {
    setup.hidden = false;
    shield.hidden = true;
  };
  const proceed = () => {
    interior.src = kioskUrl.value;
    interior.hidden = false;
    shield.hidden = false;
    setup.hidden = true;
    if (fullscreen.box.checked && document.fullscreenEnabled && !document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  };
  shield.addEventListener('click', showSetup);
  shield.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    replay(videoRoot);
  });

  clear(setup, h('div.dn-card.dn-stack.dn-replay-card', null,
    h('h1', null, 'Instant Replay'),
    h('p.dn-kiosk-hint', null, 'Records the last seconds of each heat and replays them in slow motion over a screen display. Aim the camera closely at the finish-line lanes so youth spectators are not recorded.'),
    cameraWarning(),
    typeof window.MediaRecorder === 'undefined'
      ? h('div.dn-callout', null, "This browser can't record video, so replays work but can't be saved.") : null,
    preview, waiting, streamInfo,
    field('Camera', camera),
    field('Show underneath', kioskUrl, 'A screen display; the replay slides over it.'),
    h('div.dn-form-row', null, field('Wait before replaying (seconds)', delay), h('div', null, fullscreen.label)),
    h('div.dn-toolbar', null, h('button.dn-btn.dn-btn-primary', { type: 'button', onclick: proceed }, 'Start'),
      h('a.dn-btn', { href: 'camera', target: '_blank' }, 'Open the Camera page')),
    h('p.dn-kiosk-hint', null, 'While running: click anywhere to come back here; right-click to test a replay.')));
  clear(root, interior, playback, shield, setup);
  void refreshCameras();
}

export function initCameraPage(): void {
  const root = byId('dn-camera-root');
  if (!root) return;
  const props = JSON.parse(root.dataset.props ?? '{}') as { websocketUrl: string };
  (window as unknown as { g_websocket_url: string }).g_websocket_url = props.websocketUrl;
  const preview = h('video.dn-replay-preview', { autoplay: true, muted: true, playsinline: true });
  const camera = select([['', 'Looking for cameras…']]);
  const status = h('p.dn-kiosk-hint', null, 'The replay station connects to this camera when you choose Remote camera there.');
  const show = checkbox('Show the picture here', true, { onchange: (ev: Event) => { preview.hidden = !(ev.target as HTMLInputElement).checked; } });

  const choose = async () => {
    stopStream(preview);
    if (!navigator.mediaDevices) return;
    const ideal = clients.ideal();
    const video: MediaTrackConstraints = camera.value ? { deviceId: camera.value } : {};
    if (ideal.width) video.width = { ideal: ideal.width };
    if (ideal.height) video.height = { ideal: ideal.height };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video });
      preview.srcObject = stream;
      clients.setstream(stream);
      const width = stream.getVideoTracks()[0]?.getSettings().width;
      if (width) status.textContent = `Streaming at ${width} pixels wide.`;
      // Camera names show once the browser has allowed the camera
      if (!camera.value) void refresh();
    } catch (err) {
      status.textContent = `Couldn't open the camera: ${(err as Error).message}`;
    }
  };
  const clients = new ViewClientManager(() => void choose());
  const refresh = async () => {
    const before = camera.value;
    const choices = await cameraChoices(false);
    clear(camera, choices.length ? choices.map(([v, label]) => h('option', { value: v }, label)) : h('option', { value: '' }, 'No camera found'));
    camera.value = choices.some(([v]) => v === before) ? before : choices.find(([, l]) => /back|rear|environment/i.test(l))?.[0] ?? choices[0]?.[0] ?? '';
    if (camera.value !== before) await choose();
  };
  camera.addEventListener('change', () => void choose());
  navigator.mediaDevices?.addEventListener('devicechange', () => void refresh());
  clear(root, h('div.dn-card.dn-stack', null,
    h('p', null, 'Point this camera closely at the finish-line track lanes (avoiding youth spectators in the frame). Keep this page open; the replay station records from it.'),
    cameraWarning(), preview, field('Camera', camera), show.label, status));
  void refresh();
}
