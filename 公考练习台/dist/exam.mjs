import { getCatalog, loadPaper } from './bank.mjs';
import { element, releaseImages, renderText } from './render.mjs';
import { allowsMultiple, gradeQuestion, groupQuestions, readAnswerGroup, scoreRate, summarize } from './exam-grade.mjs';
import { pointsText, profilesFor, weightedScore } from './exam-scoring.mjs';
import { chooseDraft, reflectionEnterAction } from './exam-progress.mjs';

const $ = id => document.getElementById(id);
const statusLabels = {
  correct: '答对', wrong: '答错', unanswered: '未答', ungradable: '待核',
};
const causes = ['知识概念', '题型技巧', '审题或理解', '计算或抄写', '时间分配', '其他或暂不确定'];
const topicStatuses = {
  'hypothesis': '待验证', 'single-evidence': '单题线索', 'supported': '多题支持',
  'improving': '复测中', 'recovered': '已复测巩固',
};
const draftKey = 'kaogong-exam-drafts-v1';
const state = {
  catalog: [], entry: null, questions: [], answers: {}, result: null, startedAt: 0, draftId: null,
  view: 'exam', loadVersion: 0, choosing: false, saving: false, parts: [], rows: new Map(), jumps: new Map(),
  pendingNotes: new Map(), submission: null, scoringProfiles: [], scoringChoices: new Map(), scoringError: '',
  guessed: {}, diskDrafts: {}, draftRevision: 0,
};
let bulkRows = [];

function safePaperUrl(entry) {
  try {
    const url = new URL(entry.sourceUrl);
    if (url.protocol === 'https:' && !url.username && !url.password &&
        (entry.path.startsWith('extension:') || url.href.startsWith('https://github.com/ProfessorZhi/gwy-zhenti/'))) {
      return url.href;
    }
  } catch {
    // A repository-local version may not have an external source URL.
  }
  return entry.path.startsWith('extension:') ? null : 'https://github.com/ProfessorZhi/gwy-zhenti';
}

async function api(path, method = 'GET', value) {
  const response = await fetch(path, {
    method, cache: 'no-store',
    ...(value && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }),
  });
  if (!response.ok) throw new Error(response.status === 409
    ? '另一页面已更新此记录，请刷新页面后重新打开草稿，避免覆盖新进度。'
    : `本机练习服务暂未保存（${response.status}）。请重试。`);
  return response.json();
}

function selectOptions(target, values, matching) {
  target.replaceChildren(...values.map(([value, label]) => new Option(label, value)));
  if (values.some(([value]) => value === matching)) target.value = matching;
  target.disabled = !values.length;
}

function syncFilters(preferences = {}) {
  const region = $('region'), year = $('year'), variant = $('variant');
  const regions = [...new Set(state.catalog.map(entry => entry.region))]
    .sort((a, b) => Number(b === '国考') - Number(a === '国考') || a.localeCompare(b, 'zh-CN'));
  selectOptions(region, regions.map(value => [value, value]), preferences.region ?? region.value);
  const local = state.catalog.filter(entry => entry.region === region.value);
  const years = [...new Set(local.map(entry => String(entry.year)))];
  selectOptions(year, years.map(value => [value, value]), String(preferences.year ?? year.value));
  const papers = local.filter(entry => entry.year === Number(year.value));
  selectOptions(variant, papers.map(entry => [entry.id, `${entry.variant}（${entry.count} 题）`]), preferences.id ?? variant.value);
  $('load-paper').disabled = !papers.length;
}

async function init() {
  $('retry').hidden = true;
  $('notice').textContent = '';
  $('source-state').textContent = '连接题库中';
  try {
    const response = await fetch('./scoring-profiles.json', { cache: 'no-store' });
    if (!response.ok) throw new Error('分值配置无法读取');
    const config = await response.json();
    if (config.schemaVersion !== 1 || !Array.isArray(config.profiles) ||
        config.profiles.some(profile => !profile || typeof profile !== 'object')) throw new Error('分值配置格式无效');
    state.scoringProfiles = config.profiles;
    state.scoringError = '';
  } catch {
    state.scoringProfiles = [];
    state.scoringError = '分值配置暂不可用，当前仅显示正确率。';
  }
  try {
    state.catalog = (await getCatalog()).filter(entry => entry.subject === 'xingce');
    syncFilters({ region: '国考', year: 2025, id: '国考/2025/行测-行政执法.md' });
    $('source-state').textContent = '题库已连接';
  } catch {
    $('source-state').textContent = '题库暂未连通';
    $('notice').textContent = '暂时读不到 GitHub 目录。检查网络后重连，已交卷的记录仍可查看。';
    $('retry').hidden = false;
  }
}

function localDrafts() {
  try { return JSON.parse(localStorage.getItem(draftKey) || '{}') || {}; }
  catch { return {}; }
}

