import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createApi } from '../lib/core/api.js';
import { createAssetStore } from '../lib/core/assets.js';
import { createStateStore } from '../lib/core/state.js';
import { registerScenarioTools } from '../lib/tools.js';

const draft = {
  scenarioId: 'crm_visit',
  title: '客户拜访纪要',
  description: '把一次客户拜访整理成可归档的纪要，并提示下一步跟进动作。',
  icon: 'users',
  businessSystem: 'CRM',
  category: '客户管理',
  slashCommand: '/visit-note',
  enabled: true,
  pinnedSkills: ['crm-core'],
  prePinnedContext: { allowAttachments: true },
  inputDraft: '请提供客户名称、拜访时间、参与人和关键结论。',
};

const skillRows = [
  { name: 'crm-core', description: 'CRM 通用运行指导', source: 'builtin' },
];

function fakeSkills() {
  return {
    async list() {
      return skillRows;
    },
    async get(name) {
      const row = skillRows.find((item) => item.name === name);
      return row === undefined ? undefined : { ...row, content: `BODY-OF-${name}` };
    },
  };
}

function fakeTools() {
  const definitions = new Map();
  return {
    definitions,
    register(definition) {
      definitions.set(definition.name, definition);
      return () => definitions.delete(definition.name);
    },
  };
}

async function boot() {
  const dataDir = await mkdtemp(join(tmpdir(), 'crm-workspace-tools-'));
  const store = createStateStore({ dataDir });
  await store.ready();
  const assets = createAssetStore({ dir: join(dataDir, 'attachments') });
  const config = {
    dataDir,
    apiBaseUrl: 'http://127.0.0.1:1',
    authMode: 'buntu',
    maxScenarioCards: 200,
    skillCatalogDir: join(dataDir, 'skills'),
    injectSkillDescriptions: false,
    skillRoutePrefill: true,
  };
  const api = createApi({
    store,
    config,
    logger: { info() {}, warn() {}, error() {} },
    getSkills: () => fakeSkills(),
    assets,
    getCurrentUser: async () => ({ platformUserId: 'user-1', displayName: '测试用户' }),
    getAuthToken: async () => '',
    getInternalCredential: async () => null,
  });
  const tools = fakeTools();
  const dispose = registerScenarioTools(tools, {
    api,
    config,
    logger: { info() {}, warn() {}, error() {} },
  });
  return { dataDir, store, assets, api, config, tools, dispose };
}

function tool(tools, name) {
  const definition = tools.definitions.get(name);
  assert.ok(definition, `应注册 ${name}`);
  return definition;
}

async function validate(tools, payload, exec = { agent: { id: 'session-1' } }) {
  return tool(tools, 'scenario_validate').execute(payload, exec);
}

test('capabilities 声明只允许本地场景与字段限制', async () => {
  const { tools, dispose } = await boot();
  try {
    const result = await tool(tools, 'scenario_capabilities').execute({}, {});
    assert.equal(result.ok, true);
    assert.equal(result.policy.localOnly, true);
    assert.equal(result.policy.standardScenario, 'admin-panel-only');
    assert.equal(result.policy.requiresExplicitConfirmation, true);
    assert.equal(result.limits.maxScenarioCards, 200);
    assert.equal(result.limits.presetAttachments, 20);
    assert.ok(result.taxonomy.icons.length > 0);
  } finally {
    dispose();
  }
});

test('validate 只校验不落盘，并返回一次性确认令牌', async () => {
  const { store, tools, dispose } = await boot();
  try {
    const result = await validate(tools, { draft });
    assert.equal(result.ok, true);
    assert.ok(typeof result.confirmationToken === 'string' && result.confirmationToken.length > 20);
    assert.equal(result.draft.sourceType, 'LOCAL_CUSTOM');
    assert.equal(result.draft.isStandardPublished, false);
    assert.equal(result.skillTokens, '/crm-core');
    assert.equal(result.localOnly, true);
    assert.equal(result.standardScenario, false);
    assert.equal(store.scenarios().length, 0, 'validate 不能写入存档');
  } finally {
    dispose();
  }
});

test('validate 的展示文本包含一次性确认令牌', async () => {
  const { tools, dispose } = await boot();
  try {
    const result = await validate(tools, { draft });
    const rendered = tool(tools, 'scenario_validate')
      .output.render({ draft }, result)
      .map((block) => block.text ?? '')
      .join('\n');
    assert.ok(rendered.includes(result.confirmationToken), '模型必须能从工具输出中拿到确认令牌');
  } finally {
    dispose();
  }
});

test('未确认时拒绝创建，令牌仍可继续使用', async () => {
  const { tools, dispose } = await boot();
  try {
    const planned = await validate(tools, { draft });
    const denied = await tool(tools, 'scenario_create').execute(
      { confirmationToken: planned.confirmationToken, confirmed: false },
      { agent: { id: 'session-1' } },
    );
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'CONFIRMATION_REQUIRED');

    const created = await tool(tools, 'scenario_create').execute(
      { confirmationToken: planned.confirmationToken, confirmed: true },
      { agent: { id: 'session-1' } },
    );
    assert.equal(created.ok, true);
  } finally {
    dispose();
  }
});

