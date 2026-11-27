// multipart/form-data bodies: form fields and uploaded files.

export interface UploadedFile {
  /** The file name the browser sent (may be empty). */
  filename: string;
  /** The content type the browser claimed. */
  type: string;
  data: Buffer;
}

export interface MultipartForm {
  fields: Map<string, string>;
  files: Map<string, UploadedFile>;
}

/** Parses a multipart body, or returns null if it isn't a well-formed one. */
export function parseMultipart(body: Buffer, contentType: string): MultipartForm | null {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!m) return null;
  const delimiter = Buffer.from(`--${m[1] ?? m[2]}`);
  const form: MultipartForm = { fields: new Map(), files: new Map() };

  let at = body.indexOf(delimiter);
  if (at < 0) return null;
  for (;;) {
    at += delimiter.length;
    if (body.subarray(at, at + 2).toString() === '--') return form;  // closing delimiter
    if (body.subarray(at, at + 2).toString() !== '\r\n') return null;
    at += 2;
    const headerEnd = body.indexOf('\r\n\r\n', at);
    if (headerEnd < 0) return null;
    const headers = body.subarray(at, headerEnd).toString('utf8');
    const next = body.indexOf(delimiter, headerEnd + 4);
    if (next < 0) return null;
    // The part's content ends with the CRLF that precedes the next delimiter.
    const content = body.subarray(headerEnd + 4, next - 2);

    const disposition = /content-disposition:([^\r\n]*)/i.exec(headers)?.[1] ?? '';
    const name = /\bname="([^"]*)"/i.exec(disposition)?.[1];
    const filename = /\bfilename="([^"]*)"/i.exec(disposition)?.[1];
    if (name !== undefined) {
      if (filename !== undefined) {
        const type = /content-type:\s*([^\r\n]*)/i.exec(headers)?.[1].trim() ?? '';
        // Like PHP, the first file wins for a repeated name.
        if (!form.files.has(name)) form.files.set(name, { filename, type, data: Buffer.from(content) });
      } else {
        form.fields.set(name, content.toString('utf8'));
      }
    }
    at = next;
  }
}
