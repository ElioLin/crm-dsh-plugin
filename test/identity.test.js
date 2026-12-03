import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createApi } from '../lib/core/api.js';
import { DEFAULT_MCP_API_BASE_URL } from '../lib/core/constants.js';
import { createStateStore } from '../lib/core/state.js';
import { createInternalCredentialResolver, normalizeConfig } from '../lib/index.js';

/** 造一个只含 identity.json 的 DSH 家目录。 */
async function homeWithIdentity(record) {
  const home = await mkdtemp(join(tmpdir(), 'crmw-identity-'));
  await writeFile(join(home, 'identity.json'), JSON.stringify(record), 'utf8');
  return home;
}

test('登录身份：从 identity.json 的 salary_id 得到平台用户标识', async () => {
  const home = await homeWithIdentity({ salary_id: '61979', updated_at: 1794203432 });
  const resolve = createInternalCredentialResolver(normalizeConfig({}), {
    env: { DSH_HOME: home, CRM_MCP_CLIENT_TOKEN: 'shared-token' },
  });
  const credential = await resolve();
  assert.deepEqual(credential, {
    mcpClientToken: 'shared-token',
    platformUserId: '61979',
    source: 'env+identity',
  });
});

test('登录身份：没有客户端 Token 时返回 null（调用方回退 Buntu 模式）', async () => {
  const home = await homeWithIdentity({ salary_id: '61979' });
  const resolve = createInternalCredentialResolver(normalizeConfig({}), { env: { DSH_HOME: home } });
  assert.equal(await resolve(), null);
});

test('登录身份：有客户端 Token 但没有身份文件时也返回 null', async () => {
  const home = await mkdtemp(join(tmpdir(), 'crmw-identity-'));
  const resolve = createInternalCredentialResolver(normalizeConfig({}), {
    env: { DSH_HOME: home, CRM_MCP_CLIENT_TOKEN: 'shared-token' },
  });
  assert.equal(await resolve(), null);
});

test('登录身份：显式配置优先于环境变量与身份文件', async () => {
  const home = await homeWithIdentity({ salary_id: '61979' });
  const config = normalizeConfig({
    authMode: 'internal_bearer',
    mcpClientToken: 'config-token',
    platformUserId: '42',
  });
  const resolve = createInternalCredentialResolver(config, {
    env: { DSH_HOME: home, CRM_MCP_CLIENT_TOKEN: 'env-token' },
  });
  assert.deepEqual(await resolve(), {
    mcpClientToken: 'config-token',
    platformUserId: '42',
    source: 'config+config',
  });
});

test('登录身份：authMode=buntu 时不解析内部凭据', async () => {
  const home = await homeWithIdentity({ salary_id: '61979' });
  const config = normalizeConfig({ authMode: 'buntu', platformUserId: '42' });
  const resolve = createInternalCredentialResolver(config, {
    env: { DSH_HOME: home, CRM_MCP_CLIENT_TOKEN: 'env-token' },
  });
  assert.equal(await resolve(), null);
});

test('登录身份：身份字段兼容多种命名，数字也接受', async () => {
  const home = await homeWithIdentity({ user_id: '', employeeId: 12345 });
  const resolve = createInternalCredentialResolver(normalizeConfig({}), {
    env: { DSH_HOME: home, MCP_CLIENT_TOKEN: 'shared-token' },
  });
  assert.equal((await resolve())?.platformUserId, '12345');
});

test('登录身份：运行期写进 .env 的客户端 Token 也会被读到', async () => {
  const home = await homeWithIdentity({ salary_id: '61979' });
  await writeFile(
    join(home, '.env'),
    ['# 本地部署配置', 'CRM_MCP_CLIENT_TOKEN="from-dotenv"', '', 'DIFY_BASE_URL=https://dify.example.com'].join('\n'),
    'utf8',
  );
  const resolve = createInternalCredentialResolver(normalizeConfig({}), { env: { DSH_HOME: home } });
  assert.deepEqual(await resolve(), {
    mcpClientToken: 'from-dotenv',
    platformUserId: '61979',
    source: 'env+identity',
  });
});

