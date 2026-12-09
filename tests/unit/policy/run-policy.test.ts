import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeCapability, codexCapability } from '../../../src/agent/capability';
import type { AccessMode } from '../../../src/config/permissions';
import { createDefaultProfileConfig, type ProfileConfig } from '../../../src/config/profile-schema';
import {
  evaluateRunPolicy,
  type RunPolicyInput,
  type ScopeContext,
} from '../../../src/policy/run-policy';

describe('run policy', () => {
  it('rejects when the upstream access decision denies the actor', () => {
    const result = evaluateRunPolicy({
      ...baseInput(),
      access: { ok: false, reason: 'denied-user' },
    });

    expect(result).toMatchObject({
      ok: false,
      rejectReason: {
        code: 'access-denied',
      },
    });
  });

  it('allows any resolved working directory because cwd is not an authorization boundary', () => {
    const result = evaluateRunPolicy({
      ...baseInput(),
      requestedCwd: '/outside/project',
      cwdRealpath: '/outside/project',
      profileConfig: profile(),
    });

    expect(result.ok).toBe(true);
  });

  it.each([
    ['full', 'danger-full-access', 'bypassPermissions'],
    ['workspace', 'workspace-write', 'acceptEdits'],
    ['read-only', 'read-only', 'plan'],
  ] as const)(
    'maps %s access to Codex sandbox and Claude permission mode',
    (accessMode, sandbox, permissionMode) => {
      const result = evaluateRunPolicy(
        baseInput({
          profileConfig: profile({
            permissions: {
              defaultAccess: accessMode,
              maxAccess: accessMode,
            },
          }),
        }),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected run policy to allow');
      expect(result.accessMode).toBe(accessMode);
      expect(result.sandbox).toBe(sandbox);
      expect(result.permissionMode).toBe(permissionMode);
    },
  );

  it('does not raise access above capability maxAccess', () => {
    const result = evaluateRunPolicy({
      ...baseInput({
        profileConfig: profile({
          agentKind: 'codex',
          permissions: { defaultAccess: 'workspace', maxAccess: 'workspace' },
        }),
      }),
      capability: codexCapability(
        profile({
          agentKind: 'codex',
          permissions: { defaultAccess: 'read-only', maxAccess: 'read-only' },
        }),
      ),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected run policy to allow');
    expect(result.accessMode).toBe('read-only');
    expect(result.sandbox).toBe('read-only');
    expect(result.permissionMode).toBe('plan');
  });

  it('returns an expiry and a stable policy fingerprint for accepted runs', () => {
    const input = baseInput({ now: 1000 });
    const result = evaluateRunPolicy(input);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected run policy to allow');
    expect(result.expiresAt).toBeGreaterThan(1000);
    expect(result.policyFingerprint).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(evaluateRunPolicy(input)).toMatchObject({
      ok: true,
      policyFingerprint: result.policyFingerprint,
    });
  });

  it('keeps the session fingerprint stable when only the access allowlists change', () => {
    const base = baseInput();
    const baseResult = evaluateRunPolicy(base);
    const changedResult = evaluateRunPolicy({
      ...base,
      profileConfig: profile({
        access: {
          admins: ['ou_admin_new'],
          allowedUsers: ['ou_user_new'],
          allowedChats: ['oc_chat_new'],
          requireMentionInGroup: false,
        },
      }),
    });

    expect(baseResult.ok).toBe(true);
    expect(changedResult.ok).toBe(true);
    if (!baseResult.ok || !changedResult.ok) throw new Error('expected run policy to allow');
    expect(changedResult.policyFingerprint).toBe(baseResult.policyFingerprint);
  });

  it('still changes the session fingerprint when the resource scope changes', () => {
    const base = baseInput();
    const baseResult = evaluateRunPolicy(base);
    const otherChat = evaluateRunPolicy({ ...base, scope: scope({ chatId: 'oc_other' }) });

    expect(baseResult.ok).toBe(true);
    expect(otherChat.ok).toBe(true);
    if (!baseResult.ok || !otherChat.ok) throw new Error('expected run policy to allow');
    expect(otherChat.policyFingerprint).not.toBe(baseResult.policyFingerprint);
  });

  it('fingerprints the attachment policy shape instead of concrete run attachments', () => {
    const noAttachment = evaluateRunPolicy(baseInput());
    const withAcceptedImage = evaluateRunPolicy({
      ...baseInput(),
      attachments: [
        {
          kind: 'image',
          requiredness: 'optional',
          decision: 'accepted',
          originalName: 'sensitive-name.png',
          size: 123,
          hash: 'hash-a',
          path: '/profile/media/hash-a.png',
        },
      ],
    });
    const stricterPolicy = evaluateRunPolicy({
      ...baseInput({
        profileConfig: profile({
          attachments: { maxFileBytes: 1 },
        }),
      }),
    });

    expect(noAttachment.ok).toBe(true);
    expect(withAcceptedImage.ok).toBe(true);
    expect(stricterPolicy.ok).toBe(true);
    if (!noAttachment.ok || !withAcceptedImage.ok || !stricterPolicy.ok) {
      throw new Error('expected run policy to allow');
    }
    expect(withAcceptedImage.policyFingerprint).toBe(noAttachment.policyFingerprint);
    expect(stricterPolicy.policyFingerprint).not.toBe(noAttachment.policyFingerprint);
  });

  it('fails closed for unverified folder resource bindings', () => {
    const result = evaluateRunPolicy({
      ...baseInput(),
      scope: scope({
        resourceBindings: [{ kind: 'folder', id: 'fld_secret', verified: false }],
      }),
    });

    expect(result).toMatchObject({
      ok: false,
      rejectReason: {
        code: 'folder-allowlist-unverified',
      },
    });
  });

  it('is pure policy calculation and does not import IO or API clients', () => {
    const source = readFileSync(join(process.cwd(), 'src/policy/run-policy.ts'), 'utf8');

    expect(source).not.toMatch(/from ['"]node:fs|from ['"]node:fs\/promises|fs\.realpath|fs\.stat|statSync|realpathSync/);
    expect(source).not.toMatch(/rawClient|LarkChannel|createLarkChannel/);
    expect(source).not.toMatch(/writeFile|mkdir|rm\(/);
  });
});

function baseInput(overrides: Partial<RunPolicyInput> = {}): RunPolicyInput {
  const profileConfig = overrides.profileConfig ?? profile();
  return {
    scope: scope(),
    attachments: [],
    prompt: 'hello',
    requestedCwd: '/repo/project',
    cwdRealpath: '/repo/project',
    access: { ok: true, reason: 'allowed-user' },
    capability: claudeCapability(profileConfig),
    profileConfig,
    now: 1000,
    ...overrides,
  };
}

function profile(options: {
  agentKind?: 'claude' | 'codex';
  permissions?: {
    defaultAccess: AccessMode;
    maxAccess: AccessMode;
  };
  attachments?: Partial<ProfileConfig['attachments']>;
  access?: Partial<ProfileConfig['access']>;
} = {}) {
  const cfg = createDefaultProfileConfig({
    agentKind: options.agentKind ?? 'claude',
    accounts: {
      app: {
        id: 'cli_test',
        secret: '${APP_SECRET}',
        tenant: 'feishu',
      },
    },
    ...(options.agentKind === 'codex'
      ? { codex: { binaryPath: '/usr/local/bin/codex' } }
      : {}),
    permissions: options.permissions,
    ...(options.access ? { access: options.access } : {}),
  });
  return {
    ...cfg,
    attachments: {
      ...cfg.attachments,
      ...options.attachments,
    },
    workspaces: cfg.workspaces,
  };
}

function scope(overrides: Partial<ScopeContext> = {}): ScopeContext {
  return {
    source: 'im',
    chatId: 'oc_chat',
    actorId: 'ou_user',
    ...overrides,
  };
}