async function refreshDrafts() {
  const { drafts } = await api('/api/drafts');
  state.diskDrafts = Object.fromEntries(drafts.map(draft => [draft.paper.id, draft]));
  return drafts;
}

function currentDraft(entry) {
  return chooseDraft(localDrafts()[entry.id], state.diskDrafts[entry.id]);
}

function archiveDraft(remove = false, replace = false) {
  const drafts = localDrafts();
  const stored = drafts[state.entry.id];
  const ownDraft = stored?.draftId ? stored.draftId === state.draftId : stored?.startedAt === state.startedAt;
  if (stored && !ownDraft && !replace) {
    if (!remove) $('paper-status').textContent = '另一份同卷草稿已保存。本页可以继续作答和交卷。';
    return;
  }
  if (remove) delete drafts[state.entry.id];
  else drafts[state.entry.id] = {
    draftId: state.draftId, answers: state.answers, guessed: state.guessed,
    startedAt: state.startedAt, updatedAt: Date.now(), submission: state.submission,
    baseRevision: state.draftRevision,
  };
  try {
    localStorage.setItem(draftKey, JSON.stringify(drafts));
    if (!remove && !state.saving) $('paper-status').textContent = '已自动暂存浏览器；关机前请点“保存进度”写入本机文件。';
  }
  catch { $('paper-status').textContent = '本浏览器暂时无法保存草稿。请先交卷再关页。'; }
}

async function saveProgress() {
  if (state.saving || state.result || !state.entry) return;
  state.saving = true;
  for (const id of ['save-progress', 'submit-paper', 'load-paper']) $(id).disabled = true;
  archiveDraft();
  const draft = {
    draftId: state.draftId, paper: state.entry, answers: { ...state.answers }, guessed: { ...state.guessed },
    startedAt: state.startedAt, updatedAt: Date.now(), baseRevision: state.draftRevision,
    submission: state.submission,
  };
  $('paper-status').textContent = '正在保存进度到本机文件…';
  try {
    const saved = await api(`/api/drafts/${encodeURIComponent(draft.draftId)}`, 'PUT', draft);
    state.diskDrafts[state.entry.id] = saved;
    state.draftRevision = saved.revision;
    archiveDraft();
    const changed = JSON.stringify(draft.answers) !== JSON.stringify(state.answers) ||
      JSON.stringify(draft.guessed) !== JSON.stringify(state.guessed);
    $('paper-status').textContent = changed
      ? '本次进度已保存；保存期间又有修改，请再保存一次。'
      : `进度已保存到本机文件（${formatDate(draft.updatedAt)}），现在可以关页或关机。`;
  } catch (error) {
    $('paper-status').textContent = `保存未完成。${error.message} 浏览器中的草稿仍保留。`;
  } finally {
    state.saving = false;
    $('save-progress').disabled = false;
    $('submit-paper').disabled = false;
    $('load-paper').disabled = !state.catalog.length;
  }
}

async function openPaper(entry, result = null, fresh = false) {
  if (state.saving || state.pendingNotes.size) return;
  if (!result && !fresh && state.entry?.id === entry.id && !state.result) {
    openView('exam');
    $('paper-title').focus();
    return;
  }
  openView('exam');
  const version = ++state.loadVersion;
  const wasOpen = !($('session').hidden);
  $('session').hidden = true;
  $('load-paper').disabled = true;
  $('notice').textContent = '正在读取整卷…';
  try {
    const fetched = await loadPaper(entry).catch(error => {
      if (!result) throw error;
      return [];
    });
    if (version !== state.loadVersion) return;
    const questions = [...new Map(fetched.map(question => [question.number, question])).values()]
      .sort((a, b) => a.number - b.number);
    const draft = fresh || result ? null : currentDraft(entry);
    state.entry = entry;
    state.questions = questions;
    state.draftId = draft?.draftId || (result ? null : crypto.randomUUID());
    state.startedAt = draft?.startedAt || Date.now();
    state.answers = draft?.answers ?? {};
    state.guessed = draft?.guessed ?? {};
    state.draftRevision = draft?.baseRevision ?? state.diskDrafts[entry.id]?.revision ?? 0;
    state.submission = draft?.submission ?? null;
    state.result = result;
    $('only-issues').checked = false;
    $('only-guessed').checked = false;
    $('paper-title').textContent = `${entry.year} 年 ${entry.region}行测 · ${entry.variant}`;
    const sourceUrl = safePaperUrl(entry);
    $('paper-source').hidden = !sourceUrl;
    if (sourceUrl) $('paper-source').href = sourceUrl;
    else $('paper-source').removeAttribute('href');
    $('notice').textContent = fetched.length ? '' : '在线原题暂不可用，以下是本机保存的答案和反思。';
    $('paper-status').textContent = draft ? '已恢复未交卷进度，可继续答题、保存或提交。' : '';
    $('session').hidden = false;
    syncFilters(entry);
    if (!result) archiveDraft(false, fresh);
    drawSession();
    $('paper-title').focus();
  } catch {
    if (version === state.loadVersion) {
      $('session').hidden = !wasOpen;
      $('notice').textContent = '暂时读不到这份试卷。可重新打开，或去练习记录查看已保存的结果。';
    }
  } finally {
    if (version === state.loadVersion) $('load-paper').disabled = !state.catalog.length;
  }
}

