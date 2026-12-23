export function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined && content !== null) node.textContent = content;
  return node;
}

const imageJobs = new Map();
const imageObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    imageObserver.unobserve(entry.target);
    imageJobs.get(entry.target)?.start();
  }
}, { rootMargin: '550px' }) : null;

export function releaseImages() {
  for (const [figure, job] of imageJobs) {
    imageObserver?.unobserve(figure);
    job.controller.abort();
    if (job.objectUrl) URL.revokeObjectURL(job.objectUrl);
    imageJobs.delete(figure);
  }
}

function addImage(parent, alt, source) {
  let url;
  try {
    url = new URL(source);
    if (url.protocol !== 'https:' || ![
      'raw.githubusercontent.com', 'cdn.jsdelivr.net', 'fastly.jsdelivr.net', 'api.github.com',
    ].includes(url.hostname)) return;
  } catch {
    return;
  }
  const figure = element('span', 'question-image');
  const image = element('img');
  image.alt = alt || '题图';
  image.decoding = 'async';
  const note = element('span', 'image-placeholder', '正在读取题图…');
  figure.append(image, note);
  parent.append(figure);
  const job = { controller: new AbortController(), objectUrl: null, start: null };
  imageJobs.set(figure, job);
  const alternatives = [url];
  if (url.hostname === 'raw.githubusercontent.com') {
    const [, owner, repo, rev, ...segments] = url.pathname.split('/');
    if (owner && repo && rev && segments.length) {
      alternatives.push(new URL('https://api.github.com/repos/' + owner + '/' + repo +
        '/contents/' + segments.join('/') + '?ref=' + encodeURIComponent(rev)));
    }
  }
  job.start = async () => {
    for (const link of alternatives) {
      try {
        const options = { cache: 'no-store', signal: job.controller.signal, credentials: 'omit' };
        if (link.hostname === 'api.github.com') options.headers = { Accept: 'application/vnd.github.raw+json' };
        const response = await fetch(link, options);
        if (!response.ok) continue;
        let blob = await response.blob();
        if (job.controller.signal.aborted) return;
        if (!blob.type.startsWith('image/')) {
          const ext = url.pathname.toLowerCase().split('.').pop();
          const types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp' };
          if (!types[ext]) continue;
          blob = new Blob([blob], { type: types[ext] });
        }
        job.objectUrl = URL.createObjectURL(blob);
        image.addEventListener('load', () => { note.hidden = true; }, { once: true });
        image.addEventListener('error', () => { note.textContent = '题图暂无法显示，请打开试卷来源查看。'; }, { once: true });
        image.src = job.objectUrl;
        return;
      } catch {
        if (job.controller.signal.aborted) return;
      }
    }
    note.textContent = '题图暂无法加载，请打开试卷来源查看。';
  };
  if (imageObserver) imageObserver.observe(figure);
  else void job.start();
}

export function addInline(parent, text = '') {
  const pattern = /!\[([^\]]*)\]\((https:\/\/[^)\s]+)(?:\s+"[^"]*")?\)|\*\*([^*\n]+)\*\*|<(sup|sub)>([\s\S]*?)<\/\4>/gi;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > cursor) parent.append(document.createTextNode(text.slice(cursor, match.index)));
    if (match[2]) addImage(parent, match[1], match[2]);
    else if (match[3]) parent.append(element('strong', '', match[3]));
    else parent.append(element(match[4].toLowerCase(), '', match[5]));
    cursor = match.index + match[0].length;
  }
  parent.append(document.createTextNode(text.slice(cursor)));
}

function pipeCells(line) {
  return line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
}

function appendTable(container, lines) {
  const wrapper = element('div', 'material-table');
  const table = element('table');
  const headings = element('thead');
  const body = element('tbody');
  lines.forEach((line, index) => {
    if (index === 1) return;
    const row = element('tr');
    for (const cell of pipeCells(line)) {
      const column = element(index === 0 ? 'th' : 'td');
      if (index === 0) column.scope = 'col';
      addInline(column, cell);
      row.append(column);
    }
    (index === 0 ? headings : body).append(row);
  });
  table.append(headings, body);
  wrapper.append(table);
  container.append(wrapper);
}

export function renderText(container, value) {
  container.replaceChildren();
  const lines = String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:details|summary|div)[^>]*>/gi, '')
    .split('\n');
  let paragraph = [];
  const flush = () => {
    if (!paragraph.length) return;
    const block = element('p');
    addInline(block, paragraph.join('\n'));
    container.append(block);
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) { flush(); continue; }
    if (line.startsWith('|') && /^\s*\|\s*:?-{2}/.test(lines[i + 1] || '')) {
      flush();
      const table = [line, lines[i + 1]];
      i += 2;
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        table.push(lines[i]);
        i += 1;
      }
      i -= 1;
      appendTable(container, table);
      continue;
    }
    const heading = line.match(/^#{1,6}\s+(.+)/);
    if (heading) {
      flush();
      const node = element('h3');
      addInline(node, heading[1]);
      container.append(node);
      continue;
    }
    if (/^[-*] [^\s]/.test(line)) {
      flush();
      const list = element('ul');
      while (i < lines.length && /^[-*] [^\s]/.test(lines[i].trim())) {
        const item = element('li');
        addInline(item, lines[i].trim().slice(2));
        list.append(item);
        i += 1;
      }
      i -= 1;
      container.append(list);
      continue;
    }
    if (/^[-_*]{3,}$/.test(line)) { flush(); continue; }
    paragraph.push(line.replace(/^>\s?/, ''));
  }
  flush();
}
