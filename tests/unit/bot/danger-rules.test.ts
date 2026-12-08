import { describe, expect, it } from 'vitest';
import { dangerHitOf } from '../../../src/bot/channel';

describe('dangerHitOf', () => {
  it('陈述已经发生的发版不算危险操作', () => {
    expect(dangerHitOf('前端发版了，那上面的账号 浏览器调试')).toBeNull();
    expect(dangerHitOf('已经上线了，现在验证一下')).toBeNull();
    expect(dangerHitOf('发版后页面还是旧的')).toBeNull();
    expect(dangerHitOf('正式环境发版了')).toBeNull();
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
