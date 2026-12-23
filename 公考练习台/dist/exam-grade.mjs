export function normalizedAnswer(value) {
  return [...new Set(String(value || '').normalize('NFKC').toUpperCase().match(/[A-H]/g) || [])].sort().join('');
}

export function gradeQuestion(question, response, guessed = false) {
  const selected = normalizedAnswer(response);
  const correct = normalizedAnswer(question.correct.join(''));
  const status = !correct ? 'ungradable' : !selected ? 'unanswered' : selected === correct ? 'correct' : 'wrong';
  return {
    number: question.number, module: question.module, selected, correct, status,
    reflection: '', cause: '', tags: [], guessed: guessed === true,
  };
}

function emptyTotals() {
  return { total: 0, gradeable: 0, correct: 0, wrong: 0, unanswered: 0, ungradable: 0,
    guessed: 0, guessedCorrect: 0, guessedGradeable: 0 };
}

export function summarize(questions) {
  const overall = emptyTotals();
  const sections = new Map();
  for (const row of questions) {
    if (!sections.has(row.module)) sections.set(row.module, emptyTotals());
    for (const totals of [overall, sections.get(row.module)]) {
      totals.total += 1;
      totals[row.status] += 1;
      if (row.status !== 'ungradable') totals.gradeable += 1;
      if (row.guessed) {
        totals.guessed += 1;
        if (row.status === 'correct') totals.guessedCorrect += 1;
        if (row.status !== 'ungradable') totals.guessedGradeable += 1;
      }
    }
  }
  return { overall, sections };
}

export function scoreRate({ gradeable, correct }) {
  return gradeable ? new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 }).format(correct / gradeable) : '—';
}

export function allowsMultiple(question) {
  return question.allowsMultiple === true || question.correct.length > 1;
}

export function groupQuestions(questions) {
  const groups = new Map();
  for (const question of questions) {
    const band = Math.floor((question.number - 1) / 5);
    if (!groups.has(band)) groups.set(band, []);
    groups.get(band).push(question);
  }
  return [...groups.values()];
}

export function readAnswerGroup(text, questions) {
  const cleaned = text.normalize('NFKC').toUpperCase().trim();
  const multi = questions.some(allowsMultiple);
  const tokens = multi
    ? cleaned.split(/[\s,，、]+/u).filter(Boolean)
    : [...cleaned.replace(/[\s,，、]+/gu, '')];
  const positions = questions.map((question, index) => ({ number: question.number, value: tokens[index] || '' }));
  const answers = {};
  if (tokens.length > questions.length) {
    return { positions, answers, error: `本组最多 ${questions.length} 题，当前有 ${tokens.length} 个答案位。` };
  }
  for (const [index, token] of tokens.entries()) {
    if (token === '-') continue;
    const question = questions[index];
    const keys = question.options.map(option => option.key);
    const answer = normalizedAnswer(token);
    if (multi && token.length > 1 && !allowsMultiple(question)) {
      return { positions, answers, error: `第 ${question.number} 题是单选。这组含不定项，请用空格分开各题。` };
    }
    if (!/^[A-H]+$/.test(token) || answer.length !== token.length ||
        [...answer].some(key => !keys.includes(key))) {
      return { positions, answers, error: keys.length
        ? `第 ${question.number} 题请在 ${keys.join('、')} 中录入有效选项。`
        : `第 ${question.number} 题缺少可识别的选项，可用 - 跳过。` };
    }
    answers[question.number] = answer;
  }
  return { positions, answers, error: '' };
}
