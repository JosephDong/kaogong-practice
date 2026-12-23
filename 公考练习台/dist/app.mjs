import { getCatalog, loadPaper } from './bank.mjs';
import { element, addInline, renderText, releaseImages } from './render.mjs';

const $ = id => document.getElementById(id);
const fields = ['subject', 'region', 'year', 'paper'].map($);
const recordKey = 'gwy-practice.records.v1';
const resumeKey = 'gwy-practice.resume.v1';
const sourceHome = 'https://github.com/ProfessorZhi/gwy-zhenti';
const subjectNames = { xingce: '行测', shenlun: '申论' };
const viewNames = { practice: '做题练习', review: '错题与收藏', library: '题源目录' };
const preferredRegions = ['国考', '北京', '山东', '浙江', '江苏', '广东'];

function readStorage(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

const saved = readStorage(recordKey, {});
const state = {
  catalog: [],
  catalogById: new Map(),
  records: new Map(Object.entries(saved && typeof saved === 'object' ? saved : {})),
  entry: null,
  questions: [],
  position: 0,
  selected: new Set(),
  draft: '',
  redo: false,
  view: 'practice',
  reviewFilter: 'wrong',
  libraryLimit: 32,
  runningSince: 0,
  elapsed: 0,
  request: 0,
  retry: null,
  saveWarningShown: false,
};

function putStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    if (!state.saveWarningShown) {
      state.saveWarningShown = true;
      showToast('浏览器暂时无法保存进度，本次仍可继续做题。');
    }
  }
}

let toastTimer;
function showToast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3000);
}

function currentQuestion() {
  return state.questions[state.position];
}

function recordFor(question) {
  return state.records.get(question?.id) || {};
}

function saveRecord(question, fieldsToSave) {
  if (!question || !state.entry) return;
  const record = {
    ...recordFor(question),
    ...fieldsToSave,
    paperId: state.entry.id,
    number: question.number,
    questionId: question.id,
    updated: Date.now(),
  };
  state.records.set(question.id, record);
  putStorage(recordKey, Object.fromEntries(state.records));
  updateReviewBadge();
}

function rankRegion(region) {
  const rank = preferredRegions.indexOf(region);
  return rank === -1 ? preferredRegions.length : rank;
}

function entryTitle(entry) {
  if (!entry) return '';
  return [entry.region, entry.year + ' 年', subjectNames[entry.subject], entry.variant].filter(Boolean).join(' ');
}

function assignOptions(select, options, selection) {
  select.replaceChildren(...options.map(option => {
    const node = element('option', '', option.label);
    node.value = String(option.value);
    return node;
  }));
  select.disabled = !options.length;
  if (options.some(option => String(option.value) === String(selection))) select.value = String(selection);
}

function updateFilters(target) {
  const subject = $('subject');
  const region = $('region');
  const year = $('year');
  const paper = $('paper');
  subject.value = target?.subject || subject.value || 'xingce';
  const relevant = state.catalog.filter(entry => entry.subject === subject.value);
  const regions = [...new Set(relevant.map(entry => entry.region))].sort((a, b) =>
    rankRegion(a) - rankRegion(b) || a.localeCompare(b, 'zh-CN'));
  assignOptions(region, regions.map(value => ({ value, label: value })), target?.region ?? region.value);
  const regional = relevant.filter(entry => entry.region === region.value);
  const years = [...new Set(regional.map(entry => entry.year))].sort((a, b) => b - a);
  assignOptions(year, years.map(value => ({ value, label: value + ' 年' })), target?.year ?? year.value);
  const entries = regional.filter(entry => String(entry.year) === year.value).sort((a, b) =>
    Number(b.variant.includes('副省级')) - Number(a.variant.includes('副省级')) ||
    a.variant.localeCompare(b.variant, 'zh-CN'));
  assignOptions(paper, entries.map(entry => ({ value: entry.id, label: entry.variant || entry.label || '统考' })), target?.id ?? paper.value);
  $('start').disabled = !entries.length;
}

function connection(status, text) {
  $('connection').dataset.state = status;
  $('connection').textContent = text;
}

function showQuestionState(title, copy, kind, retryAction, source = sourceHome) {
  $('question-card').hidden = true;
  $('question-state').hidden = false;
  $('paper-card').setAttribute('aria-busy', String(kind === 'loading'));
  $('question-state').dataset.kind = kind;
  $('state-title').textContent = title;
  $('state-copy').textContent = copy;
  $('retry-load').hidden = !retryAction;
  $('error-link').hidden = kind !== 'error';
  $('error-link').href = source;
  state.retry = retryAction;
}

