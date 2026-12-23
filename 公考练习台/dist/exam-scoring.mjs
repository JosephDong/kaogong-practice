// Scores require an explicit scheme for the exact paper/source version.
export function profilesFor(profiles, paper) {
  return profiles.filter(profile => profile.paperPath === paper.path);
}

export function weightedScore(questions, profile) {
  const invalid = reason => ({ available: false, reason });
  if (!profile) return invalid('本卷尚未配置有依据的分值方案，暂不计算总分。');
  if (!['official', 'estimate'].includes(profile.kind) || !profile.id || !profile.label ||
      typeof profile.source !== 'string' || !profile.source.trim() ||
      !Number.isFinite(profile.total) || profile.total <= 0) {
    return invalid('分值方案缺少类型、名称、来源或有效满分。');
  }
  if (!questions.length) return invalid('没有题目可计分。');
  const modules = profile.modulePoints ?? {};
  const ranges = profile.questionRanges ?? [];
  if (!Array.isArray(ranges) || ranges.some(range => !Number.isInteger(range.from) ||
      !Number.isInteger(range.to) || range.from < 1 || range.to < range.from ||
      !Number.isFinite(range.points) || range.points < 0)) return invalid('逐题分值范围无效。');
  const sections = new Map();
  const seen = new Set();
  let possible = 0, earned = 0, pending = 0;
  for (const question of questions) {
    if (seen.has(question.number)) return invalid('题号重复，无法可靠计分。');
    seen.add(question.number);
    const matches = ranges.filter(range => question.number >= range.from && question.number <= range.to);
    if (matches.length > 1) return invalid(`第 ${question.number} 题的分值范围有重叠。`);
    const points = matches.length ? matches[0].points : modules[question.module];
    if (!Number.isFinite(points) || points < 0) return invalid(`第 ${question.number} 题缺少有效分值。`);
    if (!sections.has(question.module)) sections.set(question.module, { earned: 0, possible: 0, pending: 0 });
    const section = sections.get(question.module);
    possible += points;
    section.possible += points;
    if (question.status === 'correct') {
      earned += points;
      section.earned += points;
    } else if (question.status === 'ungradable') {
      pending += points;
      section.pending += points;
    } else if (!['wrong', 'reported-wrong', 'unanswered'].includes(question.status)) {
      return invalid('存在无法识别的判题状态。');
    }
  }
  if (Math.abs(possible - profile.total) > 1e-6) {
    return invalid(`逐题分值合计 ${possible.toFixed(2)}，与方案满分 ${profile.total} 不符，停止计分。`);
  }
  return { available: true, earned, possible, pending, sections,
    label: profile.kind === 'official' ? '按来源分值计分' : '参考估分' };
}

export function pointsText({ earned, pending }) {
  return pending > 0 ? `${earned.toFixed(1)}–${(earned + pending).toFixed(1)}` : earned.toFixed(1);
}
