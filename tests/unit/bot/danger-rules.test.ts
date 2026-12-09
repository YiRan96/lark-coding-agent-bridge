import { describe, expect, it } from 'vitest';
import { dangerHitOf } from '../../../src/bot/channel';

describe('dangerHitOf', () => {
  it('陈述已经发生的发版不算危险操作', () => {
    expect(dangerHitOf('前端发版了，那上面的账号 浏览器调试')).toBeNull();
    expect(dangerHitOf('已经上线了，现在验证一下')).toBeNull();
    expect(dangerHitOf('发版后页面还是旧的')).toBeNull();
    expect(dangerHitOf('正式环境发版了')).toBeNull();
  });

  it('描述生产部署现状不算发版指令', () => {
    expect(dangerHitOf('生产部署的是 release/v9.0 的版本')).toBeNull();
    expect(dangerHitOf('生产环境还没有发版的')).toBeNull();
    expect(dangerHitOf('生产分支的改动已经合并了')).toBeNull();
  });

  it('长消息按子句判定，环境档位取动作所在句', () => {
    const text =
      '生产版本允许修改的节点只有：N4、N9、N19、N20、N29、N31（木门"软件建库"节点）生产还没有 —— ' +
      '这个能力 12/4 才提交到测试环境（uat/v5.0），生产部署的是 release/v9.0 的版本，不包含它。' +
      '这个的相关改动提交也要pick到 生产分支';
    expect(dangerHitOf(text)).toEqual({ label: '合并到生产分支', tier: 'gate' });
    expect(dangerHitOf('正式环境发版发过了，测试环境还没部署，帮我部署到测试环境')).toEqual({
      label: '发布上线',
      tier: 'confirm',
    });
  });

  it('挑选改动到生产分支需要审批', () => {
    expect(dangerHitOf('把这两个需求 pick 到生产分支')).toEqual({
      label: '合并到生产分支',
      tier: 'gate',
    });
  });

  it('真正的发布指令仍然拦截', () => {
    expect(dangerHitOf('发版吧')).toEqual({ label: '发布上线', tier: 'gate' });
    expect(dangerHitOf('发布一下正式环境')).toEqual({ label: '正式环境发版', tier: 'gate' });
    expect(dangerHitOf('部署到测试环境')).toEqual({ label: '发布上线', tier: 'confirm' });
  });

  it('咨询与否定语境不拦截', () => {
    expect(dangerHitOf('怎么发版')).toBeNull();
    expect(dangerHitOf('不要发版')).toBeNull();
    expect(dangerHitOf('上次发版记录发我')).toBeNull();
  });

  it('不可逆动作不受完成时态豁免影响', () => {
    expect(dangerHitOf('删除订单数据')).toEqual({ label: '删除数据', tier: 'gate' });
  });
});