async function initialize() {
  connection('loading', '连接题库中');
  showQuestionState('正在读取在线题库', '稍等片刻，试卷准备好后就可以开始练习。', 'loading');
  try {
    const entries = await getCatalog();
    if (!entries.length) throw new Error('No papers');
    state.catalog = entries;
    state.catalogById = new Map(entries.map(entry => [entry.id, entry]));
    const resume = readStorage(resumeKey, {});
    const last = state.catalogById.get(resume?.paperId);
    const preferred = state.catalog
      .filter(entry => entry.subject === 'xingce' && entry.region === '国考')
      .sort((a, b) => b.year - a.year || Number(b.variant.includes('副省级')) - Number(a.variant.includes('副省级')))[0];
    const initial = last || preferred || entries[0];
    updateFilters(initial);
    if (state.view === 'library') renderLibrary();
    if (state.view === 'review') renderReview();
    await openPaper(initial, last ? resume.questionId : null);
  } catch {
    connection('error', '题库连接失败');
    showQuestionState('在线题库暂时无法连接', '检查网络后重试。也可以先打开题源网站查看试卷。', 'error', initialize);
    if (state.view === 'library') renderLibrary();
  }
}

async function openPaper(entry, questionId = null, redo = false) {
  if (!entry) return;
  if (state.entry?.id === entry.id && state.questions.length) {
    const position = questionId ? state.questions.findIndex(question => question.id === questionId) : state.position;
    setPosition(Math.max(position, 0), { redo, scroll: Boolean(questionId) });
    return;
  }
  const request = ++state.request;
  releaseImages();
  state.entry = null;
  state.questions = [];
  state.position = 0;
  state.runningSince = 0;
  state.elapsed = 0;
  updateTimer();
  updateGrid();
  $('session-strip').hidden = true;
  connection('loading', '正在读取试卷');
  showQuestionState('正在读取试卷', entryTitle(entry), 'loading');
  $('start').disabled = true;
  try {
    const questions = await loadPaper(entry);
    if (request !== state.request) return;
    if (!questions.length) throw new Error('Empty paper');
    state.entry = entry;
    state.questions = questions;
    $('paper-source').href = entry.sourceUrl;
    $('session-label').textContent = entryTitle(entry);
    $('session-strip').hidden = false;
    if (state.view === 'practice') state.runningSince = Date.now();
    connection('ready', '在线题库已连接');
    const position = questionId ? questions.findIndex(question => question.id === questionId) : 0;
    if (questionId && position < 0) showToast('题源中的题号已更新，已打开这套试卷。');
    setPosition(Math.max(position, 0), { redo, scroll: Boolean(questionId) });
  } catch {
    if (request !== state.request) return;
    connection('error', '试卷读取失败');
    showQuestionState('暂时无法打开这份试卷', '可重新加载，或从题源目录更换试卷。', 'error',
      () => openPaper(entry, questionId, redo), entry.sourceUrl);
  } finally {
    if (request === state.request) $('start').disabled = !$('paper').value;
  }
}

function snapshotDraft() {
  const question = currentQuestion();
  if (!question || state.entry?.subject !== 'shenlun' || $('question-card').hidden) return;
  const draft = $('draft').value;
  if (draft !== (recordFor(question).draft || '')) saveRecord(question, { draft });
}

function setPosition(position, { redo = false, scroll = false } = {}) {
  if (position >= state.questions.length || position < 0) return;
  if (state.position !== position) snapshotDraft();
  state.position = position;
  state.redo = redo;
  const question = currentQuestion();
  const record = recordFor(question);
  state.selected = new Set(redo ? [] : record.selected || []);
  state.draft = record.draft || '';
  putStorage(resumeKey, { paperId: state.entry.id, questionId: question.id });
  renderQuestion();
  if (scroll && $('paper-card').getBoundingClientRect().top < 0) $('paper-card').scrollIntoView({ block: 'start' });
}

function answerVisible() {
  return !!recordFor(currentQuestion()).result && !state.redo;
}

