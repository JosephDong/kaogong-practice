import { loadBankExtensions, loadExtensionQuestions, mergeExtensionCatalog } from './bank-extension.mjs';

const repository = 'ProfessorZhi/gwy-zhenti';
const rawBase = 'https://raw.githubusercontent.com/' + repository + '/main/';
const apiBase = 'https://api.github.com/repos/' + repository + '/contents/';
const cdnBase = 'https://cdn.jsdelivr.net/gh/' + repository + '@main/';
const sourceBase = 'https://github.com/' + repository + '/blob/main/';
const catalogPath = 'catalog/manifest.jsonl';
const referenceHeading = /^\s*\*\*(?:参考答案|同题参考作答|同题作文范文|正确答案|答案)(?:[（(][^）)\n]*[）)])?\s*(?:[：:]\s*)?\*\*[ \t]*[：:]?[ \t]*/mu;
// jsDelivr serves some previously cached files from this large repository.
const verifiedCdnPaths = new Set([
  catalogPath,
  '国考/2026/申论-副省级.md',
  '省考/北京/2026/申论-选调生.md',
  '省考/浙江/2026/申论-A类.md',
  '省考/广东/2026/申论-省市.md',
]);

let catalogRequest;
let extensionsRequest;

function getExtensions() {
  extensionsRequest ??= loadBankExtensions().then(manifest => {
    if (manifest.error && typeof window !== 'undefined') console.warn(manifest.error);
    return manifest;
  });
  return extensionsRequest;
}

function encodePath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

function paperPath(path) {
  return typeof path === 'string' &&
    /^(?:国考\/\d{4}|省考\/[^/]+\/\d{4})\/(?:行测|申论)-[^/]+\.md$/u.test(path);
}

async function fetchText(path) {
  const encoded = encodePath(path);
  const rawUrl = rawBase + encoded;
  const cdnUrl = cdnBase + encoded;
  const sources = [
    { url: rawUrl, documentUrl: rawUrl, base: rawBase },
    {
      url: apiBase + encoded + '?ref=main',
      documentUrl: rawUrl,
      base: rawBase,
      headers: { Accept: 'application/vnd.github.raw+json' },
    },
  ];
  if (verifiedCdnPaths.has(path)) {
    sources.push({ url: cdnUrl, documentUrl: cdnUrl, base: cdnBase });
  }
  let lastError;

  for (const source of sources) {
    try {
      const options = { cache: 'no-store', credentials: 'omit', headers: source.headers };
      if (typeof AbortSignal.timeout === 'function') {
        options.signal = AbortSignal.timeout(12000);
      }
      const response = await fetch(source.url, options);
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const text = await response.text();
      if (!text.trim()) throw new Error('空文件');
      return { text, url: source.documentUrl, base: source.base };
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error('暂时无法读取远端题库。请重试或打开来源试卷。', { cause: lastError });
}

function parseCatalog(text) {
  const entries = new Map();
  for (const line of text.trim().split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (!paperPath(record.path)) continue;

    const subject = { 行测: 'xingce', 申论: 'shenlun' }[record.subject];
    const year = Number(record.year);
    const count = Number(record.question_anchors);
    if (!subject || !Number.isInteger(year) || !Number.isInteger(count) || count < 1) continue;

    entries.set(record.path, {
      id: record.path,
      path: record.path,
      paperId: record.path,
      versionId: 'wenhi-huang',
      region: record.area,
      year,
      subject,
      variant: record.paper_type,
      label: [record.area, year, record.subject, record.paper_type].filter(Boolean).join(' · '),
      count,
      sourceUrl: sourceBase + encodePath(record.path),
    });
  }
  if (!entries.size) throw new Error('远端目录暂时没有可读取的试卷。');
  return [...entries.values()].sort((left, right) =>
    right.year - left.year || left.region.localeCompare(right.region, 'zh-CN') ||
    left.label.localeCompare(right.label, 'zh-CN'));
}

export async function getCatalog() {
  if (!catalogRequest) {
    const upstream = fetchText(catalogPath).then(({ text }) => parseCatalog(text));
    catalogRequest = Promise.allSettled([upstream, getExtensions()])
      .then(([remote, extensions]) => {
        const base = remote.status === 'fulfilled' ? remote.value : [];
        const catalog = extensions.status === 'fulfilled' ? mergeExtensionCatalog(base, extensions.value) : base;
        if (!catalog.length) throw remote.reason ?? new Error('暂时没有可读取的试卷。');
        return catalog;
      })
      .catch(error => {
        catalogRequest = undefined;
        throw error;
      });
  }
  return catalogRequest;
}

function resolveImage(path, documentUrl, base) {
  try {
    const url = new URL(path.trim().replace(/^<|>$/gu, ''), documentUrl);
    return url.href.startsWith(base) && /\.(?:png|jpe?g|gif|webp|avif|bmp)$/iu.test(url.pathname)
      ? url.href.replaceAll('(', '%28').replaceAll(')', '%29')
      : '';
  } catch {
    return '';
  }
}

function cleanMarkdown(body, documentUrl, base) {
  return body
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/!\[([^\]]*)\]\((<[^>]+>|[^)\n]+)\)/gu, (_match, alt, path) => {
      const url = resolveImage(path, documentUrl, base);
      return url ? '![' + alt + '](' + url + ')' : '';
    })
    .replace(/<img\b[^>]*>/giu, tag => {
      const path = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/iu)?.[1];
      const alt = tag.match(/\balt\s*=\s*["']([^"']*)["']/iu)?.[1]?.replace(/[\[\]]/gu, '');
      const url = path ? resolveImage(path, documentUrl, base) : '';
      return url ? '![' + (alt || '') + '](' + url + ')' : '';
    })
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*?)?\s*\/?>/giu, '')
    .replace(/^\s*---\s*$/gmu, '')
    .trim();
}

