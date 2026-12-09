import { describe, expect, it } from 'vitest';
import { buildProjectIndex } from '../../../src/project';
import { decideProjectSwitch, detectProjectInText } from '../../../src/project/detect';

const MAP = [
  { name: 'oppein-mall-admin', path: 'E:/wwwroot/2026/oppein-mall-admin' },
  { name: 'ai-srm', path: 'E:/wwwroot/2026/ai-srm' },
  { name: 'oppein-vfdp-Front', path: 'E:/wwwroot/2026/oppein-vfdp-Front' },
  { name: 'oppein-vfdp-back', path: 'E:/wwwroot/2026/oppein-vfdp-back' },
  { name: 'wip', path: 'E:/wwwroot/2026/wip' },
];

const WORDS = {
  'oppein-mall-admin': ['材料库', '材质库'],
  'ai-srm': ['SRM', '供应商协同'],
  'oppein-vfdp-Front': ['VFDP'],
  'oppein-vfdp-back': ['VFDP'],
  wip: ['WIP'],
};

const index = () => buildProjectIndex(MAP, WORDS);

describe('项目识别', () => {
  it('中文业务词唯一命中', () => {
    const result = detectProjectInText(index(), '材料库的列表一直转圈');
    expect(result.kind).toBe('unique');
    if (result.kind === 'unique') {
      expect(result.project.name).toBe('oppein-mall-admin');
      expect(result.matchedWords).toContain('材料库');
    }
  });

  it('项目名本身也能命中', () => {
    const result = detectProjectInText(index(), '看下 ai-srm 的分支');
    expect(result.kind).toBe('unique');
    if (result.kind === 'unique') expect(result.project.name).toBe('ai-srm');
  });

  it('同一个词指向多个仓库时按歧义处理', () => {
    const result = detectProjectInText(index(), 'VFDP 的售后单打不开');
    expect(result.kind).toBe('ambiguous');
    if (result.kind === 'ambiguous') {
      expect(result.projects.sort()).toEqual(['oppein-vfdp-Front', 'oppein-vfdp-back']);
    }
  });

  it('英文词按边界匹配，不命中单词内部', () => {
    expect(detectProjectInText(index(), 'the table was wiped').kind).toBe('none');
    expect(detectProjectInText(index(), 'WIP 环境进不去').kind).toBe('unique');
  });

  it('一句话提到两个不同项目时不猜', () => {
    const result = detectProjectInText(index(), '材料库和 SRM 的数据对不上');
    expect(result.kind).toBe('ambiguous');
  });

  it('同名项目对应多个路径时按歧义处理', () => {
    const duplicated = buildProjectIndex(
      [
        { name: 'dup', path: 'E:/wwwroot/2025/dup' },
        { name: 'dup', path: 'E:/wwwroot/2026/dup' },
      ],
      { dup: ['重复项目'] },
    );
    expect(detectProjectInText(duplicated, '重复项目 有问题').kind).toBe('ambiguous');
  });
});

describe('自动切换决策', () => {
  it('唯一命中且与当前项目不同 → 切换', () => {
    const decision = decideProjectSwitch(
      index(),
      'E:/wwwroot/2026/ai-srm',
      '材料库的列表报错',
    );
    expect(decision.switch).toBe(true);
    if (decision.switch) expect(decision.to.name).toBe('oppein-mall-admin');
  });

  it('当前 cwd 已在目标项目（含子目录）→ 不切换', () => {
    for (const cwd of [
      'E:/wwwroot/2026/oppein-mall-admin',
      'E:/wwwroot/2026/oppein-mall-admin/src/pages',
    ]) {
      const decision = decideProjectSwitch(index(), cwd, '材料库的列表报错');
      expect(decision.switch).toBe(false);
      if (!decision.switch) expect(decision.reason).toBe('same-project');
    }
  });

  it('当前 cwd 不是项目目录时仍可切换', () => {
    const decision = decideProjectSwitch(
      index(),
      'E:/wwwroot/my-skills/vendor/lark-coding-agent-bridge',
      '材料库的列表报错',
    );
    expect(decision.switch).toBe(true);
  });

  it('歧义与未命中都不切换', () => {
    const ambiguous = decideProjectSwitch(index(), 'E:/wwwroot/2026/ai-srm', 'VFDP 的售后单');
    expect(ambiguous.switch).toBe(false);
    if (!ambiguous.switch) expect(ambiguous.reason).toBe('ambiguous');

    const none = decideProjectSwitch(index(), 'E:/wwwroot/2026/ai-srm', '这个怎么改');
    expect(none.switch).toBe(false);
    if (!none.switch) expect(none.reason).toBe('none');
  });
});
