import { applyImport, contentKey, planImport } from '../src/domain/import/merge';
import {
  applyRemoteMetadata,
  clearRemoteCacheForUrls,
  createCoalescedSubjectCheckQueue,
  evaluate,
  fetchRemote,
  fetchRemoteBatch,
  SUBJECT_UPDATE_CACHE_LIMIT,
  SUBJECT_UPDATE_LINK_TIMEOUT_MS,
  type RemoteRequest,
} from '../src/domain/import/subjectUpdates';
import type { ParsedSubject } from '../src/domain/import/parse';
import type { Question, Subject } from '../src/domain/types';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function question(
  id: string,
  text: string,
  options = ['Risposta corretta', 'Risposta errata'],
  correctIndex = 0,
  lesson = 0,
  lessonTitle = '',
): Question {
  return {
    id,
    sourceId: id,
    lz: lesson,
    tit: lessonTitle,
    q: text,
    opts: options,
    ci: correctIndex,
    exp: '',
    origin: 'bank',
    sourceCategories: ['Paniere'],
    lessonIds: lesson ? [lesson] : [],
  };
}

function parsed(title: string, questions: Question[], sourceUrl?: string): ParsedSubject {
  return {
    title,
    sourceUrl,
    lessons: [],
    questions,
    discarded: [],
    warnings: [],
    format: 'html',
  };
}

function subject(
  id: string,
  title: string,
  questions: Question[],
  sourceUrl?: string,
): Subject {
  return { id, title, questions, lessons: [], createdAt: 1, updatedAt: 1, sourceUrl };
}

function htmlFor(title: string, questions: Question[]): string {
  const quote = (value: string) => value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const rows = questions
    .map(
      (item) =>
        `{ id: '${quote(item.sourceId ?? item.id)}', question: '${quote(item.q)}', options: [${item.opts
          .map((option) => `'${quote(option)}'`)
          .join(', ')}], correctIndex: ${item.ci}${item.lz ? `, L: ${item.lz}` : ''}${item.tit ? `, lt: '${quote(item.tit)}'` : ''} }`,
    )
    .join(',\n');
  return `<title>Quiz Attivo · ${title}</title><script>const QUESTIONS = [${rows}];</script>`;
}

const fixturesByArtifact = new Map<string, { uuid: string; ver: string; html: string }>();
const fixturesByUuid = new Map<string, { artifact: string; ver: string; html: string }>();
let fetchCalls = 0;
let activeFetches = 0;
let maxActiveFetches = 0;
let slowStarted: (() => void) | null = null;

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  fetchCalls += 1;
  activeFetches += 1;
  maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
  try {
    if (url.pathname.startsWith('/artifact/')) {
      const artifact = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? '');
      if (artifact === 'fail') return new Response('no', { status: 503 });
      if (artifact === 'slow') {
        slowStarted?.();
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return reject(new Error('missing abort signal'));
          signal.addEventListener(
            'abort',
            () => reject(new Error('aborted by test')),
            { once: true },
          );
        });
      }
      const fixture = fixturesByArtifact.get(artifact);
      if (!fixture) return new Response('missing', { status: 404 });
      await new Promise((resolve) => setTimeout(resolve, 8));
      return new Response(`<div data-frame-uuid="${fixture.uuid}"></div>`, { status: 200 });
    }

    if (url.pathname.startsWith('/api/frame/')) {
      const uuid = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
      const fixture = fixturesByUuid.get(uuid);
      await new Promise((resolve) => setTimeout(resolve, 8));
      if (!fixture) return new Response('missing', { status: 404 });
      return new Response(JSON.stringify({ kind: 'public', ver: fixture.ver }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.hostname.endsWith('.frame.claudeusercontent.com')) {
      const uuid = url.hostname.split('.')[0];
      const fixture = fixturesByUuid.get(uuid);
      await new Promise((resolve) => setTimeout(resolve, 8));
      if (!fixture) return new Response('missing', { status: 404 });
      return new Response(fixture.html, { status: 200 });
    }

    return new Response('unexpected URL', { status: 404 });
  } finally {
    activeFetches -= 1;
  }
}) as typeof fetch;

