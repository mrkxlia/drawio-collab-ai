// Office files to PDF through a converter (Gotenberg, LibreOffice inside),
// so that the model can look at slides and pages as images (view_pages), and
// read the old formats (.doc / .xls / .ppt). The converter runs as its own
// container next to this server (docker-compose.yml, docs/DEPLOY.md):
// Office files from outside are parsed there, not in this process.
//
//   AI_OFFICE_CONVERTER_URL=http://office-converter:3000   (unset: Office files are read as text only)
//   AI_OFFICE_CONVERT_TIMEOUT_SEC=60

const EXT = { docx: 'docx', pptx: 'pptx', xlsx: 'xlsx', doc: 'doc', ppt: 'ppt', xls: 'xls' };

export function officeConverter(env) {
  const url = (env.AI_OFFICE_CONVERTER_URL || '').replace(/\/+$/, '');
  if (!url) return null;
  const timeoutMs = Number(env.AI_OFFICE_CONVERT_TIMEOUT_SEC || 60) * 1000;
  return {
    url,
    // -> Buffer (PDF); throws when the converter fails
    async toPdf(bytes, ext, { fetchImpl = fetch } = {}) {
      if (!EXT[ext]) throw new Error('not an office file');
      const form = new FormData();
      // a fixed name: the person's file name does not go to the converter
      form.append('files', new Blob([bytes]), 'document.' + EXT[ext]);
      const res = await fetchImpl(url + '/forms/libreoffice/convert', { method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error('converter status ' + res.status);
      const pdf = Buffer.from(await res.arrayBuffer());
      if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('converter returned no PDF');
      return pdf;
    },
  };
}