function questionHeading(title) {
  const match = title.match(/^第\s*(\d+)\s*题(?:[\s<：:].*|[（(](?:不定项选择题?|多项选择题?|多选题)[）)])?$/u);
  return match ? Number(match[1]) : null;
}

function hasMultipleMarker(text) {
  return /^(?:第\s*\d+\s*题[ \t：:]*)?(?:[（(][ \t]*(?:不定项选择题?|多项选择题?|多选题)[ \t]*[）)]|(?:不定项选择题?|多项选择题?|多选题)[ \t]*(?:[：:]|$))/u.test(text);
}

function getNumberRange(value) {
  const numbers = new Set();
  for (const match of value.matchAll(/(\d+)(?:\s*[–—~～至-]\s*(\d+))?/gu)) {
    const start = Number(match[1]);
    const end = Number(match[2] || match[1]);
    if (start < 1 || end < start || end > 500) continue;
    for (let number = start; number <= end; number++) numbers.add(number);
  }
  return numbers;
}

function getModuleRanges(text) {
  const overview = text.match(/<!-- gwy:overview:start -->\s*([\s\S]*?)<!-- gwy:overview:end -->/u)?.[1] || '';
  return [...overview.matchAll(/^\|\s*([^|\n]+?)\s*\|\s*\d+\s*\|\s*([0-9][^|\n]*)\|/gmu)]
    .map(([, name, range]) => ({ name, numbers: getNumberRange(range) }));
}

