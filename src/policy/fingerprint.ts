import { createHash } from 'node:crypto';
import type { ProfileConfig, SandboxMode } from '../config/profile-schema';
import { canonicalizeJcs } from '../session/jcs';

/**
 * 会话身份指纹的输入。
 *
 * 只包含「会改变这段对话语义」的策略维度：工作目录、权限模式、资源作用域、
 * 附件策略、codex 存储位置。纯访问控制名单（admins / allowedUsers /
 * allowedChats / requireMentionInGroup）刻意不在其中——它们是 profile 级的
 * 全局准入配置，跟「某个 scope 里 agent 记住了什么」无关。把它们算进指纹会让
 * 一次 /invite /remove 或切换 requireMentionInGroup 就翻掉所有 scope 的 catalog
 * key，整站会话记忆一次性丢失。准入判定由 access.ts 每轮重新做，不依赖指纹。
 *
 * 同一份 run policy 另有一条 policyFingerprint 路径供卡片回调签名；回调 token
 * 绑定的是 runId/scope/operator/TTL，access 名单变化也不该让它提前失效。
 */
export interface FingerprintInputV2 {
  cwdRealpath: string;
  sandbox: SandboxMode;
  resourceScopeDigest: string;
  attachmentPolicyShapeDigest: string;
  codexHome?: string;
  inheritCodexHome: boolean;
}

export interface ResourceScopeDigestInput {
  source: 'im' | 'card' | 'comment' | 'meeting';
  chatId?: string;
  threadId?: string;
  commentScopeId?: string;
  resourceBindings?: string[];
}

export interface AttachmentPolicyShapeInput {
  kind: string;
  requiredness?: 'required' | 'optional';
  decision?: 'accepted' | 'rejected' | 'skipped';
  rejectionReason?: string;
  originalName?: string;
  size?: number;
  hash?: string;
  path?: string;
}

export function policyFingerprint(input: FingerprintInputV2): string {
  return digestCanonical({
    version: 2,
    cwdRealpath: input.cwdRealpath,
    sandbox: input.sandbox,
    resourceScopeDigest: input.resourceScopeDigest,
    attachmentPolicyShapeDigest: input.attachmentPolicyShapeDigest,
    codexHome: input.codexHome ?? null,
    inheritCodexHome: input.inheritCodexHome,
  });
}

/**
 * 纯访问控制名单的摘要。保留为公开 API（access.ts 仍 re-export），供需要显式
 * 比较「当前准入配置」的场合使用，但不再进入会话身份指纹 policyFingerprint。
 */
export function accessPolicyDigest(access: ProfileConfig['access']): string {
  return digestCanonical({
    admins: [...access.admins].sort(),
    allowedChats: [...access.allowedChats].sort(),
    allowedUsers: [...access.allowedUsers].sort(),
    requireMentionInGroup: access.requireMentionInGroup,
  });
}

export function resourceScopeDigest(input: ResourceScopeDigestInput): string {
  return digestCanonical({
    source: input.source,
    chatId: input.chatId ?? null,
    threadId: input.threadId ?? null,
    commentScopeId: input.commentScopeId ?? null,
    resourceBindings: [...(input.resourceBindings ?? [])].sort(),
  });
}

export function attachmentPolicyShapeDigest(input: AttachmentPolicyShapeInput[]): string {
  const shape = input
    .map((item) => ({
      kind: item.kind,
      requiredness: item.requiredness ?? null,
      decision: item.decision ?? null,
      rejectionReason: item.rejectionReason ?? null,
    }))
    .sort((a, b) => canonicalizeJcs(a).localeCompare(canonicalizeJcs(b)));
  return digestCanonical(shape);
}

export function attachmentPolicyConfigDigest(input: ProfileConfig['attachments']): string {
  return digestCanonical({
    maxCount: input.maxCount,
    maxBytes: input.maxBytes,
    maxFileBytes: input.maxFileBytes,
    imageMaxBytes: input.imageMaxBytes,
  });
}

export function digestCanonical(value: unknown): string {
  return createHash('sha256')
    .update(canonicalizeJcs(value))
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}
