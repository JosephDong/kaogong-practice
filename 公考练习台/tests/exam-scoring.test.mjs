import test from 'node:test';
import assert from 'node:assert/strict';
import { pointsText, profilesFor, weightedScore } from '../dist/exam-scoring.mjs';

const profile = {
  id: 'test', paperPath: 'paper-a', label: 'Test estimate', kind: 'estimate',
  source: 'Synthetic test data', total: 100, modulePoints: { A: 40, B: 60 },
};
const rows = [
  { number: 1, module: 'A', status: 'correct' },
  { number: 2, module: 'B', status: 'wrong' },
];

test('unequal weights produce 40 rather than accuracy of 50%', () => {
  const score = weightedScore(rows, profile);
  assert.equal(score.earned, 40);
  assert.equal(score.possible, 100);
  assert.equal(score.label, '参考估分');
  assert.equal(score.sections.get('A').earned, 40);
  assert.equal(weightedScore(rows.map(row => ({ ...row, status: 'correct' })), profile).earned, 100);
});

test('unknown answers produce a range without dropping denominator', () => {
  const score = weightedScore([rows[0], { ...rows[1], status: 'ungradable' }], profile);
  assert.equal(pointsText(score), '40.0–100.0');
  assert.equal(score.possible, 100);
  assert.equal(weightedScore([rows[0], { ...rows[1], status: 'unanswered' }], profile).earned, 40);
});

test('missing or incompatible schemes never silently use equal weighting', () => {
  assert.equal(weightedScore(rows, null).available, false);
  assert.equal(weightedScore(rows, { ...profile, modulePoints: { A: 40 } }).available, false);
  assert.equal(weightedScore(rows, { ...profile, total: 120 }).available, false);
  assert.equal(weightedScore(rows, { ...profile, source: '' }).available, false);
  assert.equal(weightedScore([...rows, rows[0]], profile).available, false);
});

test('question ranges override module weights; overlaps are rejected', () => {
  const ranged = { ...profile, modulePoints: { A: 20, B: 20 }, questionRanges: [{ from: 2, to: 2, points: 80 }] };
  assert.equal(weightedScore(rows, ranged).earned, 20);
  assert.equal(weightedScore(rows, { ...ranged, questionRanges: [
    { from: 1, to: 2, points: 50 }, { from: 2, to: 2, points: 50 },
  ] }).available, false);
});

test('schemes match exact source version and distinguish source scores from estimates', () => {
  assert.equal(profilesFor([profile], { path: 'paper-b' }).length, 0);
  assert.equal(profilesFor([profile], { path: 'paper-a' }).length, 1);
  assert.equal(weightedScore(rows, { ...profile, kind: 'official' }).label, '按来源分值计分');
});
