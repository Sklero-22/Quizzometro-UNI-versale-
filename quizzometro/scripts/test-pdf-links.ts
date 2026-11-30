import { deflate } from 'pako';
import { extractPdfArtifactIndex } from '../src/domain/import/pdfArtifactIndex';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function join(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

const encoder = new TextEncoder();
const annotations = [
  '<< /Type /Annot /Subtype /Link /Rect [0 100 80 120] /A << /S /URI (https://claude.ai/artifact/BottomThree/?ref=pdf) >> >>',
  '<< /Type /Annot /Subtype /Link /Rect [0 700 80 720] /A << /S /URI (https://claude.ai/artifact/TopOne/#page) >> >>',
  '<< /Type /Annot /Subtype /Link /Rect [0 400 80 420] /A << /S /URI (https://claude.ai/artifact/MiddleTwo/?ref=pdf) >> >>',
].join('\n');
const compressed = deflate(encoder.encode(annotations));
const pdf = join([
  encoder.encode(
    `%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n2 0 obj << /ModDate (D:20261129153000+01'00') >> endobj\n3 0 obj << /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
  ),
  compressed,
  encoder.encode('\nendstream\nendobj\n%%EOF'),
]);

const index = extractPdfArtifactIndex(pdf);
assert(index.dataPdf === '2026-11-29', `Data PDF errata: ${index.dataPdf}`);
assert(index.link.length === 3, `Attesi 3 link, trovati ${index.link.length}.`);
assert(
  index.link.map((item) => item.url).join('|') ===
    'https://claude.ai/artifact/TopOne|https://claude.ai/artifact/MiddleTwo|https://claude.ai/artifact/BottomThree',
  `Ordine o normalizzazione errati: ${index.link.map((item) => item.url).join(', ')}`,
);
assert(index.link.every((item, position) => item.ordine === position + 1), 'Ordine dei link non numerato in sequenza.');

console.log('PDF: 3 link compressi, ordinamento top-to-bottom, normalizzazione e data verificati.');

// Caso reale (PDF di Word/Acrobat): annotazione con /A 11 0 R, azione URI e data dentro un Object Stream compresso.
const objs = [
  [10, '<</A 11 0 R/Rect[10 100 90 120]/Subtype/Link/Type/Annot>>'],
  [11, '<</S/URI/URI(https://claude.ai/artifact/LowerLink)>>'],
  [12, '<</A 13 0 R/Rect[10 600 90 620]/Subtype/Link/Type/Annot>>'],
  [13, '<</S/URI/URI(https://claude.ai/artifact/UpperLink#no_universal_links)>>'],
  [14, "<</Author(x)/ModDate(D:20261125193202+01'00')>>"],
] as const;
let body = '';
const header: string[] = [];
for (const [num, text] of objs) {
  header.push(`${num} ${body.length}`);
  body += text;
}
const head = header.join(' ') + ' ';
const objStm = deflate(encoder.encode(head + body));
const pdf2 = join([
  encoder.encode(`%PDF-1.6\n1 0 obj\n<</Filter/FlateDecode/First ${head.length}/Length ${objStm.length}/N ${objs.length}/Type/ObjStm>>stream\r\n`),
  objStm,
  encoder.encode('\r\nendstream\rendobj\n%%EOF'),
]);
const index2 = extractPdfArtifactIndex(pdf2);
assert(index2.dataPdf === '2026-11-25', `Data PDF (Object Stream) errata: ${index2.dataPdf}`);
assert(
  index2.link.map((item) => item.url).join('|') === 'https://claude.ai/artifact/UpperLink|https://claude.ai/artifact/LowerLink',
  `Object Stream: ordine errato ${index2.link.map((item) => item.url).join(', ')}`,
);
console.log('PDF: link indiretti in Object Stream ordinati dall’alto e data compressa verificati.');
