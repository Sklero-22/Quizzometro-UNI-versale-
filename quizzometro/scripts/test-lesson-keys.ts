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
