const manifestUrl = new URL('./bank-supplements.json', import.meta.url);
const subjects = { xingce: '行测', shenlun: '申论' };

function emptyManifest() {
  return { schemaVersion: 1, papers: [] };
}

function requireValue(condition, field, description) {
  if (!condition) throw new TypeError(`${field} ${description}`);
}

function record(value, field) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), field, '应为对象。');
  return value;
}

function list(value, field) {
  requireValue(Array.isArray(value), field, '应为数组。');
  return value;
}

function text(value, field, fallback) {
  const result = value === undefined ? fallback : value;
  requireValue(typeof result === 'string', field, '应为文本。');
  return result.trim();
}

function requiredText(value, field) {
  const result = text(value, field);
  requireValue(result.length > 0, field, '不能为空。');
  return result;
}

function identity(value, field) {
  const result = requiredText(value, field);
  requireValue(result.length <= 240 && !/[\u0000-\u001f\u007f]/u.test(result), field, '含无效标识字符。');
  try {
    encodeURIComponent(result);
  } catch {
    throw new TypeError(`${field} 含无效 UTF-16 字符。`);
  }
  return result;
}

function sourceUrl(value, field) {
  const result = text(value, field, '');
  if (!result) return '';
  let url;
  try { url = new URL(result); } catch { /* Invalid URL is reported with its manifest field. */ }
  requireValue(url?.protocol === 'https:' && !url.username && !url.password, field, '应为 HTTPS 来源链接。');
  return url.href;
}

function verifyUnique(items, key, field) {
  requireValue(new Set(items.map(item => item[key])).size === items.length, field, `包含重复 ${key}。`);
  return items;
}

function parseOptions(raw, field) {
  const options = list(raw ?? [], field).map((item, index) => {
    const itemField = `${field}[${index}]`;
    const option = record(item, itemField);
    const key = requiredText(option.key, `${itemField}.key`).normalize('NFKC').toUpperCase();
    requireValue(/^[A-H]$/u.test(key), `${itemField}.key`, '应为 A 到 H 的单个字母。');
    return { key, text: requiredText(option.text, `${itemField}.text`) };
  });
  return verifyUnique(options, 'key', field);
}

function parseAnswer(raw, field, isObjective, options) {
  const value = text(raw, field, '');
  if (!value || !isObjective) return value;
  const compact = value.normalize('NFKC').toUpperCase().replace(/[\s,、/]+/gu, '');
  const keys = [...compact];
  requireValue(/^[A-H]+$/u.test(compact) && new Set(keys).size === keys.length,
    field, '应为不重复的选项字母。');
  requireValue(!options.length || keys.every(key => options.some(option => option.key === key)),
    field, '含本题不存在的选项。');
  return keys.sort().join('');
}

function parseQuestion(raw, field, subject) {
  const value = record(raw, field);
  const number = value.number;
  requireValue(Number.isInteger(number) && number >= 1 && number <= 999, `${field}.number`, '应为 1 到 999 的整数。');
  const isObjective = subject === 'xingce';
  const options = parseOptions(value.options, `${field}.options`);
  requireValue(isObjective || !options.length, `${field}.options`, '申论题不能包含客观题选项。');
  const answer = parseAnswer(value.answer, `${field}.answer`, isObjective, options);
  requireValue(!isObjective || !answer || options.length >= 2, `${field}.answer`, '需要至少两个完整选项才能用于评分。');
  requireValue(value.allowsMultiple === undefined || typeof value.allowsMultiple === 'boolean',
    `${field}.allowsMultiple`, '应为布尔值。');
  requireValue(!isObjective || answer.length < 2 || value.allowsMultiple !== false,
    `${field}.allowsMultiple`, '多选答案不能标为单选。');
  const referenceAnswers = list(value.referenceAnswers ?? [], `${field}.referenceAnswers`).map((rawReference, index) => {
    const referenceField = `${field}.referenceAnswers[${index}]`;
    const reference = record(rawReference, referenceField);
    return {
      label: requiredText(reference.label, `${referenceField}.label`),
      answer: parseAnswer(requiredText(reference.answer, `${referenceField}.answer`),
        `${referenceField}.answer`, isObjective, options),
      sourceUrl: sourceUrl(reference.sourceUrl, `${referenceField}.sourceUrl`),
    };
  });
  const stem = text(value.stem, `${field}.stem`, '');
  const material = text(value.material, `${field}.material`, '');
  requireValue(stem || material || options.length, field, '需要可展示的题干、材料或选项。');
  return {
    number, stem, material, options, answer, referenceAnswers,
    module: text(value.module, `${field}.module`, subjects[subject]) || subjects[subject],
    explanation: text(value.explanation, `${field}.explanation`, ''),
    allowsMultiple: isObjective && (value.allowsMultiple ?? (answer.length > 1)),
  };
}

