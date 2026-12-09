import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectDirectoryConfig } from '../config/profile-schema';
import { log } from '../core/logger';

/** 项目索引条目：name 与 00-project-map.json 的 name 一致。 */
export interface ProjectEntry {
  name: string;
  path: string;
}

/** 一个可匹配的词，以及它指向的项目名（同一词可能指向多个仓库）。 */
export interface ProjectCandidate {
  word: string;
  projects: readonly string[];
}

export interface ProjectIndex {
  readonly nameToPaths: ReadonlyMap<string, readonly string[]>;
  readonly candidates: readonly ProjectCandidate[];
  /** 项目名 → 唯一路径；同名多路径或不存在时返回 undefined。 */
  pathFor(name: string): string | undefined;
  /** 当前 cwd 落在哪个项目里（最长路径前缀匹配）。 */
  projectForCwd(cwd: string | undefined): ProjectEntry | undefined;
}

export const DEFAULT_PROJECT_MAP_FILE =
  process.env.MY_SKILLS_PROJECT_MAP ?? join('E:/wwwroot', '00-project-map.json');

export const DEFAULT_BUSINESS_WORDS_FILE =
  process.env.MY_SKILLS_BUSINESS_WORDS ??
  join('E:/wwwroot', 'my-skills', 'tools', 'config', 'business-words.json');

const CACHE = new Map<string, { mapSig: string; wordsSig: string; index: ProjectIndex }>();

function fileSignature(file: string): string {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'missing';
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/**
 * 读取并使用项目索引。文件缺失或格式错误时返回空索引——自动切换降级为
 * "不切换"，不影响正常对话。
 */
export function loadProjectIndex(config?: ProjectDirectoryConfig): ProjectIndex {
  const mapFile = nonEmpty(config?.mapFile) ?? DEFAULT_PROJECT_MAP_FILE;
  const wordsFile = nonEmpty(config?.wordsFile) ?? DEFAULT_BUSINESS_WORDS_FILE;
  const key = `${mapFile}\u0000${wordsFile}`;
  const mapSig = fileSignature(mapFile);
  const wordsSig = fileSignature(wordsFile);
  const cached = CACHE.get(key);
  if (cached && cached.mapSig === mapSig && cached.wordsSig === wordsSig) return cached.index;

  const index = buildProjectIndex(readJson(mapFile), readJson(wordsFile));
  CACHE.set(key, { mapSig, wordsSig, index });
  if (mapSig === 'missing' || wordsSig === 'missing') {
    log.info('project', 'index-partial', {
      mapFile,
      wordsFile,
      map: mapSig !== 'missing',
      words: wordsSig !== 'missing',
    });
  }
  return index;
}

/** 纯函数版本，便于单测；输入是两份 JSON 的原始内容。 */
export function buildProjectIndex(mapRaw: unknown, wordsRaw: unknown): ProjectIndex {
  const nameToPaths = new Map<string, string[]>();
  const entries = Array.isArray(mapRaw)
    ? mapRaw
    : mapRaw &&
        typeof mapRaw === 'object' &&
        Array.isArray((mapRaw as { projects?: unknown }).projects)
      ? (mapRaw as { projects: unknown[] }).projects
      : [];

  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const name = (item as { name?: unknown }).name;
    const path = (item as { path?: unknown }).path;
    if (typeof name !== 'string' || typeof path !== 'string') continue;
    const cleanName = name.trim();
    const cleanPath = trimPath(path);
    if (!cleanName || !cleanPath) continue;
    const list = nameToPaths.get(cleanName);
    if (list) {
      if (!list.includes(cleanPath)) list.push(cleanPath);
    } else {
      nameToPaths.set(cleanName, [cleanPath]);
    }
  }

  // 词表按「项目写一组叫法」维护，这里反转成「词 → 项目」。
  const wordProjects = new Map<string, { word: string; projects: string[] }>();
  if (wordsRaw && typeof wordsRaw === 'object' && !Array.isArray(wordsRaw)) {
    for (const [project, words] of Object.entries(wordsRaw)) {
      if (project.startsWith('_') || !nameToPaths.has(project)) continue;
      if (!Array.isArray(words)) continue;
      for (const raw of words) {
        if (typeof raw !== 'string') continue;
        const word = raw.trim();
        if (word.length < 2) continue;
        addWord(wordProjects, word, project);
      }
    }
  }

  // 项目名本身也是匹配词，保证「直接说仓库名」也能命中。
  for (const name of nameToPaths.keys()) addWord(wordProjects, name, name);

  const index: ProjectIndex = {
    nameToPaths,
    candidates: [...wordProjects.values()].map(({ word, projects }) => ({
      word,
      projects: [...projects],
    })),
    pathFor(name: string): string | undefined {
      const paths = nameToPaths.get(name);
      return paths && paths.length === 1 ? paths[0] : undefined;
    },
    projectForCwd(cwd: string | undefined): ProjectEntry | undefined {
      if (!cwd) return undefined;
      const target = normalizePath(cwd);
      let best: ProjectEntry | undefined;
      let bestLen = -1;
      for (const [name, paths] of nameToPaths) {
        for (const path of paths) {
          const normalized = normalizePath(path);
          if (target !== normalized && !target.startsWith(`${normalized}/`)) continue;
          if (normalized.length > bestLen) {
            best = { name, path };
            bestLen = normalized.length;
          }
        }
      }
      return best;
    },
  };
  return index;
}

function addWord(
  wordProjects: Map<string, { word: string; projects: string[] }>,
  word: string,
  project: string,
): void {
  const key = lowerWord(word);
  const found = wordProjects.get(key);
  if (found) {
    if (!found.projects.includes(project)) found.projects.push(project);
    return;
  }
  wordProjects.set(key, { word, projects: [project] });
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** 保留原始大小写的路径形态，用于存储与展示。 */
export function trimPath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

/** 比较用的路径形态：Windows 大小写不敏感，其他平台按原样比较。 */
export function normalizePath(path: string): string {
  const slashed = trimPath(path);
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/** 同一仓库的路径判断：Windows 大小写不敏感，其他平台按原样比较。 */
export function isSameProjectPath(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b);
}

function lowerWord(word: string): string {
  return /^[\x00-\x7F]+$/.test(word) ? word.toLowerCase() : word;
}
