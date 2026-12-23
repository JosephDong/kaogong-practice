import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseDraft, reflectionEnterAction } from '../dist/exam-progress.mjs';
import { gradeQuestion, summarize } from '../dist/exam-grade.mjs';

test('reflection Enter saves, Shift+Enter inserts newline; IME and Ctrl never submit', () => {
  assert.equal(reflectionEnterAction({ key: 'Enter' }), 'save');
  assert.equal(reflectionEnterAction({ key: 'Enter', shiftKey: true }), 'newline');
  assert.equal(reflectionEnterAction({ key: 'Enter', ctrlKey: true }), 'ignore');
  assert.equal(reflectionEnterAction({ key: 'Enter', isComposing: true }), null);
  assert.equal(reflectionEnterAction({ key: 'Enter', keyCode: 229 }), null);
  assert.equal(reflectionEnterAction({ key: 'Enter', repeat: true }), 'ignore');
});

test('restore disk-only drafts and preserve newer browser edits on the same revision', () => {
  const saved = { draftId: 'd1', revision: 2, updatedAt: 10, answers: { 1: 'A' }, guessed: { 1: true } };
  assert.deepEqual(chooseDraft(null, saved).guessed, { 1: true });
  const local = { ...saved, baseRevision: 2, updatedAt: 20, answers: { 1: 'B' } };
  assert.equal(chooseDraft(local, saved).answers[1], 'B');
  assert.equal(chooseDraft({ ...local, baseRevision: 1 }, saved).answers[1], 'A');
  assert.equal(chooseDraft(local, null), local);
});

test('guessed correct and incorrect answers remain independently classified and counted', () => {
  const question = { number: 1, module: 'A', correct: ['B'] };
  const right = gradeQuestion(question, 'B', true);
  const wrong = gradeQuestion({ ...question, number: 2 }, 'A', true);
  const unknown = gradeQuestion({ ...question, number: 3, correct: [] }, 'A', true);
  const ordinary = gradeQuestion({ ...question, number: 4 }, 'B');
  const { overall, sections } = summarize([right, wrong, unknown, ordinary]);
  assert.equal(right.status, 'correct');
  assert.equal(overall.guessed, 3);
  assert.equal(overall.guessedCorrect, 1);
  assert.equal(overall.guessedGradeable, 2);
  assert.equal(overall.correct, 2);
  assert.equal(sections.get('A').guessed, 3);
});