function renderQuestion() {
  const question = currentQuestion();
  const essay = state.entry.subject === 'shenlun';
  $('question-card').hidden = false;
  $('question-state').hidden = true;
  $('paper-card').setAttribute('aria-busy', 'false');
  $('question-kind').textContent = essay ? '主观题' : question.correct.length > 1 ? '多项选择' : '客观题';
  $('question-module').hidden = !question.module;
  $('question-module').textContent = question.module || '';
  $('question-title').textContent = '第 ' + question.number + ' 题';
  $('prev').disabled = state.position === 0;
  $('next').disabled = state.position === state.questions.length - 1;
  $('essay').hidden = !essay;
  $('options').hidden = essay;
  $('draft').value = state.draft;
  $('draft-length').textContent = state.draft.length + ' 字';
  const material = $('material');
  material.hidden = !question.material;
  material.open = Boolean(question.material);
  $('material-body').replaceChildren();
  $('stem').replaceChildren();
  $('options').replaceChildren();
  $('feedback').replaceChildren();
  releaseImages();
  renderText($('material-body'), question.material);
  renderText($('stem'), question.stem);
  if (!essay) {
    for (const option of question.options) {
      const button = element('button', 'option');
      button.type = 'button';
      button.dataset.answer = option.key;
      button.append(element('span', 'option-letter', option.key));
      const text = element('span', 'option-text');
      addInline(text, option.text);
      button.append(text);
      $('options').append(button);
    }
  }
  updateMark();
  syncAnswerControls();
  if (answerVisible()) renderFeedback();
  updateGrid();
}

function updateMark() {
  const marked = !!recordFor(currentQuestion()).marked;
  $('bookmark').setAttribute('aria-pressed', String(marked));
  $('bookmark').title = marked ? '取消收藏' : '收藏本题';
  $('bookmark').querySelector('.bookmark-icon').textContent = marked ? '★' : '☆';
  $('bookmark').lastElementChild.textContent = marked ? '已收藏' : '收藏';
}

function syncAnswerControls() {
  const question = currentQuestion();
  if (!question) return;
  const essay = state.entry.subject === 'shenlun';
  const visible = answerVisible();
  const result = recordFor(question);
  for (const button of $('options').children) {
    const key = button.dataset.answer;
    const selected = state.selected.has(key);
    button.classList.toggle('is-selected', selected);
    button.classList.toggle('is-correct', visible && question.correct.includes(key));
    button.classList.toggle('is-wrong', visible && result.result === 'wrong' && selected && !question.correct.includes(key));
    button.setAttribute('aria-pressed', String(selected));
    button.disabled = visible;
  }
  $('feedback').hidden = !visible;
  const submit = $('submit');
  submit.textContent = visible ? '重做本题' : essay ? '查看参考答案' : question.options.length ? '提交答案' : '查看解析';
  submit.disabled = !visible && !essay && question.options.length > 0 && !state.selected.size;
}

function choose(key) {
  const question = currentQuestion();
  if (!question?.options.some(option => option.key === key) || answerVisible()) return;
  if (question.correct.length <= 1) state.selected = new Set([key]);
  else if (state.selected.has(key)) state.selected.delete(key);
  else state.selected.add(key);
  syncAnswerControls();
}

function submitAnswer() {
  const question = currentQuestion();
  if (!question) return;
  if (answerVisible()) {
    setPosition(state.position, { redo: true });
    if (state.entry.subject === 'shenlun') $('draft').focus();
    return;
  }
  if (state.entry.subject === 'shenlun') {
    saveRecord(question, { draft: $('draft').value, result: 'read' });
  } else {
    if (question.options.length && !state.selected.size) return;
    const selected = [...state.selected];
    const correct = selected.length === question.correct.length &&
      selected.every(key => question.correct.includes(key));
    const result = !question.correct.length ? 'ungraded' : correct ? 'correct' : 'wrong';
    saveRecord(question, { selected, result });
  }
  state.redo = false;
  syncAnswerControls();
  renderFeedback();
  updateGrid();
}

function renderFeedback() {
  const question = currentQuestion();
  const feedback = $('feedback');
  const data = recordFor(question);
  feedback.replaceChildren();
  feedback.classList.toggle('good', data.result === 'correct');
  feedback.classList.toggle('bad', data.result === 'wrong');
  let label = '参考答案';
  if (data.result === 'correct') label = '回答正确';
  else if (data.result === 'wrong') label = '回答有误';
  else if (data.result === 'ungraded') label = '题源未提供可判分答案';
  feedback.append(element('h3', '', label));
  if (question.correct.length) {
    const keys = element('p', 'answer-keys');
    keys.append(element('span', '', '参考选项 '), element('strong', '', question.correct.join('、')));
    feedback.append(keys);
  }
  const body = element('div', 'prose');
  const explanation = question.explanation || '这个题源没有附文字解析。';
  renderText(body, explanation);
  feedback.append(body);
  feedback.hidden = false;
}

