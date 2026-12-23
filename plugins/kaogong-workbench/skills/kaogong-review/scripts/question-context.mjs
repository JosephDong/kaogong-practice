// Fetch the source in memory, printing only requested questions.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const flags = process.argv.slice(2);
const value = name => flags[flags.indexOf(name) + 1];
const paper = flags.includes('--paper') ? value('--paper') : '';
const numbers = flags.includes('--numbers') ? value('--numbers').split(',').map(Number) : [];
if (!paper || !numbers.length || numbers.length > 3 || numbers.some(n => !Number.isInteger(n) || n < 1)) {
  throw new Error('使用 --paper 题源路径 --numbers 21,23，每次最多核对三题。');
}
let directory = process.cwd();
let bank;
while (true) {
  bank = [path.join(directory, '公考练习台', 'dist', 'bank.mjs'),
    path.join(directory, 'dist', 'bank.mjs')].find(file => existsSync(file));
  if (bank || path.dirname(directory) === directory) break;
  directory = path.dirname(directory);
}
if (!bank) throw new Error('当前目录及其父目录中找不到公考练习台。');
const { loadPaper, getCatalog } = await import(pathToFileURL(bank).href);
const parts = paper.match(/^(国考|省考\/([^/]+))\/(\d{4})\/(行测|申论)-([^/]+)\.md$/u);
const entry = parts
  ? { id: paper, path: paper, subject: parts[4] === '行测' ? 'xingce' : 'shenlun' }
  : (await getCatalog()).find(item => item.id === paper);
if (!entry) throw new Error('找不到指定来源版本。');
const questions = await loadPaper(entry);
const selected = numbers.map(number => {
  const question = questions.find(item => item.number === number);
  if (!question) return { number, error: '此版本没有该题' };
  const item = {
    number, module: question.module, stem: question.stem.slice(0, 600),
    options: question.options.map(option => ({ key: option.key, text: option.text.slice(0, 180) })),
    reference: question.correct,
  };
  if (flags.includes('--explanation')) item.explanation = question.explanation.slice(0, 650);
  if (flags.includes('--material')) item.material = question.material.slice(0, 600);
  return item;
});
console.log(JSON.stringify({ paper, questions: selected }));
