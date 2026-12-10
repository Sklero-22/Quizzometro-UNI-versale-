import { contentKey, planImport, type ImportPlan } from './merge';
import {
  downloadArtifact,
  extractArtifactUpdatedAt,
  getArtifactVersion,
  normalizeArtifactUrl,
} from './claudeArtifacts';
import { normText, parseSubjectText, type ParsedSubject } from './parse';
import type { Subject } from '../types';

export const SUBJECT_UPDATE_CACHE_LIMIT = 30;
export const SUBJECT_UPDATE_LINK_TIMEOUT_MS = 25_000;

export interface RemoteSubject {
  url: string;
  uuid?: string;
  ver?: string;
  updatedAt?: string;
  parsed?: ParsedSubject;
  error?: string;
  /** The remote version is unchanged, but its parsed content is not in this session's cache. */
  versionUnchanged?: boolean;
}

export interface RemoteRequest {
  url: string;
  knownUuid?: string;
  knownVer?: string;
}

export interface RemoteBatchOptions {
  signal?: AbortSignal;
  cacheOnly?: boolean;
  onProgress?: (completed: number, total: number) => void;
}

export interface EvaluatedSubject {
  status: 'new' | 'updated' | 'current' | 'error';
  subjectId?: string;
  target?: Subject;
  added: number;
  modified: number;
  ignoredModified: number;
  lessonCompleted: number;
  missing: number;
  plan: ImportPlan | null;
}

interface CachedRemote {
  url: string;
  uuid: string;
  ver: string;
  updatedAt?: string;
  parsed: ParsedSubject;
}

const cache = new Map<string, CachedRemote>();

function normalizedUrl(value: string): string {
  return normalizeArtifactUrl(value) ?? value.trim().replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
}

function cacheKey(uuid: string, ver: string): string {
  return `${uuid}@${ver}`;
}