function updateGrid() {
  const grid = $('question-grid');
  const scrollTop = grid.scrollTop;
  const total = state.questions.length;
  let done = 0;
  let correct = 0;
  let graded = 0;
  const tiles = [];
  state.questions.forEach((question, position) => {
    const data = recordFor(question);
    if (data.result) done += 1;
    if (data.result === 'correct') correct += 1;
    if (data.result === 'correct' || data.result === 'wrong') graded += 1;
    const tile = element('button', 'tile', question.number);
    tile.type = 'button';
    tile.dataset.position = String(position);
    const current = position === state.position;
    tile.classList.toggle('current', current);
    tile.classList.toggle('wrong', data.result === 'wrong');
    tile.classList.toggle('done', !!data.result && data.result !== 'wrong');
    tile.classList.toggle('marked', !!data.marked);
    if (current) tile.setAttribute('aria-current', 'step');
    const status = data.result === 'wrong' ? '错题' : data.result ? '已做' : '未做';
    tile.setAttribute('aria-label', '第 ' + question.number + ' 题，' + status + (data.marked ? '，已收藏' : ''));
    tiles.push(tile);
  });
  if (!total) grid.replaceChildren(element('p', 'muted grid-empty', '选卷后显示题号'));
  else {
    grid.replaceChildren(...tiles);
    grid.scrollTop = scrollTop;
    const active = tiles[state.position];
    const visible = grid.getBoundingClientRect();
    const current = active.getBoundingClientRect();
    if (current.top < visible.top) grid.scrollTop += current.top - visible.top - 4;
    else if (current.bottom > visible.bottom) grid.scrollTop += current.bottom - visible.bottom + 4;
  }
  $('legend').hidden = !total;
  $('grid-count').textContent = total ? total + ' 题' : '';
  $('session-count').textContent = done + ' / ' + total;
  $('stat-answered').textContent = done;
  $('stat-correct').textContent = state.entry?.subject === 'shenlun' ? '—' : correct;
  $('stat-accuracy').textContent = graded ? Math.round(correct / graded * 100) + '%' : '—';
  const percent = total ? Math.round(done / total * 100) : 0;
  $('progress-fill').style.width = percent + '%';
  $('progress').setAttribute('aria-valuenow', percent);
}

function updateTimer() {
  const duration = state.elapsed + (state.runningSince ? Date.now() - state.runningSince : 0);
  const seconds = Math.floor(duration / 1000);
  $('time-value').textContent = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' +
    String(seconds % 60).padStart(2, '0');
}

