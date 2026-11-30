// Youth Safety & Privacy tests:
// - Lossless JPEG/PNG EXIF, GPS, XMP, IPTC, and text metadata stripping (unit + upload routes)
// - familySheets exclusion of raw Roster sheet
// - Plan the Race default nameStyle ('initial' -> "Maya C.") and plan.save persistence
// - /privacy page, RESERVED_SLUGS, landing page notices, and two-deep leadership prompt

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { familySheets } from '../src/domain/results-export.ts';
import type { Workbook } from '../src/domain/export-workbook.ts';
import { RESERVED_SLUGS } from '../src/http/race-context.ts';
import { stripImageMetadata } from '../src/media/strip-exif.ts';
import { renderPeopleBody } from '../src/pages/hosted-race-pages.ts';
import { renderLandingPage } from '../src/ui/landing.ts';
import { startRaceServer, type RaceServer } from './race-server.ts';

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

/** Minimal valid-structure JPEG containing JFIF APP0, EXIF GPS APP1, ICC APP2, IPTC APP13, COM, SOS scan, and EOI. */
function makeExifJpeg(): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = jpegSegment(0xe0, Buffer.from('JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00', 'binary'));
  const app1Exif = jpegSegment(0xe1, Buffer.from('Exif\0\0GPSLatitude:37.4220,-122.0841;HomeAddress:742 Evergreen Ter', 'ascii'));
  const app2Icc = jpegSegment(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE\0', 'ascii'), Buffer.from([1, 1, 0, 4])]));
  const app13Iptc = jpegSegment(0xed, Buffer.from('Photoshop 3.0\0SecretAuthorName', 'ascii'));
  const com = jpegSegment(0xfe, Buffer.from('Taken on Scout Parent iPhone at home', 'ascii'));
  const dqt = jpegSegment(0xdb, Buffer.alloc(65, 16));
  const sof0 = jpegSegment(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0]));
  const dht = jpegSegment(0xc4, Buffer.from([0x00, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  const sos = Buffer.concat([
    jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0x00])),
    Buffer.from([0x7f, 0xff, 0x00, 0x3a]), // includes byte-stuffed 0xFF 0x00 inside scan data
  ]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app0, app1Exif, app2Icc, app13Iptc, com, dqt, sof0, dht, sos, eoi]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4, 0); // stripPng inspects chunk framing/types without decoding pixels
  return Buffer.concat([len, tag, data, crc]);
}

function makeMetadataPng(): Buffer {
  const base = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
    'base64',
  );
  // Insert eXIf and tEXt chunks right before IEND (last 12 bytes of base PNG)
  const beforeIend = base.subarray(0, base.length - 12);
  const iend = base.subarray(base.length - 12);
  const exif = pngChunk('eXIf', Buffer.from('MM\0*GPS:37.4220,-122.0841', 'ascii'));
  const text = pngChunk('tEXt', Buffer.from('Author\0Parent Home Mac', 'ascii'));
  return Buffer.concat([beforeIend, exif, text, iend]);
}

test('stripImageMetadata strips JPEG EXIF/GPS/IPTC/COM while keeping JFIF, ICC_PROFILE, and scan data', () => {
  const input = makeExifJpeg();
  assert.ok(input.includes(Buffer.from('GPSLatitude')));
  assert.ok(input.includes(Buffer.from('SecretAuthorName')));
  assert.ok(input.includes(Buffer.from('Scout Parent iPhone')));

  const cleaned = stripImageMetadata(input);
  assert.equal(cleaned[0], 0xff);
  assert.equal(cleaned[1], 0xd8);
  assert.equal(cleaned[cleaned.length - 2], 0xff);
  assert.equal(cleaned[cleaned.length - 1], 0xd9);
  assert.ok(!cleaned.includes(Buffer.from('GPSLatitude')));
  assert.ok(!cleaned.includes(Buffer.from('Exif')));
  assert.ok(!cleaned.includes(Buffer.from('SecretAuthorName')));
  assert.ok(!cleaned.includes(Buffer.from('Scout Parent iPhone')));
  // Keeps JFIF APP0, ICC_PROFILE APP2, and byte-stuffed SOS scan data
  assert.ok(cleaned.includes(Buffer.from('JFIF')));
  assert.ok(cleaned.includes(Buffer.from('ICC_PROFILE')));
  assert.ok(cleaned.includes(Buffer.from([0x7f, 0xff, 0x00, 0x3a])));
});

