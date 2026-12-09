import { isSameProjectPath, type ProjectEntry, type ProjectIndex } from './index';

export type ProjectDetection =
  | { kind: 'unique'; project: ProjectEntry; matchedWords: string[] }
  | { kind: 'ambiguous'; projects: string[]; matchedWords: string[] }
  | { kind: 'none' };

export type ProjectSwitchDecision =
  | { switch: true; to: ProjectEntry; matchedWords: string[] }
  | {
      switch: false;
      reason: 'none' | 'ambiguous' | 'same-project' | 'unknown-path';
      projects?: string[];
    };

/**
 * 从一段文本里识别项目。
 *
 * 判定顺序：命中词 → 项目集合。集合里有多个项目、或同名项目对应多个路径，
 * 都按歧义处理——宁可不切，也不要把会话搬到错误的仓库。
 */
export function detectProjectInText(index: ProjectIndex, text: string): ProjectDetection {
  if (!text) return { kind: 'none' };
  const matched = new Map<string, string[]>();

  for (const candidate of index.candidates) {
    if (!wordHits(text, candidate.word)) continue;
    for (const project of candidate.projects) {
      const words = matched.get(project);
      if (words) {
        if (!words.includes(candidate.word)) words.push(candidate.word);
      } else {
        matched.set(project, [candidate.word]);
      }
    }
  }

  if (matched.size === 0) return { kind: 'none' };
  const matchedWords = [...new Set([...matched.values()].flat())];
  if (matched.size > 1) {
    return { kind: 'ambiguous', projects: [...matched.keys()], matchedWords };
  }

  const [name] = [...matched.keys()];
  if (!name) return { kind: 'none' };
  const path = index.pathFor(name);
  if (!path) return { kind: 'ambiguous', projects: [name], matchedWords };
  return { kind: 'unique', project: { name, path }, matchedWords };
}

/**
 * 决定是否自动切换。只有「唯一命中且与当前项目不同」才切；
 * 消息里同时提到多个项目时保持现状。
 */
export function decideProjectSwitch(
  index: ProjectIndex,
  currentCwd: string | undefined,
  text: string,
): ProjectSwitchDecision {
  const detection = detectProjectInText(index, text);
  if (detection.kind === 'none') return { switch: false, reason: 'none' };
  if (detection.kind === 'ambiguous') {
    return { switch: false, reason: 'ambiguous', projects: detection.projects };
  }

  const current = index.projectForCwd(currentCwd);
  if (current) {
    if (isSameProjectPath(current.path, detection.project.path)) {
      return { switch: false, reason: 'same-project' };
    }
    if (current.name === detection.project.name) {
      return { switch: false, reason: 'same-project' };
    }
  }

  return {
    switch: true,
    to: detection.project,
    matchedWords: detection.matchedWords,
  };
}

/** 中文按子串匹配；英文/数字按词边界匹配，避免 `wip` 命中 `wiped`。 */
function wordHits(text: string, word: string): boolean {
  const trimmed = word.trim();
  if (trimmed.length < 2) return false;
  if (!/^[\x00-\x7F]+$/.test(trimmed)) return text.includes(trimmed);
  const pattern = `(?<![A-Za-z0-9_])${escapeRegExp(trimmed)}(?![A-Za-z0-9_])`;
  return new RegExp(pattern, 'i').test(text);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