function titleCaseStatus(row) {
  return statusLabels[row.status] || '待核';
}

function mark(text, status) {
  const badge = element('span', 'badge', text);
  badge.dataset.status = status;
  return badge;
}

function showReport(result) {
  const report = $('report');
  report.hidden = !result;
  report.replaceChildren();
  if (!result) return;
  const { overall, sections } = summarize(result.questions);
  const profiles = profilesFor(state.scoringProfiles, result.paper);
  const profile = profiles.find(item => item.id === state.scoringChoices.get(result.paper.path)) ?? profiles[0];
  const score = weightedScore(result.questions, profile);
  const title = element('h2', '', '交卷报告');
  title.id = 'report-title';
  const total = element('div', 'report-overall');
  const grade = element('div', 'report-grade');
  const points = element('strong', 'score', score.available ? pointsText(score) : '—');
  if (score.available) points.append(element('span', 'score-unit', `分 / ${score.possible}`));
  grade.append(element('span', 'report-label', score.available ? score.label : '总分待配置'), points);
  const metrics = element('div', 'report-metrics');
  metrics.append(
    element('strong', '', `正确率 ${scoreRate(overall)}`),
    element('span', '', `答对 ${overall.correct} / ${overall.gradeable} 题`),
    element('span', 'subtle', `答错 ${overall.wrong} · 未答 ${overall.unanswered} · 待核 ${overall.ungradable}`),
    element('span', 'subtle', `标记蒙题 ${overall.guessed} · 其中答对 ${overall.guessedCorrect}`),
  );
  total.append(grade, metrics);
  const caption = element('p', 'subtle', score.available
    ? `采用当前方案「${profile.label}」。来源：${profile.source}。${score.pending > 0 ? '待核题按零分至满分显示区间，不缩小满分。' : '答错、漏答按零分计算。'}本结果不等同于官方考试成绩。`
    : state.scoringError || score.reason);
  const accuracyNote = element('p', 'subtle', '正确率按有参考答案的题计算，漏答计入分母、待核题排除。正确率不等于考试总分。历史报告也按当前选定方案计算。');
  const schemeControl = element('div', 'scoring-control');
  if (profiles.length) {
    const label = element('label', '', '分值方案 ');
    const select = element('select');
    selectOptions(select, profiles.map(item => [item.id, item.label]), profile.id);
    select.addEventListener('change', () => {
      state.scoringChoices.set(result.paper.path, select.value);
      showReport(result);
    });
    label.append(select);
    schemeControl.append(label);
  }
  const table = element('table', 'stats');
  const tableHead = table.createTHead().insertRow();
  for (const label of ['部分', '正确率', '答对 / 可判', '答错', '未答', '待核', '蒙题', '蒙题答对 / 可判', ...(score.available ? ['得分 / 满分'] : [])]) {
    const header = element('th', '', label);
    header.scope = 'col';
    tableHead.append(header);
  }
  const body = table.createTBody();
  for (const [section, item] of sections) {
    const tr = body.insertRow();
    const header = element('th', '', section);
    header.scope = 'row';
    tr.append(header);
    for (const data of [scoreRate(item), `${item.correct} / ${item.gradeable}`, item.wrong, item.unanswered, item.ungradable,
      item.guessed, `${item.guessedCorrect} / ${item.guessedGradeable}`]) {
      tr.insertCell().textContent = data;
    }
    if (score.available) {
      const sectionScore = score.sections.get(section);
      tr.insertCell().textContent = `${pointsText(sectionScore)} / ${sectionScore.possible.toFixed(1)}`;
    }
  }
  const scroller = element('div', 'stats-scroll');
  scroller.append(table);
  report.append(title, total, schemeControl, caption, accuracyNote, scroller);
}

function materialContent(question, article, materials) {
  if (!question.material) return;
  const first = materials.get(question.material);
  if (first) {
    const link = element('a', 'material-link', `共用材料见第 ${first.number} 题`);
    link.href = `#q-${first.number}`;
    link.addEventListener('click', event => {
      event.preventDefault();
      $('only-issues').checked = false;
      $('only-guessed').checked = false;
      syncIssues();
      first.details.open = true;
      jumpTo(first.number);
    });
    article.append(link);
    return;
  }
  const details = element('details', 'material');
  const content = element('div', 'prose');
  renderText(content, question.material);
  details.append(element('summary', '', '展开本组材料'), content);
  materials.set(question.material, { number: question.number, details });
  article.append(details);
}