function remember(key: string, remote: CachedRemote): void {
  cache.delete(key);
  cache.set(key, remote);
  while (cache.size > SUBJECT_UPDATE_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function materialize(entry: CachedRemote, url = entry.url): RemoteSubject {
  return {
    url,
    uuid: entry.uuid,
    ver: entry.ver,
    updatedAt: entry.updatedAt,
    parsed: { ...entry.parsed, sourceUrl: url },
  };
}

export function clearRemoteCacheForUrls(urls: string[]): void {
  const wanted = new Set(urls.map(normalizedUrl));
  for (const [key, entry] of cache) {
    if (wanted.has(entry.url)) cache.delete(key);
  }
}

export function getCachedRemote(
  url: string,
  knownUuid?: string,
  knownVer?: string,
): RemoteSubject | undefined {
  const normalized = normalizedUrl(url);
  let matchKey: string | undefined;
  let match: CachedRemote | undefined;
  for (const [key, entry] of cache) {
    if (
      entry.url === normalized &&
      (!knownUuid || entry.uuid === knownUuid) &&
      (!knownVer || entry.ver === knownVer)
    ) {
      matchKey = key;
      match = entry;
    }
  }
  if (!match || !matchKey) return undefined;
  remember(matchKey, match);
  return materialize(match, normalized);
}

export async function fetchRemote(
  url: string,
  knownUuid?: string,
  signal?: AbortSignal,
  knownVer?: string,
): Promise<RemoteSubject> {
  const normalized = normalizeArtifactUrl(url);
  if (!normalized) throw new Error('Il link non è un Artifact Claude valido.');
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abortFromCaller, { once: true });
  const timeout = setTimeout(() => controller.abort(), SUBJECT_UPDATE_LINK_TIMEOUT_MS);

  try {
    const version = await getArtifactVersion(
      normalized,
      knownUuid,
      SUBJECT_UPDATE_LINK_TIMEOUT_MS,
      controller.signal,
    );
    const key = cacheKey(version.uuid, version.ver);
    const cached = cache.get(key);
    if (cached) {
      remember(key, cached);
      return materialize(cached, normalized);
    }
    if (knownVer && version.ver === knownVer) {
      return {
        url: normalized,
        uuid: version.uuid,
        ver: version.ver,
        versionUnchanged: true,
      };
    }

    const html = await downloadArtifact(
      version.uuid,
      version.ver,
      normalized,
      SUBJECT_UPDATE_LINK_TIMEOUT_MS,
      controller.signal,
    );
    if (controller.signal.aborted) throw new Error('Controllo del link annullato.');
    const parsed = parseSubjectText(html, normalized.split('/').pop() ?? 'materia', 'auto');
    parsed.sourceUrl = normalized;
    const updatedAt = extractArtifactUpdatedAt(html);
    remember(key, { url: normalized, uuid: version.uuid, ver: version.ver, updatedAt, parsed });
    return {
      url: normalized,
      uuid: version.uuid,
      ver: version.ver,
      updatedAt,
      parsed,
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abortFromCaller);
  }
}

export async function fetchRemoteBatch(
  requests: RemoteRequest[],
  options: RemoteBatchOptions = {},
): Promise<RemoteSubject[]> {
  if (!requests.length) return [];
  const results: (RemoteSubject | undefined)[] = new Array(requests.length);
  let nextIndex = 0;
  let completed = 0;
  const worker = async () => {
    while (nextIndex < requests.length && !options.signal?.aborted) {
      const index = nextIndex++;
      const request = requests[index];
      let remote: RemoteSubject | undefined;
      if (options.cacheOnly) {
        remote = getCachedRemote(request.url, request.knownUuid, request.knownVer);
        if (!remote) {
          remote = {
            url: normalizedUrl(request.url),
            uuid: request.knownUuid,
            ver: request.knownVer,
            versionUnchanged: true,
          };
        }
      } else {
        try {
          remote = await fetchRemote(request.url, request.knownUuid, options.signal, request.knownVer);
        } catch (error) {
          if (options.signal?.aborted) return;
          remote = {
            url: normalizedUrl(request.url),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      results[index] = remote;
      completed += 1;
      options.onProgress?.(completed, requests.length);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(3, requests.length) }, () => worker()),
  );
  return results.filter((remote): remote is RemoteSubject => !!remote);
}

function titleKey(value: string): string {
  return normText(value.replace(/^\s*quiz\s+attivo\s*[·|—:-]\s*/i, ''));
}

export function matchSubject(
  subjects: Subject[],
  url: string,
  parsed?: ParsedSubject,
): Subject | undefined {
  const sourceKey = normalizedUrl(url);
  const bySource = subjects.find(
    (subject) => subject.sourceUrl && normalizedUrl(subject.sourceUrl) === sourceKey,
  );
  if (bySource) return bySource;
  const bySubjectKey = parsed?.subjectKey
    ? subjects.find((subject) => subject.subjectKey === parsed.subjectKey)
    : undefined;
  if (bySubjectKey) return bySubjectKey;
  return parsed
    ? subjects.find((subject) => titleKey(subject.title) === titleKey(parsed.title))
    : undefined;
}

export function evaluate(
  remote: RemoteSubject,
  subjects: Subject[],
  ignored: Record<string, string[]> = {},
): EvaluatedSubject {
  const target = matchSubject(subjects, remote.url, remote.parsed);
  if (remote.error) {
    return {
      status: 'error',
      subjectId: target?.id,
      target,
      added: 0,
      modified: 0,
      ignoredModified: 0,
      lessonCompleted: 0,
      missing: 0,
      plan: null,
    };
  }
  if (!remote.parsed) {
    return {
      status: 'current',
      subjectId: target?.id,
      target,
      added: 0,
      modified: 0,
      ignoredModified: 0,
      lessonCompleted: 0,
      missing: 0,
      plan: null,
    };
  }

  const originalPlan = planImport(target, remote.parsed);
  const ignoredKeys = new Set(target ? ignored[target.id] ?? [] : []);
  const ignoredModifiedPairs = originalPlan.modified.filter(({ next }) => ignoredKeys.has(contentKey(next)));
  const plan: ImportPlan = {
    ...originalPlan,
    modified: originalPlan.modified.filter(({ next }) => !ignoredKeys.has(contentKey(next))),
  };
  const status: EvaluatedSubject['status'] = !target
    ? 'new'
    : plan.added.length || plan.modified.length || plan.lessonCompleted
      ? 'updated'
      : 'current';
  return {
    status,
    subjectId: target?.id,
    target,
    added: plan.added.length,
    modified: plan.modified.length,
    ignoredModified: ignoredModifiedPairs.length,
    lessonCompleted: plan.lessonCompleted,
    missing: plan.missing,
    plan,
  };
}

export function applyRemoteMetadata(
  subject: Subject,
  remote: RemoteSubject,
  checkedAt: number,
): Subject {
  return {
    ...subject,
    sourceUrl: normalizedUrl(remote.url),
    artifactFrameUuid: remote.uuid ?? subject.artifactFrameUuid,
    artifactRemoteVer: remote.ver ?? subject.artifactRemoteVer,
    artifactRemoteUpdated: remote.updatedAt ?? subject.artifactRemoteUpdated,
    artifactLastCheck: checkedAt,
  };
}

export interface SubjectCheckOptions {
  manual: boolean;
  cacheOnly?: boolean;
}

function mergeCheckOptions(a: SubjectCheckOptions, b: SubjectCheckOptions): SubjectCheckOptions {
  return {
    manual: a.manual || b.manual,
    cacheOnly: !!a.cacheOnly && !!b.cacheOnly,
  };
}

/** Coalesces overlapping checks, then reruns once with the latest request options. */
export function createCoalescedSubjectCheckQueue(
  run: (options: SubjectCheckOptions) => Promise<void>,
): { request: (options: SubjectCheckOptions) => Promise<void> } {
  let inFlight: Promise<void> | null = null;
  let queued: SubjectCheckOptions | null = null;
  return {
    request(options) {
      if (inFlight) {
        queued = queued ? mergeCheckOptions(queued, options) : options;
        return inFlight;
      }
      const request = (async () => {
        let current: SubjectCheckOptions | null = options;
        while (current) {
          queued = null;
          await run(current);
          current = queued;
        }
      })().finally(() => {
        inFlight = null;
      });
      inFlight = request;
      return request;
    },
  };
}
