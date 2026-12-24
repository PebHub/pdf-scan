// Writes a PDF whose pages are JPEG images, embedded as they are so files stay small.
// Same layout as the Android app's PdfWriter.kt, so either app can read the other's files.

const latin1 = (text) => {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
};
const n = (value) => value.toFixed(2);

/** Size and colour channels from a JPEG's frame header. */
export function jpegInfo(jpeg) {
  const u8 = (i) => jpeg[i];
  const u16 = (i) => (jpeg[i] << 8) | jpeg[i + 1];
  if (jpeg.length <= 4 || u8(0) !== 0xff || u8(1) !== 0xd8) throw new Error('Not a JPEG image');
  let i = 2;
  while (i + 9 < jpeg.length) {
    if (u8(i) !== 0xff) throw new Error('Damaged JPEG image');
    const marker = u8(i + 1);
    if (marker === 0xff) {
      i++; // padding
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: u16(i + 7), height: u16(i + 5), components: u8(i + 9) };
    }
    i += 2 + u16(i + 2);
  }
  throw new Error('JPEG image has no size');
}

/** A PDF of [jpegs] (Uint8Arrays), one page each. The long side of each page is as long as A4's. */
export function makePdf(jpegs) {
  if (!jpegs.length) throw new Error('A PDF needs at least one page');
  const parts = [];
  const offsets = [];
  let count = 0;
  let nextId = 3; // 1 is the catalog, 2 the page tree
  const pageIds = [];
  const write = (bytes) => {
    parts.push(bytes);
    count += bytes.length;
  };
  const ascii = (text) => write(latin1(text));
  const begin = (id) => {
    offsets[id] = count;
    ascii(`${id} 0 obj\n`);
  };

  write(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a])); // %PDF-1.4
  write(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  for (const jpeg of jpegs) {
    const info = jpegInfo(jpeg);
    const long = 842;
    const width = info.width >= info.height ? long : (long * info.width) / info.height;
    const height = info.width >= info.height ? (long * info.height) / info.width : long;
    const colorSpace = info.components === 1 ? '/DeviceGray' : info.components === 4 ? '/DeviceCMYK' : '/DeviceRGB';
    const image = nextId++;
    const content = nextId++;
    const page = nextId++;

    begin(image);
    ascii(
      `<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} ` +
        `/ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
    );
    write(jpeg);
    ascii('\nendstream\nendobj\n');

    const draw = `q ${n(width)} 0 0 ${n(height)} 0 0 cm /Im0 Do Q`;
    begin(content);
    ascii(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream\nendobj\n`);

    begin(page);
    ascii(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(width)} ${n(height)}] ` +
        `/Resources << /XObject << /Im0 ${image} 0 R >> >> /Contents ${content} 0 R >>\nendobj\n`,
    );
    pageIds.push(page);
  }

  begin(1);
  ascii('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  begin(2);
  ascii(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>\nendobj\n`);

  const xref = count;
  let table = `xref\n0 ${nextId}\n0000000000 65535 f \n`;
  for (let id = 1; id < nextId; id++) table += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  table += `trailer\n<< /Size ${nextId} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  ascii(table);
  return new Blob(parts, { type: 'application/pdf' });
}

// How files from this app and the Android app begin: the header, then the first page's image.
const OWN_START = '%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n3 0 obj\n<< /Type /XObject /Subtype /Image ';

/**
 * The page images of a PDF this app (or the Android app) wrote, in page order, as JPEG blobs.
 * Other PDFs give an empty list, even if they hold pictures: those need not be whole pages.
 */
export function pdfImages(bytes) {
  // windows-1252 turns each byte into exactly one character, so string positions are byte positions.
  const text = new TextDecoder('windows-1252').decode(bytes);
  const found = [];
  if (!text.startsWith(OWN_START)) return found;
  const pattern = /\/Subtype \/Image [^>]*?\/Filter \/DCTDecode \/Length (\d+) >>\nstream\n/g;
  let m;
  while ((m = pattern.exec(text))) {
    const start = m.index + m[0].length;
    const length = Number(m[1]);
    found.push(new Blob([bytes.subarray(start, start + length)], { type: 'image/jpeg' }));
    pattern.lastIndex = start + length;
  }
  return found;
}