function noteForm(result, row) {
  const form = element('form', 'note-control');
  const noteLabel = element('label', '', '我的反思');
  const textarea = element('textarea');
  textarea.rows = 2;
  textarea.maxLength = 2000;
  textarea.placeholder = '当时怎么想？哪里卡住？下次如何判断？';
  textarea.title = 'Enter 保存，Shift+Enter 换行';
  textarea.setAttribute('aria-keyshortcuts', 'Enter Shift+Enter');
  textarea.value = row.reflection;
  noteLabel.append(textarea);
  const causeLabel = element('label', '', '错因选填');
  const cause = element('select');
  selectOptions(cause, [['', '选择错因'], ...causes.map(value => [value, value])], row.cause);
  causeLabel.append(cause);
  const button = element('button', 'secondary', '保存反思');
  const status = element('p', 'subtle');
  status.setAttribute('role', 'status');
  const dirty = () => textarea.value !== row.reflection || cause.value !== row.cause;
  const sync = () => {
    button.disabled = !dirty();
    status.textContent = dirty() ? '未保存' : '';
  };
  textarea.addEventListener('input', sync);
  textarea.addEventListener('keydown', event => {
    const action = reflectionEnterAction(event);
    if (!action) return;
    event.preventDefault();
    if (action === 'ignore') return;
    if (action === 'save') {
      if (!button.disabled) form.requestSubmit(button);
      return;
    }
    const { selectionStart, selectionEnd } = textarea;
    if (textarea.value.length - (selectionEnd - selectionStart) < textarea.maxLength) {
      textarea.setRangeText('\n', selectionStart, selectionEnd, 'end');
      sync();
    }
  });
  cause.addEventListener('change', sync);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.pendingNotes.has(row.number)) return;
    state.pendingNotes.set(row.number, true);
    button.disabled = true;
    status.textContent = '正在保存…';
    const fields = { reflection: textarea.value, cause: cause.value, tags: row.tags };
    try {
      const saved = await api(`/api/attempts/${encodeURIComponent(result.id)}/questions/${row.number}`, 'PATCH', fields);
      Object.assign(row, saved);
      sync();
      if (!dirty()) status.textContent = '已保存到练习记录';
    } catch {
      button.disabled = false;
      status.textContent = '保存失败，反思还在输入框里。可再点一次保存。';
    } finally {
      state.pendingNotes.delete(row.number);
    }
  });
  form.append(noteLabel, element('p', 'subtle', 'Enter 保存 · Shift+Enter 换行'), causeLabel, button, status);
  sync();
  return form;
}

function drawQuestion(question, row, materials) {
  const article = element('article', 'question');
  article.id = `q-${question.number}`;
  article.tabIndex = -1;
  const head = element('div', 'question-heading');
  head.append(element('h3', 'question-no', `第 ${question.number} 题`));
  if (row) head.append(mark(titleCaseStatus(row), row.status));
  const guessLabel = element('label', 'guess-control');
  const guess = element('input');
  guess.type = 'checkbox';
  guess.checked = row ? !!row.guessed : !!state.guessed[question.number];
  guess.disabled = !row && !!state.submission;
  guess.setAttribute('aria-label', `第 ${question.number} 题是蒙的`);
  const guessStatus = element('span', 'guess-status');
  guessStatus.setAttribute('role', 'status');
  guess.addEventListener('change', async () => {
    if (!row) {
      if (guess.checked) state.guessed[question.number] = true;
      else delete state.guessed[question.number];
      archiveDraft();
      syncAnswers();
      $('paper-status').textContent = '蒙题标记已暂存浏览器；关机前可点“保存进度”写入本机文件。';
      return;
    }
    if (state.pendingNotes.has(row.number)) {
      guess.checked = !!row.guessed;
      guessStatus.textContent = '此题正在保存，请稍后再标记。';
      return;
    }
    state.pendingNotes.set(row.number, true);
    guess.disabled = true;
    guessStatus.textContent = '保存中…';
    try {
      const saved = await api(`/api/attempts/${encodeURIComponent(state.result.id)}/questions/${row.number}`,
        'PATCH', { guessed: guess.checked });
      Object.assign(row, saved);
      guessStatus.textContent = '已保存';
      syncAnswers();
      showReport(state.result);
      syncIssues();
    } catch {
      guess.checked = !!row.guessed;
      guessStatus.textContent = '标记保存失败，请重试。';
    } finally {
      guess.disabled = false;
      state.pendingNotes.delete(row.number);
    }
  });
  guessLabel.append(guess, document.createTextNode('这题是蒙的'));
  head.append(guessLabel, guessStatus);
  article.append(head);
  materialContent(question, article, materials);
  const stem = element('div', 'prose');
  renderText(stem, question.stem);
  if (!question.stem) stem.textContent = '此题题干待核，可打开来源试卷查看。';
  article.append(stem);
  const choices = element('div', 'options');
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-label', `第 ${question.number} 题选项`);
  const multi = allowsMultiple(question);
  const inputs = [];
  for (const option of question.options) {
    const item = element('label', row ? 'choice reviewed' : 'choice');
    const input = element('input');
    input.type = multi ? 'checkbox' : 'radio';
    input.name = `answer-${question.number}`;
    input.value = option.key;
    input.disabled = !!row || !!state.submission;
    input.checked = (row?.selected ?? state.answers[question.number] ?? '').includes(option.key);
    input.setAttribute('aria-label', `第 ${question.number} 题 ${option.key} 选项`);
    if (!row) input.addEventListener('change', () => {
      const active = inputs.filter(control => control.checked).map(control => control.value).join('');
      if (active) state.answers[question.number] = active;
      else delete state.answers[question.number];
      syncAnswers();
      archiveDraft();
    });
    const prose = element('div', 'prose');
    renderText(prose, option.text);
    if (row?.correct.includes(option.key)) item.dataset.status = 'correct';
    else if (row?.selected.includes(option.key)) item.dataset.status = row.status;
    item.append(input, element('span', 'choice-key', option.key), prose);
    choices.append(item);
    inputs.push(input);
  }
  if (choices.childElementCount) article.append(choices);
  else article.append(element('p', 'subtle', '题库缺少可识别选项。'));
  if (row) {
    const feedback = element('div', 'review-detail');
    feedback.append(element('p', '', `我的答案 ${row.selected || '未答'} · 参考答案 ${row.correct || '待核'}`));
    if (question.explanation) {
      const detail = element('details', 'explanation');
      const content = element('div', 'prose');
      renderText(content, question.explanation);
      detail.append(element('summary', '', '题库解析'), content);
      feedback.append(detail);
    }
    feedback.append(noteForm(state.result, row));
    article.append(feedback);
  } else if (question.options.length) {
    const clear = element('button', 'clear-choice', '清空本题答案');
    clear.type = 'button';
    clear.disabled = !!state.submission;
    clear.addEventListener('click', () => {
      for (const input of inputs) input.checked = false;
      delete state.answers[question.number];
      syncAnswers();
      archiveDraft();
    });
    article.append(clear);
  }
  return { article, inputs, row, guess };
}

