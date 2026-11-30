import { Inflate } from 'pako';
import { normalizeArtifactUrl } from './claudeArtifacts';

const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 24 * 1024 * 1024;
const STREAM_START = 'stream';
const STREAM_END = 'endstream';
const URL_PATTERN = /https:\/\/claude\.ai\/artifact\/[A-Za-z0-9_-]+(?:\/)?(?:[?#][^\s<>\])}"']*)?/gi;

export interface ExtractedPdfArtifact {
  dataPdf: string | null;
  link: { url: string; ordine: number }[];
}

function latin1(bytes: Uint8Array): string {
  const parts: string[] = [];
  const size = 0x8000;
  for (let i = 0; i < bytes.length; i += size) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + size)));
  }
  return parts.join('');
}

function safeInflate(bytes: Uint8Array): Uint8Array {
  const inflater = new Inflate({ chunkSize: 64 * 1024 });
  const chunks: Uint8Array[] = [];
  let total = 0;
  inflater.onData = (chunk) => {
    total += chunk.length;
    if (total > MAX_DECOMPRESSED_BYTES) throw new Error('Il contenuto compresso del PDF è troppo grande.');
    chunks.push(chunk);
  };
  inflater.push(bytes, true);
  if (inflater.err) throw new Error(`Impossibile leggere un contenuto compresso del PDF (${inflater.msg}).`);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

interface DecodedStream {
  dictionary: string;
  text: string;
}

function streamTexts(bytes: Uint8Array, raw: string): DecodedStream[] {
  const streams: DecodedStream[] = [];
  let cursor = 0;
  let totalInflated = 0;
  while (cursor < raw.length) {
    const startToken = raw.indexOf(STREAM_START, cursor);
    if (startToken < 0) break;
    const nextChar = raw[startToken + STREAM_START.length];
    if (nextChar !== '\n' && nextChar !== '\r') {
      cursor = startToken + STREAM_START.length;
      continue;
    }
    let dataStart = startToken + STREAM_START.length;
    if (raw[dataStart] === '\r' && raw[dataStart + 1] === '\n') dataStart += 2;
    else dataStart += 1;
    const end = raw.indexOf(STREAM_END, dataStart);
    if (end < 0) break;
    let dataEnd = end;
    while (dataEnd > dataStart && (bytes[dataEnd - 1] === 10 || bytes[dataEnd - 1] === 13)) dataEnd--;
    const dictionary = raw.slice(Math.max(0, startToken - 1024), startToken);
    if (/\/FlateDecode\b/.test(dictionary)) {
      const decoded = safeInflate(bytes.subarray(dataStart, dataEnd));
      totalInflated += decoded.length;
      if (totalInflated > MAX_DECOMPRESSED_BYTES) {
        throw new Error('Il contenuto compresso del PDF è troppo grande.');
      }
      streams.push({ dictionary: dictionaries(raw.slice(Math.max(0, startToken - 1024), startToken)).pop() ?? dictionary, text: latin1(decoded) });
    }
    cursor = end + STREAM_END.length;
  }
  return streams;
}

function decodePdfString(value: string): string {
  if (value.startsWith('<')) {
    const hex = value.slice(1, -1).replace(/\s/g, '');
    let out = '';
    for (let i = 0; i + 1 < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    return out;
  }
  return value
    .slice(1, -1)
    .replace(/\\([\\()])/g, '$1')
    .replace(/\\([nrtbf])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' })[c] ?? c)
    .replace(/\\([0-7]{1,3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)))
    .replace(/\\(?:\r\n|\r|\n)/g, '');
}

function dictionaries(text: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length - 1; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === ')') inString = false;
      continue;
    }
    if (char === '(') {
      inString = true;
      continue;
    }
    if (char === '<' && text[i + 1] === '<') {
      if (depth === 0) start = i;
      depth++;
      i++;
    } else if (char === '>' && text[i + 1] === '>' && depth > 0) {
      depth--;
      i++;
      if (depth === 0 && start >= 0) result.push(text.slice(start, i + 1));
    }
  }
  return result;
}