test('stripImageMetadata strips PNG eXIf and tEXt chunks while keeping image chunks intact', () => {
  const input = makeMetadataPng();
  assert.ok(input.includes(Buffer.from('37.4220')));
  assert.ok(input.includes(Buffer.from('Parent Home Mac')));

  const cleaned = stripImageMetadata(input);
  assert.ok(!cleaned.includes(Buffer.from('37.4220')));
  assert.ok(!cleaned.includes(Buffer.from('Parent Home Mac')));
  assert.ok(cleaned.includes(Buffer.from('IHDR')));
  assert.ok(cleaned.includes(Buffer.from('IDAT')));
  assert.ok(cleaned.includes(Buffer.from('IEND')));
});

test('familySheets never falls back to exposing the raw Roster sheet', () => {
  const wb: Workbook = [
    ['Roster', [['First Name', 'Last Name'], ['Maya', 'Chen']]],
    ['Results', [['Round', 'Heat']]],
  ];
  assert.deepEqual(familySheets(wb), []);

  const wbWithStandings: Workbook = [
    ...wb,
    ['Standings', [['Place', 'Name'], [1, 'Maya C.']]],
    ['Awards', [['Award', 'Winner']]],
  ];
  assert.deepEqual(familySheets(wbWithStandings).map(([title]) => title), ['Standings', 'Awards']);
});

test('renderPeopleBody shows two-deep leadership prompt when < 2 adult admins and hides it when >= 2', () => {
  const singleAdmin = String(renderPeopleBody({
    url: new URL('http://localhost/pack153/people'),
    accountId: 1,
    owner: true,
    members: [{ id: 1, name: 'Alex Morgan', email: 'cubmaster@pack153.org', role: 'owner' }],
    invites: [],
  }));
  assert.match(singleAdmin, /Two-deep adult leadership recommended/);
  assert.match(singleAdmin, /Invite adult volunteers \(18\+\) only/);

  const twoAdmins = String(renderPeopleBody({
    url: new URL('http://localhost/pack153/people'),
    accountId: 1,
    owner: true,
    members: [
      { id: 1, name: 'Alex Morgan', email: 'cubmaster@pack153.org', role: 'owner' },
      { id: 2, name: 'Sam Rivera', email: 'chair@pack153.org', role: 'coordinator' },
    ],
    invites: [],
  }));
  assert.doesNotMatch(twoAdmins, /Two-deep adult leadership recommended/);
});

test('landing page and RESERVED_SLUGS include /privacy, name-style highlight, EXIF stripping, and Scouting trademark notice', () => {
  assert.ok(RESERVED_SLUGS.has('privacy'));
  const html = renderLandingPage();
  assert.match(html, /First Name \+ Last Initial/);
  assert.match(html, /EXIF\/GPS/);
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /not affiliated with, endorsed by, or sponsored by Scouting America/);
  assert.match(html, /Pinewood Derby&reg; and Cub Scouts&reg; are registered trademarks of Scouting America/);
});

let srv: RaceServer;
let coordCookie = '';

before(async () => {
  srv = await startRaceServer('dn-youth-privacy-');
  coordCookie = await srv.coordinator();
});

after(async () => {
  await srv?.close();
});

test('GET /privacy returns plain-English COPPA, EXIF, and retention disclosure', async () => {
  const res = await fetch(new URL('privacy', srv.baseUrl));
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /Youth Safety &amp; Privacy Notice/);
  assert.match(text, /COPPA/);
  assert.match(text, /EXIF, GPS location coordinates/);
  assert.match(text, /automatically deleted 30 days after the race date/);
});