async function run(): Promise<void> {
  try {
    assert(SUBJECT_UPDATE_CACHE_LIMIT === 30, 'La cache deve conservare al massimo 30 versioni.');
    assert(SUBJECT_UPDATE_LINK_TIMEOUT_MS === 25_000, 'Ogni link deve avere un limite di 25 secondi.');

    const cacheUrl = 'https://claude.ai/artifact/cache-test';
    const cacheUuid = '00000000-0000-0000-0000-000000000001';
    const cacheQuestion = question('CACHE_Q1', 'Qual è la risposta del quiz?');
    fixturesByArtifact.set('cache-test', {
      uuid: cacheUuid,
      ver: 'v1',
      html: htmlFor('Materia cache', [cacheQuestion]),
    });
    fixturesByUuid.set(cacheUuid, {
      artifact: 'cache-test',
      ver: 'v1',
      html: htmlFor('Materia cache', [cacheQuestion]),
    });
    clearRemoteCacheForUrls([cacheUrl]);
    const remote = await fetchRemote(cacheUrl);
    assert(!!remote.parsed, 'Il contenuto remoto non è stato letto.');
    const callsAfterDownload = fetchCalls;
    const imported = applyImport(
      undefined,
      remote.parsed,
      planImport(undefined, remote.parsed),
      false,
      cacheUrl,
      10,
      'cache-subject',
    );
    const afterImport = evaluate(remote, [imported]);
    assert(afterImport.status === 'current', 'Dopo l’importazione la riga deve risultare aggiornata.');
    assert(fetchCalls === callsAfterDownload, 'La rivalutazione dopo l’importazione non deve fare nuove richieste.');

    const original = question('Q_MOD', 'Qual è la capitale della Francia?');
    const changed = question('Q_MOD', 'Qual è la capitale della Francia?', ['Parigi', 'Lione'], 0);
    const target = subject('ignored-subject', 'Geografia', [original], 'https://claude.ai/artifact/geo');
    const firstChange = evaluate(
      { url: 'https://claude.ai/artifact/geo', parsed: parsed('Geografia', [changed]) },
      [target],
    );
    assert(firstChange.modified === 1, 'La modifica non accettata deve restare visibile.');
    const ignored = evaluate(
      { url: 'https://claude.ai/artifact/geo', parsed: parsed('Geografia', [changed]) },
      [target],
      { 'ignored-subject': [contentKey(changed)] },
    );
    assert(ignored.status === 'current' && ignored.ignoredModified === 1, 'L’elemento ignorato deve sparire dagli avvisi.');
    const changedAgain = question('Q_MOD', 'Qual è la capitale della Francia?', ['Parigi', 'Marsiglia'], 0);
    const resurfaced = evaluate(
      { url: 'https://claude.ai/artifact/geo', parsed: parsed('Geografia', [changedAgain]) },
      [target],
      { 'ignored-subject': [contentKey(changed)] },
    );
    assert(resurfaced.modified === 1 && resurfaced.ignoredModified === 0, 'Una modifica successiva deve tornare visibile.');

    const baseQuestion = question('Q_BASE', 'Domanda originale?');
    const installed = subject('installed', 'Materia aggiornata', [baseQuestion], 'https://claude.ai/artifact/merge');
    const modifiedQuestion = question('Q_BASE', 'Domanda corretta?', ['Nuova risposta', 'Risposta errata'], 0);
    const addedQuestion = question('Q_NEW', 'Domanda aggiunta?');
    const incoming = parsed('Materia aggiornata', [modifiedQuestion, addedQuestion]);
    const update = evaluate({ url: installed.sourceUrl!, parsed: incoming }, [installed]);
    assert(update.added === 1 && update.modified === 1, 'Il piano deve distinguere aggiunte e modifiche.');
    const partial = applyImport(installed, incoming, update.plan!, false, installed.sourceUrl, 20, 'partial-subject');
    assert(partial.questions.some((item) => item.id === 'Q_NEW'), 'Le nuove domande devono essere importate.');
    assert(
      partial.questions.some((item) => item.id === 'Q_BASE' && item.q === baseQuestion.q),
      'Una modifica non accettata non deve sostituire la domanda attuale.',
    );
    const pendingAgain = evaluate({ url: installed.sourceUrl!, parsed: incoming }, [partial]);
    assert(pendingAgain.added === 0 && pendingAgain.modified === 1, 'La modifica non accettata deve restare in attesa.');

    const releaseFirst: { resolve: () => void } = { resolve: () => undefined };
    const startedFirst: { resolve: () => void } = { resolve: () => undefined };
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst.resolve = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst.resolve = resolve;
    });
    let installedCount = 1;
    const observed: { count: number; manual: boolean }[] = [];
    const queue = createCoalescedSubjectCheckQueue(async (options) => {
      observed.push({ count: installedCount, manual: options.manual });
      if (observed.length === 1) {
        startedFirst.resolve();
        await firstGate;
      }
    });
    const firstRequest = queue.request({ manual: false });
    await firstStarted;
    installedCount = 2;
    const queuedRequest = queue.request({ manual: true });
    assert(firstRequest === queuedRequest, 'Le chiamate simultanee devono condividere l’operazione in corso.');
    releaseFirst.resolve();
    await firstRequest;
    assert(observed.length === 2, 'Una seconda chiamata durante il controllo deve richiedere un nuovo giro.');
    assert(observed[1].count === 2 && observed[1].manual, 'Il secondo giro deve usare i dati più recenti.');

    const titleUrl = 'https://claude.ai/artifact/title-match';
    const titleQuestion = question('TITLE_Q', 'Domanda per materia con titolo.');
    const titleTarget = subject('title-subject', 'Materia con titolo', [titleQuestion]);
    const titleRemote = {
      url: titleUrl,
      uuid: '00000000-0000-0000-0000-000000000005',
      ver: 'v5',
      parsed: parsed('Quiz Attivo · Materia con titolo', [titleQuestion]),
    };
    const titleEvaluation = evaluate(titleRemote, [titleTarget]);
    assert(titleEvaluation.subjectId === titleTarget.id && titleEvaluation.status === 'current', 'La materia senza link deve essere riconosciuta dal titolo.');
    const linked = applyRemoteMetadata(titleTarget, titleRemote, 50);
    assert(linked.sourceUrl === titleUrl && linked.artifactFrameUuid === titleRemote.uuid && linked.artifactRemoteVer === 'v5', 'Il link e la versione devono essere salvati come metadati.');
    assert(linked.questions === titleTarget.questions, 'L’associazione del link non deve modificare le domande.');

    const coded = subject('coded-subject', 'Banca con codici', [
      question('CODE_1', 'What is the capital city of Italy?'),
      question('CODE_2', 'Which planet is known as the Red Planet?'),
    ]);
    const codedRemote = parsed('Banca con codici', [
      question('NEW_CODE', 'What is the capital of Italy?'),
    ]);
    const codedPlan = planImport(coded, codedRemote);
    assert(codedPlan.added.length === 1 && codedPlan.modified.length === 0, 'Una domanda con codice nuovo non deve essere associata per somiglianza.');

    const noLesson = question('LESSON_Q', 'Domanda senza capitolo.');
    const noLessonSubject = subject('lessons', 'Lezioni', [noLesson]);
    const noLessonPlan = planImport(noLessonSubject, parsed('Lezioni', [question('LESSON_Q', noLesson.q)]));
    assert(noLessonPlan.lessonCompleted === 0, 'Due versioni senza lezione non devono contare come completamento.');
    const lessonPlan = planImport(
      noLessonSubject,
      parsed('Lezioni', [question('LESSON_Q', noLesson.q, undefined, 0, 4, 'Capitolo quattro')]),
    );
    assert(lessonPlan.lessonCompleted === 1, 'Una lezione nuova deve essere conteggiata.');

    const parallelRequests: RemoteRequest[] = [];
    for (let index = 0; index < 5; index += 1) {
      const artifact = `parallel-${index}`;
      const uuid = `00000000-0000-0000-0000-${String(index + 10).padStart(12, '0')}`;
      const fixtureQuestion = question(`PAR_${index}`, `Domanda del quiz ${index}?`);
      const fixtureHtml = htmlFor(`Materia ${index}`, [fixtureQuestion]);
      fixturesByArtifact.set(artifact, { uuid, ver: 'v1', html: fixtureHtml });
      fixturesByUuid.set(uuid, { artifact, ver: 'v1', html: fixtureHtml });
      parallelRequests.push({ url: `https://claude.ai/artifact/${artifact}` });
    }
    maxActiveFetches = 0;
    const parallel = await fetchRemoteBatch(parallelRequests);
    assert(parallel.length === 5 && parallel.every((item) => !!item.parsed), 'Tutti i link validi devono essere controllati.');
    assert(maxActiveFetches <= 3 && maxActiveFetches >= 2, 'Il controllo deve eseguire al massimo tre richieste contemporanee.');
    const failed = await fetchRemoteBatch([{ url: 'https://claude.ai/artifact/fail' }]);
    assert(failed[0]?.error, 'Gli errori di rete devono essere restituiti alla riga interessata.');

    let signalSlowStarted: (() => void) | null = null;
    const slowStartedPromise = new Promise<void>((resolve) => {
      signalSlowStarted = resolve;
    });
    slowStarted = signalSlowStarted;
    const controller = new AbortController();
    const aborted = fetchRemoteBatch([{ url: 'https://claude.ai/artifact/slow' }], { signal: controller.signal });
    await slowStartedPromise;
    controller.abort();
    const abortedRows = await aborted;
    assert(abortedRows.length === 0, 'La chiusura della schermata deve annullare le richieste attive.');

    console.log(
      `Aggiornamenti PDF: cache ${SUBJECT_UPDATE_CACHE_LIMIT}, confronto e ignorati, accettazione selettiva, controlli simultanei, link associato e richieste annullabili verificati (${fetchCalls} chiamate simulate).`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// Lezione spostata online: dopo l'aggiornamento l'avviso "lezioni completate" non deve ripetersi.
{
  const installed: Subject = {
    id: 'lesson-moved',
    title: 'Lezione spostata',
    questions: [question('X1.1', 'Domanda spostata di lezione nel quiz online', undefined, 0, 5, 'Lezione 5')],
    lessons: [{ number: 5, title: 'Lezione 5' }],
    createdAt: 1,
    updatedAt: 1,
  };
  const incoming: ParsedSubject = {
    title: 'Lezione spostata',
    questions: [question('X1.1', 'Domanda spostata di lezione nel quiz online', undefined, 0, 7, 'Lezione 7')],
    lessons: [{ number: 7, title: 'Lezione 7' }],
    warnings: [],
  } as unknown as ParsedSubject;
  const first = planImport(installed, incoming);
  assert(first.lessonCompleted === 1, 'La nuova lezione della domanda deve essere proposta una volta.');
  const updated = applyImport(installed, incoming, first, false, undefined, 2, 'unused');
  const second = planImport(updated, incoming);
  assert(second.lessonCompleted === 0, 'Dopo l’aggiornamento la stessa lezione non deve essere riproposta.');
  console.log('Lezione spostata: proposta una sola volta.');
}

void run();
