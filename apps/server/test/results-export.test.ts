// Results export for families and organizers (CSV and PDF).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startRaceServer, type RaceServer } from './race-server.ts';

let race: RaceServer;
let cookie = '';

before(async () => {
  race = await startRaceServer('derbynext-results-export-');
  cookie = await race.coordinator();
  const add = await fetch(new URL('api/actions/racer.add', race.baseUrl), {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ firstname: 'Jordan', lastname: 'Fast', carno: '12' }),
  });
  assert.equal(add.status, 200);
});

after(async () => { await race?.close(); });

test('results CSV and PDF export produce valid Standings CSV and PDF', async () => {
  // Coordinator can export CSV and PDF
  const coordCsv = await fetch(new URL('api/results/export.csv', race.baseUrl), { headers: { cookie } });
  assert.equal(coordCsv.status, 200);
  assert.match(coordCsv.headers.get('content-type') ?? '', /text\/csv/);
  const csvText = await coordCsv.text();
  assert.match(csvText, /Standings/);

  const coordPdf = await fetch(new URL('api/results/export.pdf', race.baseUrl), { headers: { cookie } });
  assert.equal(coordPdf.status, 200);
  assert.equal(coordPdf.headers.get('content-type'), 'application/pdf');
  const pdfBuf = Buffer.from(await coordPdf.arrayBuffer());
  assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-');

  // Share results with families (public phones + share results)
  const db = await race.db();
  await db.run("DELETE FROM RaceInfo WHERE itemkey IN ('derbynext-public-phones', 'derbynext-share-results')");
  await db.run("INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('derbynext-public-phones', '1')");
  await db.run("INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('derbynext-share-results', '1')");

  // Family / anonymous visitor can download both
  const anonCsv = await fetch(new URL('api/results/export.csv', race.baseUrl));
  assert.equal(anonCsv.status, 200);
  const anonPdf = await fetch(new URL('api/results/export.pdf', race.baseUrl));
  assert.equal(anonPdf.status, 200);
});