test('fresh /api/plan defaults nameStyle to initial and plan.save persists name-style = 1', async () => {
  const initialRes = await fetch(new URL('api/plan', srv.baseUrl), { headers: { cookie: coordCookie } });
  assert.equal(initialRes.status, 200);
  const initialJson = await initialRes.json() as { plan: { done: boolean; nameStyle: string } };
  assert.equal(initialJson.plan.done, false);
  assert.equal(initialJson.plan.nameStyle, 'initial');

  const saveRes = await fetch(new URL('api/actions/plan.save', srv.baseUrl), {
    method: 'POST',
    headers: { cookie: coordCookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      club: 'cub-scouts', event: 'Pack 153 Derby', lanes: '4', timer: 'this-computer',
      groups: 'Bears\nWebelos', runs: '1', scoring: 'times', group_trophies: '3', overall_trophies: '3',
      phones: 'everyone', name_style: 'initial',
    }),
  });
  assert.equal(saveRes.status, 200);

  const db = await srv.db();
  const storedStyle = await db.value<string>("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'name-style'");
  assert.equal(storedStyle, '1');
});

test('photo uploads via /api/photos/upload and /api/signup/photo strip EXIF GPS tags on disk', async () => {
  const exifJpeg = makeExifJpeg();

  // 1. Staff upload via /api/photos/upload
  const staffForm = new FormData();
  staffForm.set('repo', 'car');
  staffForm.set('photo', new Blob([new Uint8Array(exifJpeg)], { type: 'image/jpeg' }), 'kitchen-car.jpg');
  const upStaff = await fetch(new URL('api/photos/upload', srv.baseUrl), {
    method: 'POST',
    headers: { cookie: coordCookie },
    body: staffForm,
  });
  assert.equal(upStaff.status, 200);
  const { name: staffPhotoName } = await upStaff.json() as { name: string };
  const db = await srv.db();
  const carDir = await db.value<string>("SELECT itemvalue FROM RaceInfo WHERE itemkey = 'car-photo-directory'");
  assert.ok(carDir);
  const savedStaffBytes = readFileSync(join(carDir, staffPhotoName));
  assert.ok(!savedStaffBytes.includes(Buffer.from('GPSLatitude')));
  assert.ok(!savedStaffBytes.includes(Buffer.from('HomeAddress')));

  // 2. Parent upload via /api/signup/photo
  await fetch(new URL('api/actions/signup.open', srv.baseUrl), {
    method: 'POST',
    headers: { cookie: coordCookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ open: 'true' }),
  });
  const famPage = await fetch(new URL('family-signup', srv.baseUrl), { headers: { cookie: coordCookie } });
  const famHtml = await famPage.text();
  const tokMatch = /tok=([A-Za-z0-9._-]+)/.exec(famHtml);
  assert.ok(tokMatch?.[1]);
  const tok = tokMatch[1];

  const openRes = await fetch(new URL(`api/signup?tok=${encodeURIComponent(tok)}`, srv.baseUrl));
  assert.equal(openRes.status, 200);
  const famCookie = openRes.headers.getSetCookie().find((c) => c.startsWith('dn_family='))?.split(';')[0] ?? '';
  assert.ok(famCookie.startsWith('dn_family='));

  const addRes = await fetch(new URL('api/signup/racer', srv.baseUrl), {
    method: 'POST',
    headers: { cookie: famCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ tok, firstname: 'Maya', lastname: 'Chen', group: 'Bears', carname: 'Comet' }),
  });
  assert.equal(addRes.status, 200);
  const addJson = await addRes.json() as { racers: { racerid: number }[] };
  const racerid = addJson.racers[0]!.racerid;

  const parentForm = new FormData();
  parentForm.set('tok', tok);
  parentForm.set('racerid', String(racerid));
  parentForm.set('photo', new Blob([new Uint8Array(exifJpeg)], { type: 'image/jpeg' }), 'parent-phone.jpg');
  const upParent = await fetch(new URL('api/signup/photo', srv.baseUrl), {
    method: 'POST',
    headers: { cookie: famCookie },
    body: parentForm,
  });
  assert.equal(upParent.status, 200);
  const upParentJson = await upParent.json() as { racers: { carphoto: string | null }[] };
  const photoUrl = upParentJson.racers[0]!.carphoto;
  assert.ok(photoUrl);

  const servedRes = await fetch(new URL(photoUrl.replace(/^\//, ''), srv.baseUrl), {
    headers: { cookie: famCookie },
  });
  assert.equal(servedRes.status, 200);
  const servedBytes = Buffer.from(await servedRes.arrayBuffer());
  assert.ok(!servedBytes.includes(Buffer.from('GPSLatitude')));
  assert.ok(!servedBytes.includes(Buffer.from('Scout Parent iPhone')));
});