function urlsIn(value: string): string[] {
  return [...value.matchAll(URL_PATTERN)].map((match) => match[0]);
}

/** Mappa "numero oggetto" → testo, sia per gli oggetti normali sia per quelli dentro gli Object Stream. */
function objectMap(raw: string, streams: DecodedStream[]): Map<number, string> {
  const map = new Map<number, string>();
  for (const match of raw.matchAll(/(?:^|[\r\n\s])(\d+)\s+\d+\s+obj\b([\s\S]*?)\bendobj\b/g)) {
    map.set(Number(match[1]), match[2]);
  }
  for (const stream of streams) {
    if (!/\/Type\s*\/ObjStm\b/.test(stream.dictionary)) continue;
    const first = Number(/\/First\s+(\d+)/.exec(stream.dictionary)?.[1]);
    const count = Number(/\/N\s+(\d+)/.exec(stream.dictionary)?.[1]);
    if (!Number.isFinite(first) || !Number.isFinite(count)) continue;
    const header = stream.text.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i < count && 2 * i + 1 < header.length; i++) {
      const start = first + header[2 * i + 1];
      const end = 2 * i + 3 < header.length ? first + header[2 * i + 3] : stream.text.length;
      map.set(header[2 * i], stream.text.slice(start, end));
    }
  }
  return map;
}

function annotationLinks(text: string, objects: Map<number, string>): { rawUrl: string; y?: number }[] {
  const out: { rawUrl: string; y?: number }[] = [];
  for (const dict of dictionaries(text)) {
    if (!/\/Subtype\s*\/Link\b/.test(dict)) continue;
    const rect = /\/Rect\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/.exec(dict);
    let source = dict;
    if (!/\/URI\s*[(<]/.test(source)) {
      const ref = /\/A\s+(\d+)\s+\d+\s+R\b/.exec(dict);
      source = ref ? objects.get(Number(ref[1])) ?? '' : '';
    }
    const uri = /\/URI\s*(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>)/.exec(source);
    if (!uri) continue;
    const y = rect ? Math.max(Number(rect[2]), Number(rect[4])) : undefined;
    for (const rawUrl of urlsIn(decodePdfString(uri[1]))) out.push({ rawUrl, y });
  }
  return out;
}

function pdfDate(raw: string): string | null {
  const match = /\/ModDate\s*\(\s*D:(\d{4})(\d{2})(\d{2})(?:\d{2})?(?:\d{2})?(?:\d{2})?/i.exec(raw);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

export function extractPdfArtifactIndex(bytes: Uint8Array): ExtractedPdfArtifact {
  if (!bytes.length || bytes.length > MAX_PDF_BYTES) {
    throw new Error('Il PDF è vuoto o supera il limite di 20 MB.');
  }
  const raw = latin1(bytes);
  if (!raw.startsWith('%PDF-')) throw new Error('Il file scelto non sembra essere un PDF valido.');

  const decodedStreams = streamTexts(bytes, raw);
  const objects = objectMap(raw, decodedStreams);
  const sources = [raw, ...decodedStreams.map((stream) => stream.text)];
  const positioned = sources.flatMap((text) => annotationLinks(text, objects));
  const candidates: { rawUrl: string; y?: number }[] = positioned.length
    ? [...positioned, ...sources.flatMap((text) => urlsIn(text)).map((rawUrl) => ({ rawUrl }))]
    : sources.flatMap((text) => urlsIn(text)).map((rawUrl) => ({ rawUrl }));

  candidates.sort((a, b) => {
    if (a.y !== undefined && b.y !== undefined) return b.y - a.y;
    if (a.y !== undefined) return -1;
    if (b.y !== undefined) return 1;
    return 0;
  });

  const seen = new Set<string>();
  const links: ExtractedPdfArtifact['link'] = [];
  for (const candidate of candidates) {
    const url = normalizeArtifactUrl(candidate.rawUrl.replace(/\\\//g, '/'));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    links.push({ url, ordine: links.length + 1 });
  }
  if (!links.length) throw new Error('Nel PDF non sono stati trovati link Claude Artifact.');
  return { dataPdf: sources.map(pdfDate).find(Boolean) ?? null, link: links };
}
