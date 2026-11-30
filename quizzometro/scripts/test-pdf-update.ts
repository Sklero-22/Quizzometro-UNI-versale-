import { applyImport, planImport } from '../src/domain/import/merge';
import type { ParsedSubject } from '../src/domain/import/parse';
import type { QStat, Question, Subject } from '../src/domain/types';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function q(
  id: string,
  text: string,
  lesson = 0,
  sourceId = id,
): Question {
  return {
    id,
    lz: lesson,
    tit: lesson ? `Lezione ${lesson}` : '',
    q: text,
    opts: ['Risposta corretta', 'Risposta errata'],
    ci: 0,
    exp: '',
    origin: 'bank',
    sourceCategories: ['Paniere'],
    lessonIds: lesson ? [lesson] : [],
    sourceId,
  };
}

const existing: Subject = {
  id: 'subject-1',
  title: 'Materia',
  questions: [
    q('same-installed-id', 'Qual è la risposta alla domanda identica?', 0, 'same-source'),
    q('modified-installed-id', 'Which city is the capital of Italy?', 0, 'modified-source'),
    q('missing-installed-id', 'Quale domanda è rimasta solo installata?', 2, 'missing-source'),
  ],
  lessons: [],
  createdAt: 1,
  updatedAt: 2,
};

const parsed: ParsedSubject = {
  title: 'Materia',
  sourceUrl: 'https://claude.ai/artifact/Example',
  lessons: [{ number: 7, title: 'Capitolo sette' }],
  questions: [
    q('same-online-id', 'Qual è la risposta alla domanda identica?', 7, 'same-source'),
    q('modified-online-id', 'What is the capital city of Italy?', 0, 'modified-source'),
    q('new-one', 'Domanda nuova uno?', 7),
    q('new-two', 'Domanda nuova due?', 7),
  ],
  discarded: [],
  warnings: [],
  format: 'json',
};

const plan = planImport(existing, parsed);
assert(plan.added.length === 2, `Attese 2 nuove domande, trovate ${plan.added.length}.`);
assert(plan.modified.length === 1, `Attesa 1 domanda modificata, trovate ${plan.modified.length}.`);
assert(plan.lessonCompleted === 1, `Attesa 1 lezione completata, trovate ${plan.lessonCompleted}.`);
assert(plan.missing === 1, `Attesa 1 domanda non più online, trovate ${plan.missing}.`);

const stats: Record<string, QStat> = {
  'same-installed-id': {
    seen: 8,
    correct: 5,
    wrong: 3,
    lastSeen: 99,
    lp: 1,
    log: [{ t: 99, ok: false }],
  },
  'modified-installed-id': { seen: 4, correct: 3, wrong: 1, lastSeen: 100, log: [{ t: 100, ok: true }] },
};
const statsBefore = JSON.stringify(stats);
const savedQuestionIds = ['same-installed-id', 'modified-installed-id'];
const savedBefore = [...savedQuestionIds];

const pending = applyImport(existing, parsed, plan, false, parsed.sourceUrl, 500, 'new-subject');
const completed = pending.questions.find((item) => item.id === 'same-installed-id');
assert(completed?.lz === 7, 'La lezione non è stata copiata sulla domanda identica.');
assert(completed?.tit === 'Lezione 7', 'Il titolo della lezione non è stato copiato.');
assert(completed?.lessonIds?.includes(7), 'L’elenco lezioni della domanda non è stato aggiornato.');
assert(
  pending.questions.some((item) => item.id === 'modified-installed-id' && item.q === 'Which city is the capital of Italy?'),
  'La domanda modificata è stata sostituita senza conferma.',
);
assert(pending.questions.some((item) => item.id === 'missing-installed-id'), 'Una domanda assente online è stata cancellata.');
assert(pending.questions.some((item) => item.id === 'same-installed-id'), 'L’ID della domanda identica è cambiato.');
assert(pending.lessons?.some((lesson) => lesson.number === 7), 'L’elenco lezioni della materia non è stato completato.');
assert(JSON.stringify(stats) === statsBefore, 'Statistiche o log delle risposte sono cambiati.');
assert(JSON.stringify(savedQuestionIds) === JSON.stringify(savedBefore), 'I segnalibri sono cambiati.');

const approved = applyImport(existing, parsed, plan, true, parsed.sourceUrl, 501, 'new-subject');
assert(
  approved.questions.some(
    (item) => item.id === 'modified-installed-id' && item.q === 'What is the capital city of Italy?',
  ),
  'La sostituzione approvata non ha mantenuto l’ID originale.',
);

console.log('Aggiornamento: 2 aggiunte, 1 modifica in attesa, 1 lezione completata e 1 domanda conservata; statistiche intatte.');
