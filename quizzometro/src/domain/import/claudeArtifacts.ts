const MAX_HTML_BYTES = 12 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 25_000;
const CLAUDE_APP_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

export interface ArtifactVersion {
  uuid: string;
  ver: string;
}

export function normalizeArtifactUrl(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'claude.ai') return undefined;
    const match = /^\/artifact\/([A-Za-z0-9_-]+)\/?$/i.exec(url.pathname);
    return match ? `https://claude.ai/artifact/${match[1]}` : undefined;
  } catch {
    return undefined;
  }
}

async function fetchTimed(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Tempo scaduto durante il controllo del link Claude.');
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

export async function getArtifactVersion(
  artifactUrl: string,
  cachedUuid?: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ArtifactVersion> {
  const normalizedUrl = normalizeArtifactUrl(artifactUrl);
  if (!normalizedUrl) throw new Error('Il link non è un Artifact Claude valido.');
  const referer = normalizedUrl;
  let uuid = cachedUuid;

  if (!uuid || !/^[0-9a-f-]{36}$/i.test(uuid)) {
    const pageResponse = await fetchTimed(
      referer,
      { headers: { Accept: 'text/html', 'User-Agent': CLAUDE_APP_USER_AGENT } },
      timeoutMs,
      signal,
    );
    if (!pageResponse.ok) {
      throw new Error(`Claude ha risposto con errore ${pageResponse.status} aprendo l’Artifact.`);
    }
    const page = await pageResponse.text();
    if (page.length > MAX_HTML_BYTES) throw new Error('La pagina dell’Artifact supera il limite di 12 MB.');
    uuid = /\bdata-frame-uuid=["']([0-9a-f-]{36})["']/i.exec(page)?.[1];
  }
  if (!uuid || !/^[0-9a-f-]{36}$/i.test(uuid)) {
    throw new Error('Non riesco a identificare l’Artifact nel link Claude.');
  }

  const metadataUrl = `https://claude.ai/api/frame/${uuid}?via=user_open&bk=initial&actor=id&vt=1&rw=1`;
  const metadataResponse = await fetchTimed(
    metadataUrl,
    {
      headers: {
        Accept: 'application/json',
        Origin: 'https://claude.ai',
        Referer: referer,
        'User-Agent': CLAUDE_APP_USER_AGENT,
        'X-Frame-CP': 'go',
        'X-Frame-Platform': 'android',
        'X-Frame-Surface': 'standalone',
        'X-Frame-Session-Id': `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      },
    },
    timeoutMs,
    signal,
  );
  if (!metadataResponse.ok) {
    throw new Error(
      metadataResponse.status === 403 || metadataResponse.status === 404
        ? 'Claude non consente di leggere questo Artifact. Verifica che il link sia pubblico.'
        : `Claude ha risposto con errore ${metadataResponse.status} recuperando i dati dell’Artifact.`,
    );
  }

  const metadata = (await metadataResponse.json()) as { kind?: string; ver?: string };
  if (metadata.kind !== 'public') {
    throw new Error('Questo Artifact Claude non è pubblico o richiede un accesso personale.');
  }
  if (!metadata.ver || !/^[A-Za-z0-9._-]{1,64}$/.test(metadata.ver)) {
    throw new Error('Claude ha restituito una versione dell’Artifact non valida.');
  }
  return { uuid, ver: metadata.ver };
}

export async function downloadArtifact(
  uuid: string,
  ver: string,
  artifactUrl?: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string> {
  if (!/^[0-9a-f-]{36}$/i.test(uuid) || !/^[A-Za-z0-9._-]{1,64}$/.test(ver)) {
    throw new Error('I dati di versione dell’Artifact non sono validi.');
  }
  const referer = normalizeArtifactUrl(artifactUrl) ?? 'https://claude.ai/';
  const frameUrl = `https://${uuid}.frame.claudeusercontent.com/_f/${ver}/`;
  const frameResponse = await fetchTimed(
    frameUrl,
    { headers: { Accept: 'text/html', Referer: referer, 'User-Agent': CLAUDE_APP_USER_AGENT } },
    timeoutMs,
    signal,
  );
  if (!frameResponse.ok) {
    throw new Error(`Non riesco a scaricare il contenuto dell’Artifact (errore ${frameResponse.status}).`);
  }
  const html = await frameResponse.text();
  if (html.length > MAX_HTML_BYTES) throw new Error('Il contenuto dell’Artifact supera il limite di 12 MB.');
  return html;
}

/** Mantiene il flusso usato dal comando “Scarica”: risolve versione e contenuto in un solo passaggio. */
export async function fetchClaudeArtifactHtml(artifactUrl: string): Promise<string> {
  const version = await getArtifactVersion(artifactUrl);
  return downloadArtifact(version.uuid, version.ver, artifactUrl);
}

export function extractArtifactUpdatedAt(html: string): string | undefined {
  const match = /\bQUESTIONS_UPDATED\s*=\s*(?:"([^"]*)"|'([^']*)'|(\d+))/i.exec(html);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? undefined;
}