function getMultipleQuestions(text, modules) {
  const instructions = text.split(/^##[ \t]+/mu).find(section => /^题型与作答说明[ \t]*$/mu.test(section.split('\n', 1)[0])) || '';
  const names = new Set([...instructions.matchAll(/^[ \t]*[-+*][ \t]+\*\*([^*\n]+)\*\*[^\n]*?本(?:部分|模块)均为(?:不定项选择题|多项选择题|多选题)/gmu)]
    .map(([, name]) => name.trim()));
  const numbers = new Set(modules.filter(module => names.has(module.name)).flatMap(module => [...module.numbers]));
  for (const [, range] of instructions.matchAll(/^[ \t]*(?:[-+*][ \t]+)?(?:\*\*)?第[ \t]*([\d \t、，,–—~～至-]+)题[ \t]*(?:\*\*)?[ \t]*[：:]?[ \t]*(?:均为|为|是)?[ \t]*(?:\*\*)?(?:不定项选择题|多项选择题|多选题)/gmu)) {
    for (const number of getNumberRange(range)) numbers.add(number);
  }
  return numbers;
}

function getSections(text) {
  const headings = [...text.matchAll(/^(#{2,3})[ \t]+(.+?)\s*$/gmu)];
  const sections = [];
  let separateAnswers = false;

  for (const [index, heading] of headings.entries()) {
    const [, , title] = heading;
    const body = text.slice(heading.index + heading[0].length, headings[index + 1]?.index);
    const number = questionHeading(title);
    const material = title.match(/^材料\s*(\d+)(.*)$/u);
    if (/^答案(?:与解析|及解析)?\s*$/u.test(title)) separateAnswers = true;

    if (material) {
      sections.push({
        kind: 'material',
        number: Number(material[1]),
        numbers: /题共用/u.test(material[2]) ? getNumberRange(material[2]) : new Set(),
        body,
      });
    } else if (number !== null) {
      sections.push({ kind: separateAnswers ? 'answer' : 'question', number, title, body });
    }
  }
  return sections;
}

function splitQuestion(body) {
  const answer = body.match(/<details\b[^>]*>\s*(?:<summary\b[^>]*>[\s\S]*?<\/summary>)?([\s\S]*?)<\/details>/iu);
  if (answer) return { body: body.slice(0, answer.index), answer: answer[1] };

  const uncollapsed = body.match(referenceHeading) || body.match(/^[ \t]*\*\*答案状态[：:][^\n]*\*\*/mu);
  if (uncollapsed) return { body: body.slice(0, uncollapsed.index), answer: body.slice(uncollapsed.index) };

  return {
    body,
    answer: '',
  };
}

function splitAnswer(body) {
  const reference = body.match(referenceHeading);
  const analysis = body.match(/^\s*\*\*(?:解析|答案解析)(?:[（(][^）)\n]*[）)])?\s*(?:[：:]\s*)?\*\*[ \t]*[：:]?[ \t]*/mu);
  return {
    reference: reference ? body.slice(reference.index + reference[0].length, analysis?.index).trim() : '',
    analysis: analysis ? body.slice(analysis.index + analysis[0].length).trim() : '',
  };
}

function splitOptions(body) {
  const candidates = [...body.matchAll(/^[ \t]*(?:[-+*][ \t]+)?(?:\*\*)?([A-H])(?:\*\*)?[.．、:：)）][ \t]*(?:\*\*)?/gmu)];
  const start = candidates.findIndex((match, index) => match[1] === 'A' && candidates[index + 1]?.[1] === 'B');
  if (start === -1) return { stem: body, options: [] };

  const matches = [];
  for (const match of candidates.slice(start)) {
    if (match[1] !== 'ABCDEFGH'[matches.length]) break;
    matches.push(match);
  }
  const options = [];
  for (const [index, match] of matches.entries()) {
    options.push({
      key: match[1],
      text: body.slice(match.index + match[0].length, matches[index + 1]?.index).trim(),
    });
  }
  return { stem: body.slice(0, matches[0].index), options };
}

function getCorrect(reference, options) {
  const line = reference.trim().split('\n', 1)[0].replace(/[*\s]/gu, '').replace(/项$/u, '');
  if (!/^[A-HＡ-Ｈ]+(?:[,，、/／;；和及][A-HＡ-Ｈ]+)*[。.]?$/iu.test(line)) return [];
  const keys = new Set(line.normalize('NFKC').toUpperCase().match(/[A-H]/gu));
  return [...keys].every(key => options.some(option => option.key === key)) ? [...keys] : [];
}

function missingContent(text) {
  const content = text.replace(/^[（(【［\[*_`]+|[）)】］\]*_`。]+$/gu, '').trim();
  return !content ||
    /^(?:本题|本项|题干|题目|选项|材料|图片|题图)?\s*(?:内容\s*)?(?:缺失|暂缺|待补录|未收录)$/u.test(content);
}

function getMaterial(section, body, subject, materials, activeMaterial, module) {
  const explicit = body.match(/^\s*关联材料\s*[：:]\s*(.+)$/mu)?.[1] ||
    (subject === 'shenlun' ? [...body.matchAll(/(?:给定资料|给定材料)\s*\d+(?:\s*[、，,至—–-]\s*\d+)*/gu)].map(match => match[0]).join('、') : '');
  if (explicit) {
    return [...getNumberRange(explicit)].map(number => materials.get(number)).filter(Boolean);
  }
  if (subject === 'shenlun') return [...materials.values()];

  const shared = [...materials.values()].filter(material => material.numbers.has(section.number));
  if (shared.length) return shared;
  if (!activeMaterial || activeMaterial.numbers.size) return [];
  if (activeMaterial.firstModule === undefined) activeMaterial.firstModule = module;
  return activeMaterial.firstModule === module ? [activeMaterial] : [];
}

export async function loadPaper(entry) {
  if (entry?.path?.startsWith('extension:')) {
    const extra = loadExtensionQuestions(entry, await getExtensions());
    if (!extra?.length) throw new Error('补充题库中找不到这个来源版本。');
    return extra;
  }
  if (!paperPath(entry?.path) || !['xingce', 'shenlun'].includes(entry.subject)) {
    throw new Error('试卷路径无效。');
  }
  const loaded = await fetchText(entry.path);
  const text = loaded.text.replace(/\r\n?/gu, '\n').replace(/^\uFEFF?---\n[\s\S]*?\n---\n/u, '');
  const clean = body => cleanMarkdown(body, loaded.url, loaded.base);
  const sections = getSections(text);
  const modules = getModuleRanges(text);
  const multipleQuestions = entry.subject === 'xingce' ? getMultipleQuestions(text, modules) : new Set();
  const materials = new Map(sections.filter(section => section.kind === 'material')
    .map(section => [section.number, section]));
  const answers = new Map(sections.filter(section => section.kind === 'answer')
    .map(section => [section.number, section.body]));
  const answerDetails = /<details\b[^>]*>\s*<summary\b[^>]*>\s*第\s*(\d+)\s*题[^<]*<\/summary>([\s\S]*?)<\/details>/giu;
  for (const [, number, body] of text.matchAll(answerDetails)) {
    if (!answers.has(Number(number))) answers.set(Number(number), body);
  }
  const doubtfulLine = text.match(/^>\s*\*\*待核[^\n]*题[^\n]*\n(?:^>[ \t]*$\n)*^>\s*([\d、，,\s]+)$/mu)?.[1] || '';
  const doubtful = getNumberRange(doubtfulLine);
  const questions = [];
  let activeMaterial;

  for (const section of sections) {
    if (section.kind === 'material') activeMaterial = section;
    if (section.kind !== 'question') continue;

    const { body, answer } = splitQuestion(section.body);
    const answerBlock = answer || answers.get(section.number) || '';
    const { reference, analysis } = splitAnswer(answerBlock);
    const isObjective = entry.subject === 'xingce';
    const points = answerBlock.match(/^\s*\*\*考点\*\*[：:]\s*(.+)$/mu)?.[1]?.trim();
    const module = isObjective
      ? modules.find(range => range.numbers.has(section.number))?.name || '行测'
      : points || '申论';
    const linkedMaterials = getMaterial(section, body, entry.subject, materials, activeMaterial, module);
    const prompt = body.replace(/^\s*关联材料\s*[：:][^\n]*$/gmu, '');
    const parsed = isObjective ? splitOptions(prompt) : { stem: prompt, options: [] };
    const stem = clean(parsed.stem);
    const options = parsed.options.map(option => ({ key: option.key, text: clean(option.text) }));
    const isDoubtful = doubtful.has(section.number) || /\*\*对齐状态[：:]\s*待核/u.test(answerBlock);
    const isIncomplete = isObjective &&
      (missingContent(stem) || options.length < 2 || options.some(option => missingContent(option.text)));
    const correct = isObjective && !isDoubtful && !isIncomplete ? getCorrect(reference, options) : [];
    const allowsMultiple = isObjective && (multipleQuestions.has(section.number) ||
      hasMultipleMarker(section.title) || hasMultipleMarker(stem) || correct.length > 1);
    let explanation;
    if (isDoubtful) {
      explanation = '来源题库将本题答案标为待核，请对照原卷。';
    } else if (isIncomplete) {
      explanation = '来源题库的题干或选项不完整，本题待核，请对照原卷。';
    } else {
      explanation = isObjective
        ? clean(analysis || (!correct.length ? reference : ''))
        : clean([reference && '**参考答案**\n\n' + reference, analysis && '**解析**\n\n' + analysis].filter(Boolean).join('\n\n'));
    }

    questions.push({
      id: entry.id + '#q' + section.number,
      number: section.number,
      stem,
      material: linkedMaterials.map(material =>
        '### 材料 ' + material.number + '\n\n' + clean(material.body)).join('\n\n'),
      options,
      correct,
      allowsMultiple,
      explanation,
      module,
    });
  }

  if (!questions.length) throw new Error('远端试卷的格式暂时无法解析。');
  return questions;
}