function drawSession() {
  releaseImages();
  state.parts = [];
  state.rows.clear();
  state.jumps.clear();
  const result = state.result;
  const record = new Map(result?.questions.map(question => [question.number, question]));
  const questionList = result
    ? result.questions.map(row => state.questions.find(q => q.number === row.number) ||
      { number: row.number, module: row.module, correct: [...row.correct], options: [] })
    : state.questions;
  const container = document.createDocumentFragment();
  const grid = document.createDocumentFragment();
  const materials = new Map();
  let part;
  for (const question of questionList) {
    const module = record.get(question.number)?.module || question.module;
    if (part?.module !== module) {
      const section = element('section');
      section.append(element('h3', 'part-heading', module));
      part = { module, section, rows: [] };
      state.parts.push(part);
      container.append(section);
    }
    const row = record.get(question.number);
    const entry = drawQuestion(question, row, materials);
    state.rows.set(question.number, entry);
    part.rows.push(entry);
    part.section.append(entry.article);
    const jump = element('button', 'qjump', question.number);
    jump.type = 'button';
    jump.addEventListener('click', () => jumpTo(question.number));
    grid.append(jump);
    state.jumps.set(question.number, jump);
  }
  $('questions').replaceChildren(container);
  $('answer-grid').replaceChildren(grid);
  $('paper-actions').hidden = !!result;
  $('review-actions').hidden = !result;
  $('bulk-open').disabled = !!state.submission;
  if (!result && state.submission) $('paper-status').textContent = '上次交卷未核实，可重新交卷确认保存。';
  $('paper-meta').textContent = result
    ? `${questionList.length} 题 · 交卷于 ${formatDate(result.submittedAt)}`
    : `${questionList.length} 题 · 交卷后显示答案及分项正确率`;
  showReport(result);
  syncAnswers();
  syncIssues();
}

function syncAnswers() {
  let answered = 0;
  for (const [number, button] of state.jumps) {
    const item = state.rows.get(number);
    const answer = item.row?.selected ?? state.answers[number] ?? '';
    if (answer) answered += 1;
    button.dataset.status = item.row?.status ?? (answer ? 'answered' : '');
    const guessed = item.row ? item.row.guessed : state.guessed[number];
    button.dataset.guessed = String(!!guessed);
    button.setAttribute('aria-label', `第 ${number} 题，${item.row ? titleCaseStatus(item.row) : answer ? '已答' : '未答'}${guessed ? '，蒙题' : ''}`);
    const clear = item.article.querySelector('.clear-choice');
    if (clear) clear.hidden = !answer;
  }
  $('answered').textContent = `已答 ${answered} / ${state.rows.size}`;
  return state.rows.size - answered;
}

