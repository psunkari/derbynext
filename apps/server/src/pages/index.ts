// The files Node serves at addresses with a path after them: /photo/...,
// /image/... and /render-document/... (pages are in modern*.ts).

import { FILE_ROUTES } from './files.ts';
import { renderDocumentRoute } from './printables.ts';
import { Pages } from './pages.ts';

export function buildPages(): Pages {
  const pages = new Pages();
  for (const route of [...FILE_ROUTES, renderDocumentRoute]) pages.registerFiles(route);
  return pages;
}