function navigate(view) {
  snapshotDraft();
  if (state.runningSince && view !== 'practice') {
    state.elapsed += Date.now() - state.runningSince;
    state.runningSince = 0;
  } else if (!state.runningSince && view === 'practice' && state.entry) state.runningSince = Date.now();
  state.view = view;
  for (const name of Object.keys(viewNames)) {
    $(name + '-view').hidden = name !== view;
    const button = document.querySelector('[data-view="' + name + '"]');
    button.classList.toggle('active', name === view);
    if (name === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  $('crumb').textContent = viewNames[view];
  $('timer').hidden = view !== 'practice';
  if (view === 'review') renderReview();
  if (view === 'library') renderLibrary();
  updateTimer();
}

function makeListRow(title, subtitle, action, callback) {
  const row = element('div', 'review-row');
  const text = element('div', 'list-row-text');
  text.append(element('strong', '', title), element('span', 'muted', subtitle));
  const button = element('button', 'btn btn-secondary', action);
  button.type = 'button';
  button.addEventListener('click', callback);
  row.append(text, button);
  return row;
}

function updateReviewBadge() {
  const count = [...state.records.values()].filter(record => record.result === 'wrong' || record.marked).length;
  $('review-badge').hidden = count === 0;
  $('review-badge').textContent = count;
}

function renderReview() {
  const wrong = state.reviewFilter === 'wrong';
  const matches = [...state.records.values()]
    .filter(record => wrong ? record.result === 'wrong' : record.marked)
    .sort((a, b) => b.updated - a.updated);
  const list = $('review-list');
  $('review-count').textContent = matches.length + ' 题';
  if (!matches.length) {
    list.replaceChildren(element('p', 'empty-state', wrong ? '暂无错题。做题后可以在这里重练。' : '暂无收藏。在做题页点收藏即可加入。'));
    return;
  }
  list.replaceChildren(...matches.map(record => {
    const entry = state.catalogById.get(record.paperId);
    const label = entry ? entryTitle(entry) : '正在查找原试卷';
    const row = makeListRow('第 ' + record.number + ' 题', label, wrong ? '重做' : '打开', () => {
      updateFilters(entry);
      navigate('practice');
      openPaper(entry, record.questionId, wrong);
    });
    if (!entry) row.querySelector('button').disabled = true;
    return row;
  }));
}

function renderLibrary() {
  const query = $('search').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = state.catalog.filter(entry => {
    const text = [entryTitle(entry), entry.label, entry.path].join(' ').toLowerCase();
    return query.every(part => text.includes(part));
  }).sort((a, b) => rankRegion(a.region) - rankRegion(b.region) || b.year - a.year ||
      entryTitle(a).localeCompare(entryTitle(b), 'zh-CN'));
  const list = $('library-list');
  $('library-count').textContent = filtered.length + ' 份';
  $('library-more').hidden = filtered.length <= state.libraryLimit;
  if (!filtered.length) {
    const text = state.catalog.length ? '没有匹配的试卷，试试只输入地区或年份。' : '题源目录未加载，请回到做题页重试。';
    list.replaceChildren(element('p', 'empty-state', text));
    return;
  }
  list.replaceChildren(...filtered.slice(0, state.libraryLimit).map(entry => {
    const subtitle = entry.count > 0 ? entry.count + ' 题' : '查看题目';
    return makeListRow(entryTitle(entry), subtitle, '开始做题', () => {
      updateFilters(entry);
      navigate('practice');
      openPaper(entry);
    });
  }));
}

document.querySelector('.side-nav').addEventListener('click', event => {
  const button = event.target.closest('button[data-view]');
  if (button) navigate(button.dataset.view);
});
$('filters').addEventListener('submit', event => {
  event.preventDefault();
  snapshotDraft();
  openPaper(state.catalogById.get($('paper').value));
});
for (const field of fields.slice(0, 3)) field.addEventListener('change', () => updateFilters());
$('retry-load').addEventListener('click', () => state.retry?.());
$('prev').addEventListener('click', () => setPosition(state.position - 1));
$('next').addEventListener('click', () => setPosition(state.position + 1));
$('question-grid').addEventListener('click', event => {
  const tile = event.target.closest('button[data-position]');
  if (tile) setPosition(Number(tile.dataset.position), { scroll: true });
});
$('options').addEventListener('click', event => {
  const option = event.target.closest('button[data-answer]');
  if (option) choose(option.dataset.answer);
});
$('submit').addEventListener('click', submitAnswer);
$('bookmark').addEventListener('click', () => {
  const question = currentQuestion();
  if (!question) return;
  const marked = !recordFor(question).marked;
  saveRecord(question, { marked });
  updateMark();
  updateGrid();
  showToast(marked ? '已收藏本题' : '已取消收藏');
});
$('draft').addEventListener('input', () => { $('draft-length').textContent = $('draft').value.length + ' 字'; });
$('draft').addEventListener('change', snapshotDraft);
window.addEventListener('pagehide', snapshotDraft);
$('review-view').addEventListener('click', event => {
  const button = event.target.closest('button[data-review-filter]');
  if (!button) return;
  state.reviewFilter = button.dataset.reviewFilter;
  for (const control of $('review-view').querySelectorAll('[data-review-filter]')) {
    const selected = control === button;
    control.classList.toggle('active', selected);
    control.setAttribute('aria-pressed', String(selected));
  }
  renderReview();
});
$('search').addEventListener('input', () => { state.libraryLimit = 32; renderLibrary(); });
$('library-more').addEventListener('click', () => { state.libraryLimit += 32; renderLibrary(); });
document.addEventListener('keydown', event => {
  if (state.view !== 'practice' || !currentQuestion() || event.altKey || event.ctrlKey || event.metaKey ||
      event.target.closest('input, textarea, select, button, a, [contenteditable]')) return;
  if (/^[1-9]$/.test(event.key)) {
    const option = currentQuestion().options[Number(event.key) - 1];
    if (option) choose(option.key);
  }
  if (event.key === 'ArrowLeft') setPosition(state.position - 1);
  if (event.key === 'ArrowRight') setPosition(state.position + 1);
});
setInterval(updateTimer, 1000);
updateGrid();
updateReviewBadge();
initialize();