function syncIssues() {
  const filtered = $('only-issues').checked;
  const guessedOnly = $('only-guessed').checked;
  for (const part of state.parts) {
    let visible = false;
    for (const item of part.rows) {
      item.article.hidden = (filtered && item.row?.status === 'correct') ||
        (guessedOnly && !item.row?.guessed);
      visible ||= !item.article.hidden;
    }
    part.section.hidden = !visible;
  }
}

function jumpTo(number) {
  const target = state.rows.get(number)?.article;
  if (!target) return;
  if (target.hidden) {
    $('only-issues').checked = false;
    $('only-guessed').checked = false;
    syncIssues();
  }
  target.scrollIntoView({ block: 'start' });
  target.focus({ preventScroll: true });
}

async function submitPaper() {
  if (state.saving || state.result || !state.entry) return;
  state.saving = true;
  $('submit-paper').disabled = true;
  $('load-paper').disabled = true;
  $('paper-status').textContent = '正在保存交卷结果…';
  const snapshot = state.submission ?? {
    id: crypto.randomUUID(), paper: state.entry, submittedAt: new Date().toISOString(),
    elapsedSeconds: Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000)),
    questions: state.questions.map(question => gradeQuestion(question, state.answers[question.number], state.guessed[question.number])),
  };
  state.submission = snapshot;
  archiveDraft();
  $('bulk-open').disabled = true;
  $('save-progress').disabled = true;
  for (const item of state.rows.values()) {
    for (const input of item.inputs) input.disabled = true;
    item.guess.disabled = true;
    const clear = item.article.querySelector('.clear-choice');
    if (clear) clear.disabled = true;
  }
  try {
    state.result = await api(`/api/attempts/${snapshot.id}`, 'PUT', snapshot);
    state.submission = null;
    let cleanupWarning = '';
    const savedDraft = state.diskDrafts[state.entry.id];
    if (savedDraft) {
      try {
        await api(`/api/drafts/${encodeURIComponent(savedDraft.draftId)}`, 'DELETE', { revision: state.draftRevision });
        delete state.diskDrafts[state.entry.id];
      } catch { cleanupWarning = '交卷已保存，但未完成草稿未能清理；请刷新后确认，勿重复交卷。'; }
    }
    archiveDraft(true);
    drawSession();
    $('paper-status').textContent = cleanupWarning;
    $('report').scrollIntoView();
  } catch {
    $('paper-status').textContent = '交卷暂未保存。答案仍在草稿中，可以重试。';
  } finally {
    $('submit-paper').disabled = false;
    $('save-progress').disabled = false;
    $('load-paper').disabled = !state.catalog.length;
    state.saving = false;
  }
}

function formatDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' }).format(date);
}

function attemptRows(attempts, onOpen) {
  return [...attempts].sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))
    .map((attempt, index) => {
      const { overall } = summarize(attempt.questions);
      const row = element('article', 'history-row');
      const description = element('div');
      const noted = attempt.questions.filter(item => item.reflection || item.cause).length;
      const points = `正确率 ${scoreRate(overall)}`;
      description.append(
        element('strong', '', `第 ${index + 1} 次 · ${points}`),
        element('p', 'subtle', `${formatDate(attempt.submittedAt)} · ${noted} 条反思 · ${overall.guessed} 道蒙题`),
      );
      const open = element('button', 'secondary', '查看报告');
      open.type = 'button';
      open.setAttribute('aria-label', `查看${attempt.paper.label}第 ${index + 1} 次报告`);
      open.addEventListener('click', () => onOpen(attempt));
      row.append(description, open);
      return row;
    }).reverse();
}

async function choosePaper(entry) {
  if (state.choosing || state.saving || state.pendingNotes.size) return;
  state.choosing = true;
  $('load-paper').disabled = true;
  const status = state.result?.paper.id === entry.id ? $('paper-status') : $('notice');
  status.textContent = '正在查找本卷的交卷记录…';
  let prior;
  try {
    const [{ attempts }] = await Promise.all([api('/api/records'), refreshDrafts()]);
    prior = attempts.filter(attempt => attempt.paper.path === entry.path);
    status.textContent = '';
  } catch {
    status.textContent = '暂时读不到练习记录，请重新打开试卷。';
    return;
  } finally {
    state.choosing = false;
    $('load-paper').disabled = !state.catalog.length;
  }
  const draft = currentDraft(entry);
  const pending = !!draft?.submission;
  const hasDraft = !!draft;
  if (!prior.length && !hasDraft) {
    await openPaper(entry);
    return;
  }

  const dialog = $('paper-options');
  const resume = $('paper-resume');
  const retry = $('paper-retry');
  $('paper-options-title').textContent = entry.label;
  $('paper-options-summary').textContent = hasDraft
    ? `已交卷 ${prior.length} 次，另有一份未完成的作答。`
    : `已交卷 ${prior.length} 次。选择查看报告，或重新作答。`;
  $('paper-attempts').replaceChildren(...attemptRows(prior, attempt => {
    dialog.close();
    void openPaper(attempt.paper, attempt);
  }));
  resume.hidden = !hasDraft;
  resume.textContent = pending ? '继续确认交卷' : '继续未交卷作答';
  resume.onclick = () => {
    dialog.close();
    void openPaper(entry);
  };
  retry.hidden = pending;
  retry.classList.toggle('primary', !hasDraft);
  retry.classList.toggle('secondary', hasDraft);
  retry.onclick = () => {
    if (hasDraft && !window.confirm('重做会替换这套卷的未交卷草稿；再次保存时会更新本机草稿。继续吗？')) return;
    dialog.close();
    void openPaper(entry, null, true);
  };
  dialog.showModal();
  $('paper-attempts').scrollTop = 0;
  $('paper-options-title').focus();
}

