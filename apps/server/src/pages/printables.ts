// render-document/<kind>/<Document>: a printable document as a PDF,
// made with PDFKit (included in the DerbyNext app; npm install otherwise).

import type { FileResult, FileRoute } from './files.ts';
import { printContext } from '../printables/context.ts';
import { PdfkitSurface, loadPdfkit } from '../printables/pdfkit-surface.ts';
import { renderDocument } from '../printables/render.ts';
import { Permission } from '../session/permissions.ts';

export const renderDocumentRoute: FileRoute = {
  script: 'render-document',
  async serve(ctx, pathInfo, readAsset): Promise<FileResult | null> {
    // Printouts carry every racer's name, photo and barcode: for those who may use the print page
    if ((ctx.session.permissions & (Permission.AssignRacerImage | Permission.SetUp)) === 0) {
      return { status: 403, text: 'Not authorized -- please see race coordinator.\n' };
    }
    const pdfkit = await loadPdfkit();
    if (!pdfkit) {
      return { status: 503, text: 'Printing needs PDFKit, which isn\'t installed here. Run npm install, or use the DerbyNext app download, which includes it.\n' };
    }
    const [kind = '', className = ''] = pathInfo.split('/').filter((p) => p !== '');
    const print = await printContext({
      db: ctx.db, cwd: ctx.cwd, homedir: ctx.site.homedir, configDirAsGiven: ctx.site.configDirAsGiven,
      timezone: ctx.site.timezone, readAsset, configDir: ctx.site.configDir,
    });
    const surface = new PdfkitSurface(pdfkit, className);
    const result = await renderDocument(print, surface, kind, className, ctx.url.searchParams);
    if ('notFound' in result) return { status: 404, text: 'No such document\n' };
    if ('html' in result) return { body: Buffer.from(result.html), headers: { 'content-type': 'text/html; charset=UTF-8' } };
    return {
      body: result.pdf,
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': 'inline; filename="doc.pdf"',
        'cache-control': 'private, max-age=0, must-revalidate',
      },
    };
  },
};