function parseVersion(raw, field, subject) {
  const value = record(raw, field);
  const questions = list(value.questions, `${field}.questions`);
  requireValue(questions.length >= 1 && questions.length <= 500, `${field}.questions`, '应包含 1 到 500 道题。');
  return {
    id: identity(value.id, `${field}.id`),
    label: requiredText(value.label, `${field}.label`),
    sourceUrl: sourceUrl(value.sourceUrl, `${field}.sourceUrl`),
    questions: verifyUnique(questions.map((question, index) =>
      parseQuestion(question, `${field}.questions[${index}]`, subject)), 'number', `${field}.questions`),
  };
}

function parsePaper(raw, field) {
  const value = record(raw, field);
  const { year, subject } = value;
  requireValue(Number.isInteger(year) && year >= 1900 && year <= 2200, `${field}.year`, '应为有效年份。');
  requireValue(subject === 'xingce' || subject === 'shenlun', `${field}.subject`, '应为 xingce 或 shenlun。');
  const id = identity(value.id, `${field}.id`);
  const region = requiredText(value.region, `${field}.region`);
  const variant = text(value.variant, `${field}.variant`, '');
  const rawVersions = list(value.versions, `${field}.versions`);
  requireValue(rawVersions.length, `${field}.versions`, '至少需要一个独立版本。');
  const versions = verifyUnique(rawVersions.map((version, index) =>
    parseVersion(version, `${field}.versions[${index}]`, subject)), 'id', `${field}.versions`);
  requireValue(versions.every(version => versionEntryId(id, version.id).length <= 2048),
    `${field}.versions`, '版本标识过长，无法保存练习记录。');
  return {
    id, region, year, subject, variant,
    path: text(value.path, `${field}.path`, id),
    label: text(value.label, `${field}.label`, '') || [region, year, subjects[subject], variant].filter(Boolean).join(' · '),
    sourceUrl: sourceUrl(value.sourceUrl, `${field}.sourceUrl`),
    versions,
  };
}

export function parseBankExtensions(raw) {
  const value = record(raw, '补充题库');
  requireValue(value.schemaVersion === 1, 'schemaVersion', '应为 1。');
  const papers = list(value.papers, 'papers').map((paper, index) => parsePaper(paper, `papers[${index}]`));
  return { schemaVersion: 1, papers: verifyUnique(papers, 'id', 'papers') };
}

export async function loadBankExtensions({ fetcher = globalThis.fetch, url = manifestUrl } = {}) {
  const empty = emptyManifest();
  try {
    const target = new URL(url, manifestUrl);
    if (target.protocol !== manifestUrl.protocol || target.origin !== manifestUrl.origin) return empty;
    const response = await fetcher(target, {
      method: 'GET', cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
    });
    if (response.status === 404 || response.status === 410) return empty;
    if (!response.ok) return { ...empty, error: `补充题库读取失败（HTTP ${response.status}）。` };
    return parseBankExtensions(await response.json());
  } catch (error) {
    return { ...empty, error: `补充题库不可用。${error?.message || ''}` };
  }
}

function versionEntryId(paperId, versionId) {
  return `extension:${encodeURIComponent(paperId)}:${encodeURIComponent(versionId)}`;
}

export function mergeExtensionCatalog(baseCatalog, manifest) {
  if (!manifest?.papers.length) return baseCatalog;
  const entries = new Map(baseCatalog.map(entry => [entry.id, entry]));
  for (const paper of manifest.papers) {
    for (const version of paper.versions) {
      const id = versionEntryId(paper.id, version.id);
      if (entries.has(id)) continue;
      entries.set(id, {
        id, path: id, paperId: paper.id, versionId: version.id, sourceType: 'extension',
        region: paper.region, year: paper.year, subject: paper.subject,
        variant: [paper.variant, version.label].filter(Boolean).join(' · '),
        label: `${paper.label} · ${version.label}`, count: version.questions.length,
        sourceUrl: version.sourceUrl || paper.sourceUrl,
      });
    }
  }
  return [...entries.values()].sort((left, right) =>
    right.year - left.year || left.region.localeCompare(right.region, 'zh-CN') ||
    left.label.localeCompare(right.label, 'zh-CN'));
}

export function loadExtensionQuestions(entry, manifest) {
  if (!entry?.id?.startsWith('extension:')) return null;
  for (const paper of manifest?.papers ?? []) {
    const version = paper.versions.find(item => versionEntryId(paper.id, item.id) === entry.id);
    if (!version) continue;
    return version.questions.map(question => ({
      ...question,
      id: `${entry.id}#q${question.number}`,
      options: question.options.map(option => ({ ...option })),
      correct: paper.subject === 'xingce' ? [...question.answer] : [],
      referenceAnswers: question.referenceAnswers.map(reference => ({ ...reference })),
      explanation: paper.subject === 'shenlun' && question.answer
        ? [`**参考作答**\n\n${question.answer}`, question.explanation].filter(Boolean).join('\n\n')
        : question.explanation,
    })).sort((left, right) => left.number - right.number);
  }
  return null;
}