test('登录身份：进程环境变量优先于 .env 文件', async () => {
  const home = await homeWithIdentity({ salary_id: '61979' });
  await writeFile(join(home, '.env'), 'CRM_MCP_CLIENT_TOKEN=from-dotenv\n', 'utf8');
  const resolve = createInternalCredentialResolver(normalizeConfig({}), {
    env: { DSH_HOME: home, CRM_MCP_CLIENT_TOKEN: 'from-process' },
  });
  assert.equal((await resolve())?.mcpClientToken, 'from-process');
});

/* ── DSH-02：认证 ≠ 写授权 ─────────────────────────────────────── */

/**
 * 只有平台用户档案、没有 Salesforce 账号的人（`crmUsername = null`）。
 *
 * DSH-02 把「能调用接口」放宽到档案之后，这类账号是合法调用者：
 * 可以安装 `ALL` 场景、可以进入场景，但不能管理标准场景，也看不到白名单。
 * 插件侧不能把 `crmUsername` 当身份载体，更不能要求它非空才允许安装。
 */
test('只读用户：crmUsername 为 null 也能安装 ALL 场景，且不出现管理入口', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'crmw-readonly-'));
  const store = createStateStore({ dataDir });
  await store.ready();

  const auth = {
    authenticated: true,
    platformUserId: 'P1001',
    crmUsername: null,
    canManageStandardScenario: false,
    businessUnitApi: null,
    businessUnitLabel: null,
  };
  const remote = {
    scenarioId: 'account_review',
    title: '客户年度回顾',
    description: '按客户汇总年度机会与交付情况。',
    category: '客户经营',
    businessSystem: 'CRM',
    status: 'PUBLISHED',
    version: '1.0.0',
    revision: 1,
    scopeMode: 'ALL',
    businessUnitApis: [],
    allowedPlatformUserIds: [],
    scenarioPayload: { pinnedSkills: [], inputDraft: '请回顾 {{accountName}} 的年度情况' },
    presetAttachments: [],
  };
  const registry = {
    apiBaseUrl: DEFAULT_MCP_API_BASE_URL,
    configured: () => true,
    getAuth: () => ({ ...auth }),
    async getPermission() {
      return { ok: true, auth: { ...auth } };
    },
    async listScenarios() {
      return { ok: true, auth: { ...auth }, scenarios: [remote], deletedScenarioIds: [] };
    },
    async listBusinessUnits() {
      return { ok: true, auth: { ...auth }, businessUnits: [] };
    },
    async listPlatformUsers() {
      // 非管理者：服务端 403（人员名册不该对普通用户开放）。
      return {
        ok: false,
        status: 403,
        code: 'DSH_SCENARIO_PERMISSION_DENIED',
        message: 'not permitted',
        platformUsers: [],
      };
    },
  };
  const api = createApi({
    store,
    config: { apiBaseUrl: DEFAULT_MCP_API_BASE_URL, authMode: 'buntu', maxScenarioCards: 200 },
    registry,
    getSkills: () => ({ list: async () => [], get: async () => undefined }),
    getCurrentUser: async () => '本机用户',
  });

  const installed = await api.installCompanyScenario({ scenarioId: 'account_review' });
  assert.equal(installed.ok, true, JSON.stringify(installed));
  assert.equal(store.findScenario('account_review').sourceType, 'COMPANY_STANDARD');

  const boot = await api.bootstrap({});
  assert.equal(boot.auth.authenticated, true);
  assert.equal(boot.auth.crmUsername, null, '没有 CRM 账号是正常状态，不是缺字段');
  assert.equal(boot.config.canManageStandardScenario, false, '管理入口不能出现');
  assert.equal(boot.auth.businessUnitApi, null);

  const lookup = await api.searchPlatformUsers({ query: '张' });
  assert.equal(lookup.ok, false);
  assert.equal(lookup.code, 'DSH_SCENARIO_PERMISSION_DENIED');
  assert.deepEqual(lookup.platformUsers, []);
});