test('确认后创建本地场景，令牌只能使用一次', async () => {
  const { store, tools, dispose } = await boot();
  try {
    const planned = await validate(tools, { draft });
    const created = await tool(tools, 'scenario_create').execute(
      { confirmationToken: planned.confirmationToken, confirmed: true },
      { agent: { id: 'session-1' } },
    );
    assert.equal(created.ok, true);
    assert.equal(created.card.scenarioId, 'crm_visit');
    assert.equal(created.card.sourceType, 'LOCAL_CUSTOM');
    assert.equal(created.card.isStandardPublished, false);
    assert.equal(created.card.readonlyForNormalUser, false);
    assert.equal(store.scenarios().length, 1);

    const reused = await tool(tools, 'scenario_create').execute(
      { confirmationToken: planned.confirmationToken, confirmed: true },
      { agent: { id: 'session-1' } },
    );
    assert.equal(reused.ok, false);
    assert.equal(reused.code, 'TOKEN_UNKNOWN');
  } finally {
    dispose();
  }
});

test('伪造标准场景字段会被剥离，管理员也不能通过工具发布标准', async () => {
  const { store, tools, dispose } = await boot();
  try {
    const result = await validate(tools, {
      draft: {
        ...draft,
        sourceType: 'COMPANY_STANDARD',
        isStandardPublished: true,
        readonlyForNormalUser: true,
        originScenarioId: 'remote-standard',
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.draft.sourceType, 'LOCAL_CUSTOM');
    assert.equal(result.draft.isStandardPublished, false);
    assert.equal(result.draft.readonlyForNormalUser, false);
    assert.equal(result.draft.originScenarioId, '');

    const created = await tool(tools, 'scenario_create').execute(
      { confirmationToken: result.confirmationToken, confirmed: true },
      { agent: { id: 'session-1' } },
    );
    assert.equal(created.ok, true);
    assert.equal(created.card.sourceType, 'LOCAL_CUSTOM');
    assert.equal(created.card.isStandardPublished, false);
    assert.equal(store.scenarios()[0].isStandardPublished, false);
  } finally {
    dispose();
  }
});

test('预设附件在确认前只检查、不写盘；创建时才复制进附件目录', async () => {
  const { dataDir, store, tools, dispose } = await boot();
  try {
    const template = join(dataDir, '拜访模板.txt');
    await writeFile(template, '模板内容', 'utf8');
    const withAttachment = {
      ...draft,
      presetAttachments: [{ sourcePath: template, fileName: '拜访模板.txt' }],
    };

    const planned = await validate(tools, { draft: withAttachment });
    assert.equal(planned.ok, true);
    assert.equal(planned.attachments.length, 1);
    assert.equal(planned.attachments[0].fileName, '拜访模板.txt');
    assert.equal(planned.attachments[0].sourcePath, undefined, '预览不暴露本地源码路径');
    assert.deepEqual(await readdir(join(dataDir, 'attachments')).catch(() => []), []);

    const created = await tool(tools, 'scenario_create').execute(
      { confirmationToken: planned.confirmationToken, confirmed: true },
      { agent: { id: 'session-1' } },
    );
    assert.equal(created.ok, true);
    assert.equal(created.card.presetAttachments.length, 1);
    assert.equal(store.scenarios()[0].presetAttachments.length, 1);
    const files = await readdir(join(dataDir, 'attachments'));
    assert.equal(files.length, 1);
  } finally {
    dispose();
  }
});

test('缺少或错误的附件路径在 validate 阶段就被拒绝', async () => {
  const { tools, dispose } = await boot();
  try {
    const missing = await validate(tools, {
      draft: { ...draft, presetAttachments: [{ sourcePath: 'D:\\does-not-exist\\模板.docx' }] },
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'ATTACHMENT_NOT_FOUND');

    const noSource = await validate(tools, {
      draft: { ...draft, presetAttachments: [{ fileName: '模板.docx' }] },
    });
    assert.equal(noSource.ok, false);
    assert.equal(noSource.code, 'INVALID_ATTACHMENT');
  } finally {
    dispose();
  }
});

test('保留指令与不存在的 Skill 在草案里被明确处理', async () => {
  const { tools, dispose } = await boot();
  try {
    const reserved = await validate(tools, { draft: { ...draft, slashCommand: '/crm' } });
    assert.equal(reserved.ok, false);
    assert.ok(reserved.errors.some((error) => error.field === 'slashCommand'));

    const unknown = await validate(tools, { draft: { ...draft, pinnedSkills: ['not-a-real-skill'] } });
    assert.equal(unknown.ok, true);
    assert.equal(unknown.skills[0].missing, true);
    assert.ok(unknown.warnings.some((warning) => warning.message.includes('not-a-real-skill')));
  } finally {
    dispose();
  }
});

test('scenario_list 能列出已创建场景并按关键词过滤', async () => {
  const { tools, dispose } = await boot();
  try {
    const planned = await validate(tools, { draft });
    await tool(tools, 'scenario_create').execute(
      { confirmationToken: planned.confirmationToken, confirmed: true },
      { agent: { id: 'session-1' } },
    );
    const listed = await tool(tools, 'scenario_list').execute({ query: '拜访' }, {});
    assert.equal(listed.ok, true);
    assert.equal(listed.total, 1);
    assert.equal(listed.scenarios[0].scenarioId, 'crm_visit');
    assert.equal(listed.scenarios[0].sourceType, 'LOCAL_CUSTOM');

    const empty = await tool(tools, 'scenario_list').execute({ query: '不存在' }, {});
    assert.equal(empty.total, 0);
  } finally {
    dispose();
  }
});

test('scenario_skills 支持搜索与按名字校验', async () => {
  const { tools, dispose } = await boot();
  try {
    const search = await tool(tools, 'scenario_skills').execute({ query: 'crm' }, {});
    assert.equal(search.ok, true);
    assert.equal(search.mode, 'search');
    assert.ok(search.skills.some((item) => item.name === 'crm-core'));

    const check = await tool(tools, 'scenario_skills').execute(
      { names: ['crm-core', 'not-a-real-skill'] },
      {},
    );
    assert.equal(check.ok, true);
    assert.equal(check.mode, 'check');
    assert.deepEqual(check.missing, ['not-a-real-skill']);
    assert.deepEqual(check.skillTokens, '/crm-core');
  } finally {
    dispose();
  }
});

test('令牌与会话绑定：换一个会话不能创建', async () => {
  const { store, tools, dispose } = await boot();
  try {
    const planned = await validate(tools, { draft });
    const mismatch = await tool(tools, 'scenario_create').execute(
      { confirmationToken: planned.confirmationToken, confirmed: true },
      { agent: { id: 'session-2' } },
    );
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'TOKEN_SESSION_MISMATCH');
    assert.equal(store.scenarios().length, 0);
  } finally {
    dispose();
  }
});

test('确认后附件变化会拒绝创建，且不遗留已复制文件', async () => {
  const { dataDir, store, tools, dispose } = await boot();
  try {
    const template = join(dataDir, '会变.txt');
    await writeFile(template, '第一版', 'utf8');
    const planned = await validate(tools, {
      draft: { ...draft, presetAttachments: [{ sourcePath: template }] },
    });
    assert.equal(planned.ok, true);

    await writeFile(template, '第二版', 'utf8');
    const stale = await tool(tools, 'scenario_create').execute(
      { confirmationToken: planned.confirmationToken, confirmed: true },
      { agent: { id: 'session-1' } },
    );
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'TOKEN_STALE');
    assert.equal(store.scenarios().length, 0);
    assert.deepEqual(await readdir(join(dataDir, 'attachments')).catch(() => []), []);
  } finally {
    dispose();
  }
});

test('保存失败会回滚已复制的附件', async () => {
  const { dataDir, config, tools, dispose } = await boot();
  try {
    const template = join(dataDir, '模板.txt');
    await writeFile(template, '内容', 'utf8');
    const planned = await validate(tools, {
      draft: { ...draft, presetAttachments: [{ sourcePath: template }] },
    });
    assert.equal(planned.ok, true);

    // validate 之后把上限降到 0：create 的落盘校验失败，已复制的附件必须回滚。
    config.maxScenarioCards = 0;

    const failed = await tool(tools, 'scenario_create').execute(
      { confirmationToken: planned.confirmationToken, confirmed: true },
      { agent: { id: 'session-1' } },
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'SAVE_FAILED');
    assert.deepEqual(await readdir(join(dataDir, 'attachments')).catch(() => []), []);
  } finally {
    dispose();
  }
});

test('缺少 confirmationToken 或令牌时返回明确错误', async () => {
  const { tools, dispose } = await boot();
  try {
    const empty = await tool(tools, 'scenario_create').execute({ confirmed: true }, {});
    assert.equal(empty.ok, false);
    assert.equal(empty.code, 'INVALID_ARGUMENT');

    const unknown = await tool(tools, 'scenario_create').execute(
      { confirmationToken: 'not-a-token', confirmed: true },
      {},
    );
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'TOKEN_UNKNOWN');
  } finally {
    dispose();
  }
});

test('disposer 可重复调用，注销后不再保留定义', async () => {
  const { tools, dispose } = await boot();
  assert.equal(tools.definitions.size, 5);
  dispose();
  dispose();
  assert.equal(tools.definitions.size, 0);
});