async function showHistory() {
  const display = $('history-list');
  display.replaceChildren();
  $('history-status').textContent = '正在读取本机练习记录…';
  try {
    const [{ attempts }, drafts] = await Promise.all([api('/api/records'), refreshDrafts()]);
    if (state.view !== 'history') return;
    $('history-status').textContent = `${drafts.length} 份已保存的未交卷进度 · ${attempts.length} 次已交卷的练习`;
    const unfinished = element('section', 'draft-list');
    if (drafts.length) unfinished.append(element('h2', '', '未完成的试卷'));
    for (const draft of [...drafts].sort((a, b) => b.updatedAt - a.updatedAt)) {
      const card = element('article', 'history-row');
      const description = element('div');
      description.append(element('strong', '', draft.paper.label),
        element('p', 'subtle', `已答 ${Object.keys(draft.answers).length} 题 · ${Object.values(draft.guessed ?? {}).filter(Boolean).length} 道蒙题 · 保存于 ${formatDate(draft.updatedAt)}`));
      const resume = element('button', 'primary', draft.submission ? '继续确认交卷' : '继续答题');
      resume.type = 'button';
      resume.addEventListener('click', () => void openPaper(draft.paper));
      card.append(description, resume);
      unfinished.append(card);
    }
    const groups = new Map();
    for (const attempt of [...attempts].sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt))) {
      const key = attempt.paper.path;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(attempt);
    }
    const papers = [...groups.values()].map(group => {
      const section = element('section', 'history-paper');
      section.append(element('h2', '', group[0].paper.label),
        ...attemptRows(group, attempt => void openPaper(attempt.paper, attempt)));
      return section;
    });
    display.replaceChildren(unfinished, ...papers);
  } catch {
    $('history-status').textContent = '暂时无法读取本机记录。可重新打开此页重试。';
  }
}

async function showKnowledge() {
  const display = $('knowledge-list');
  display.replaceChildren();
  $('knowledge-status').textContent = '正在读取知识卡…';
  try {
    const { topics } = await api('/api/knowledge');
    if (state.view !== 'knowledge') return;
    $('knowledge-status').textContent = topics.length ? `${topics.length} 张知识卡` : '写下第一条题后反思后，可以请 Codex 整理知识卡。';
    for (const topic of topics) {
      const card = element('article', 'topic');
      const head = element('div', 'topic-head');
      head.append(element('h2', '', topic.title), mark(topicStatuses[topic.status] || topic.status || '待验证', 'hypothesis'));
      card.append(head);
      const path = Array.isArray(topic.path) ? topic.path.join(' › ') : topic.path || topic.module;
      if (path) card.append(element('p', 'subtle', path));
      if (topic.summary) card.append(element('p', '', topic.summary));
      if (topic.evidence?.length) {
        const evidence = element('ul');
        for (const item of topic.evidence) {
          const text = item.note || item.description || item.ref || item.evidenceId;
          if (text) evidence.append(element('li', '', text));
        }
        card.append(evidence);
      }
      for (const item of topic.hypotheses ?? []) {
        if (item.claim) card.append(element('p', 'subtle', '待验证分支：' + item.claim));
      }
      if (topic.nextPractice) {
        card.append(element('p', '', Array.isArray(topic.nextPractice) ? topic.nextPractice.join(' · ') : topic.nextPractice));
      }
      for (const source of Array.isArray(topic.sources) ? topic.sources : []) {
        if (typeof source.url !== 'string' || !source.url.startsWith('https://')) continue;
        const line = element('p');
        const link = element('a', '', source.title || '查看依据');
        link.href = source.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        line.append(link);
        card.append(line);
      }
      display.append(card);
    }
  } catch {
    $('knowledge-status').textContent = '暂时无法读取知识卡。可重新打开此页重试。';
  }
}

function openView(view) {
  state.view = view;
  for (const button of document.querySelectorAll('[data-view]')) {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
    $(button.dataset.view + '-view').hidden = button.dataset.view !== view;
  }
  if (view === 'history') void showHistory();
  if (view === 'knowledge') void showKnowledge();
}

