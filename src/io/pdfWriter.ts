export interface PdfPageInput {
  widthPx: number;
  heightPx: number;
  jpeg: Uint8Array;
}

export interface PdfBookmarkInput {
  title: string;
  /** 0-based index into the exported `pages` array. */
  pageIndex: number;
}

/**
 * Parse a 1-based page range specification like `"1-3, 5, 8-10"` into sorted
 * unique 0-based page indices. Returns null if the input is malformed or empty.
 */
export function parsePageRange(spec: string, pageCount: number): number[] | null {
  const trimmed = spec.trim();
  if (!trimmed || pageCount < 1) return null;
  const out = new Set<number>();
  for (const rawPart of trimmed.split(',')) {
    const part = rawPart.trim();
    if (!part) return null;
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part);
    if (!m) return null;
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : start;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end > pageCount || start > end) {
      return null;
    }
    for (let p = start; p <= end; p++) out.add(p - 1);
  }
  return out.size ? [...out].sort((a, b) => a - b) : null;
}

/** Encode a Unicode title as a PDF UTF-16BE hex string `<FEFF...>`. */
function pdfHexTitle(text: string): string {
  const hex: string[] = ['FEFF'];
  for (let i = 0; i < text.length; i++) {
    hex.push(text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0'));
  }
  return `<${hex.join('')}>`;
}

/**
 * Zero-dependency PDF 1.4 writer embedding one baseline JPEG per page and
 * optional topic outline bookmarks.
 */
export function buildPdf(pages: readonly PdfPageInput[], bookmarks: readonly PdfBookmarkInput[] = []): Blob {
  if (!pages.length) throw new Error('Cannot build an empty PDF.');

  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const pushBytes = (bytes: Uint8Array): void => {
    chunks.push(bytes);
    offset += bytes.length;
  };
  const pushStr = (s: string): void => pushBytes(encoder.encode(s));

  // Header + binary marker bytes (>127) per PDF 1.4 spec.
  pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // Object numbering:
  // 1: Catalog
  // 2: Pages
  // For each page i (0..N-1):
  //   pageObjId = 3 + i * 3
  //   imgObjId  = 4 + i * 3
  //   cntObjId  = 5 + i * 3
  // Optional outlines:
  //   outlinesObjId = 3 + N * 3
  //   bookmark items: outlinesObjId + 1 .. outlinesObjId + M
  const n = pages.length;
  const validBookmarks = bookmarks.filter((b) => b.pageIndex >= 0 && b.pageIndex < n && b.title.length > 0);
  const hasOutlines = validBookmarks.length > 0;
  const outlinesId = 3 + n * 3;
  const totalObjects = 2 + n * 3 + (hasOutlines ? 1 + validBookmarks.length : 0);
  const offsets = new Array<number>(totalObjects + 1).fill(0);

  const beginObj = (id: number): void => {
    offsets[id] = offset;
    pushStr(`${id} 0 obj\n`);
  };
  const endObj = (): void => {
    pushStr('\nendobj\n');
  };

  // 1: Catalog
  beginObj(1);
  if (hasOutlines) {
    pushStr(`<< /Type /Catalog /Pages 2 0 R /Outlines ${outlinesId} 0 R /PageMode /UseOutlines >>`);
  } else {
    pushStr('<< /Type /Catalog /Pages 2 0 R >>');
  }
  endObj();

  // 2: Pages
  const kidRefs = pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
  beginObj(2);
  pushStr(`<< /Type /Pages /Kids [${kidRefs}] /Count ${n} >>`);
  endObj();

  // Pages, Images, Content streams
  for (let i = 0; i < n; i++) {
    const p = pages[i]!;
    const pageId = 3 + i * 3;
    const imgId = pageId + 1;
    const cntId = pageId + 2;
    const ptW = +(p.widthPx * 0.75).toFixed(2);
    const ptH = +(p.heightPx * 0.75).toFixed(2);

    // Page object
    beginObj(pageId);
    pushStr(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${ptW} ${ptH}] `
      + `/Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${cntId} 0 R >>`,
    );
    endObj();

    // Image XObject
    beginObj(imgId);
    pushStr(
      `<< /Type /XObject /Subtype /Image /Width ${Math.max(1, Math.round(p.widthPx))} `
      + `/Height ${Math.max(1, Math.round(p.heightPx))} /ColorSpace /DeviceRGB /BitsPerComponent 8 `
      + `/Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`,
    );
    pushBytes(p.jpeg);
    pushStr('\nendstream');
    endObj();

    // Content stream
    const content = `q ${ptW} 0 0 ${ptH} 0 0 cm /Im0 Do Q`;
    const contentBytes = encoder.encode(content);
    beginObj(cntId);
    pushStr(`<< /Length ${contentBytes.length} >>\nstream\n`);
    pushBytes(contentBytes);
    pushStr('\nendstream');
    endObj();
  }

  // Outlines (topic bookmarks)
  if (hasOutlines) {
    const firstId = outlinesId + 1;
    const lastId = outlinesId + validBookmarks.length;
    beginObj(outlinesId);
    pushStr(`<< /Type /Outlines /First ${firstId} 0 R /Last ${lastId} 0 R /Count ${validBookmarks.length} >>`);
    endObj();

    for (let j = 0; j < validBookmarks.length; j++) {
      const bm = validBookmarks[j]!;
      const id = outlinesId + 1 + j;
      const pageObjId = 3 + bm.pageIndex * 3;
      const parts = [
        `/Title ${pdfHexTitle(bm.title)}`,
        `/Parent ${outlinesId} 0 R`,
        ...(j > 0 ? [`/Prev ${id - 1} 0 R`] : []),
        ...(j < validBookmarks.length - 1 ? [`/Next ${id + 1} 0 R`] : []),
        `/Dest [${pageObjId} 0 R /Fit]`,
      ];
      beginObj(id);
      pushStr(`<< ${parts.join(' ')} >>`);
      endObj();
    }
  }

  const xrefOffset = offset;
  pushStr(`xref\n0 ${totalObjects + 1}\n`);
  pushStr('0000000000 65535 f \n');
  for (let id = 1; id <= totalObjects; id++) {
    pushStr(`${String(offsets[id]!).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return new Blob(chunks as BlobPart[], { type: 'application/pdf' });
}
