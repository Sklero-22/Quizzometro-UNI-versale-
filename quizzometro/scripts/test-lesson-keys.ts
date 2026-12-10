import { parseSubjectText } from '../src/domain/import/parse';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const question = (id: string, extra = '') =>
  `{ id: '${id}', question: 'Domanda ${id}', options: ['Corretta', 'Errata'], correctIndex: 0 ${extra} }`;

const html = `
<title>Quiz Attivo · Materia di prova</title>
<script>
const LESSONS = [
  { n: 5, t: 'Capitolo cinque' },
  { n: 7, t: 'Capitolo sette' },
  { n: 31, t: 'M3 · 1. Introduzione' },
];
const QUESTIONS = [
  ${question('X5.2')},
  ${question('Z7.1')},
  ${question('A3.1.301')},
  ${question('L_ARRAY', ', L: [5, 7]')},
  ${question('LT_TITLE', ", L: 8, lt: 'Titolo dalla chiave lt'")},
  ${question('X99.1')},
];
</script>`;

const parsed = parseSubjectText(html, 'materia.html');
const byId = new Map(parsed.questions.map((item) => [item.id, item]));
assert(parsed.format === 'html', 'Il file HTML non è stato riconosciuto.');
assert(parsed.lessons.some((lesson) => lesson.number === 5), 'LESSONS non è stato letto.');
assert(byId.get('X5.2')?.lz === 5, 'Il codice X5.2 non ha assegnato la lezione 5.');
assert(byId.get('Z7.1')?.lz === 7, 'Il codice Z7.1 non ha assegnato la lezione 7.');
assert(byId.get('A3.1.301')?.lz === 31, 'Il codice A3.1.301 non ha trovato M3 · 1.');
assert(
  JSON.stringify(byId.get('L_ARRAY')?.lessonIds) === JSON.stringify([5, 7]),
  'La chiave L con array non è stata letta.',
);
assert(byId.get('LT_TITLE')?.lz === 8, 'La chiave L numerica non è stata letta.');
assert(byId.get('LT_TITLE')?.tit === 'Titolo dalla chiave lt', 'Il titolo lt non è stato letto.');
assert(byId.get('X99.1')?.lz === 0, 'È stata inferita una lezione non dichiarata.');
assert(parsed.questions.length === 6, 'Una domanda valida è stata scartata.');

console.log('HTML: LESSONS/QUESTIONS, L numerico/array, lt e codici lezione verificati.');

// Formato "Quiz completo": const DATA = { Q: [...], T: {...} }, risposta corretta sempre in o[0].
const compactHtml = `<!doctype html><html><head><title>Quiz completo Marketing &amp; Digital</title></head><body><script>
const DATA = {"Q": [
  {"id": 1, "l": 3, "s": "P", "q": "Domanda del paniere?", "o": ["Giusta", "Errata 1", "Errata 2", "Errata 3"], "e": "Spiegazione", "t": 0},
  {"id": 2, "l": 0, "s": "W", "q": "Domanda sincrona senza lezione?", "o": ["Giusta W", "Errata W"], "e": "", "t": 0},
  {"id": 3, "l": 4, "s": "I", "q": "Domanda inedita?", "o": ["Giusta I", "Errata I"], "e": "", "t": 0, "b": "F"}
], "T": {"0": "Sincrone", "3": "Lezione tre", "4": "Lezione quattro"}};
const QUESTIONS = DATA.Q, TIT = DATA.T;
const QUESTIONS_UPDATED = "2026-12-07";
</script></body></html>`;
const compact = parseSubjectText(compactHtml, 'quiz.html');
const byCompactId = new Map(compact.questions.map((question) => [question.sourceId, question]));
assert(compact.title === 'Marketing & Digital', `Titolo del formato DATA errato: ${compact.title}`);
assert(compact.questions.length === 3, 'Formato DATA: domande mancanti.');
const first = byCompactId.get('1');
assert(first && first.opts[first.ci] === 'Giusta' && first.lz === 3 && first.tit === 'Lezione tre', 'Formato DATA: risposta o lezione errata.');
assert(byCompactId.get('2')?.lz === 0, 'Formato DATA: la lezione 0 deve restare senza lezione.');
assert(compact.lessons.length === 2 && !compact.lessons.some((lesson) => lesson.number === 0), 'Formato DATA: elenco lezioni errato.');
assert((byCompactId.get('3')?.sourceCategories ?? []).includes('Inedite'), 'Formato DATA: fonte non letta.');
console.log('HTML: formato DATA {Q, T} (Quiz completo) verificato.');