function updateAnswerPreview(row) {
  const result = readAnswerGroup(row.input.value, row.questions);
  for (const [index, { value }] of result.positions.entries()) {
    row.cells[index].textContent = value && value !== '-' ? value : '—';
  }
  row.error.textContent = result.error;
  if (result.error) row.input.setAttribute('aria-invalid', 'true');
  else row.input.removeAttribute('aria-invalid');
  return result;
}

function createAnswerRow(questions, index) {
  const group = element('div', 'bulk-group');
  const numbers = questions.map(question => question.number);
  const first = numbers[0], last = numbers.at(-1);
  const contiguous = last - first + 1 === numbers.length;
  const range = numbers.length === 1 ? first : contiguous ? `${first}–${last}` : numbers.join('、');
  const multi = questions.some(allowsMultiple);
  const label = element('label', 'bulk-label', `第 ${range} 题`);
  const input = element('input', 'bulk-input');
  input.id = `bulk-group-${index}`;
  input.type = 'text';
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.setAttribute('autocapitalize', 'characters');
  input.enterKeyHint = 'next';
  label.htmlFor = input.id;
  if (multi) label.append(element('span', 'bulk-kind', '含不定项'));
  const selected = numbers.map(number => state.answers[number]);
  const through = selected.findLastIndex(Boolean) + 1;
  input.value = selected.slice(0, through).map(value => value || '-').join(multi ? ' ' : '');
  input.placeholder = `${numbers.length} 个答案位`;

  const preview = element('div', 'bulk-preview');
  const cells = numbers.map(number => {
    const slot = element('span', 'bulk-slot');
    const value = element('strong');
    slot.append(element('span', 'bulk-number', number), value);
    preview.append(slot);
    return value;
  });
  const error = element('p', 'bulk-row-error');
  error.id = input.id + '-error';
  input.setAttribute('aria-describedby', ['bulk-help', multi && 'bulk-multi-help', error.id].filter(Boolean).join(' '));
  const controls = element('div', 'bulk-controls');
  controls.append(input, preview, error);
  group.append(label, controls);
  const row = { group, questions, input, cells, error, multi };
  input.addEventListener('input', () => updateAnswerPreview(row));
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    if (event.repeat || updateAnswerPreview(row).error) return;
    const nextControl = bulkRows[index + 1]?.input ?? $('bulk-apply');
    nextControl.focus();
  });
  updateAnswerPreview(row);
  return row;
}

function openAnswerSheet() {
  bulkRows = groupQuestions(state.questions).map(createAnswerRow);
  $('bulk-groups').replaceChildren(...bulkRows.map(row => row.group));
  $('bulk-multi-help').hidden = !bulkRows.some(row => row.multi);
  $('bulk').showModal();
  $('bulk-groups').scrollTop = 0;
  bulkRows[0]?.input.focus();
}

for (const button of document.querySelectorAll('[data-view]')) {
  button.addEventListener('click', () => openView(button.dataset.view));
}
for (const id of ['region', 'year']) $(id).addEventListener('change', () => syncFilters());
$('retry').addEventListener('click', init);
$('filters').addEventListener('submit', event => {
  event.preventDefault();
  const entry = state.catalog.find(item => item.id === $('variant').value);
  if (entry) void choosePaper(entry);
});
$('paper-options-cancel').addEventListener('click', () => $('paper-options').close());
$('submit-paper').addEventListener('click', () => {
  const remaining = syncAnswers();
  if (!remaining) { void submitPaper(); return; }
  $('confirm-copy').textContent = `本卷还有 ${remaining} 题未作答。交卷后将显示参考答案并保存这次成绩。`;
  $('confirm').returnValue = 'cancel';
  $('confirm').showModal();
});
$('confirm').addEventListener('close', () => {
  if ($('confirm').returnValue === 'submit') void submitPaper();
});
$('bulk-open').addEventListener('click', openAnswerSheet);
$('save-progress').addEventListener('click', () => void saveProgress());
$('bulk-cancel').addEventListener('click', () => $('bulk').close());
$('bulk-apply').addEventListener('keydown', event => {
  if (event.key === 'Enter' && event.repeat) event.preventDefault();
});
$('bulk-form').addEventListener('submit', event => {
  event.preventDefault();
  const results = bulkRows.map(updateAnswerPreview);
  const invalid = results.findIndex(result => result.error);
  if (invalid !== -1) {
    bulkRows[invalid].input.focus();
    return;
  }
  state.answers = Object.assign({}, ...results.map(result => result.answers));
  for (const [number, item] of state.rows) {
    for (const input of item.inputs) input.checked = (state.answers[number] || '').includes(input.value);
  }
  syncAnswers();
  archiveDraft();
  $('bulk').close();
});
$('only-issues').addEventListener('change', syncIssues);
$('only-guessed').addEventListener('change', syncIssues);
$('new-attempt').addEventListener('click', () => {
  if (state.entry) void choosePaper(state.entry);
});
void init();
