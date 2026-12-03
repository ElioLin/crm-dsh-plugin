/**
 * 模型工具：创建「场景工作台」的本地场景卡片。
 *
 * 这些工具只负责三件事：
 *   1. 让模型看见当前插件能做什么、本地有哪些 Skill 和已有场景；
 *   2. 校验一份草案（不落盘），并签发一次性确认令牌；
 *   3. 在用户明确确认后，把草案和附件真正写入本地存档。
 *
 * 标准场景、只读标记、发布元数据在 API 层被强制剥离。模型工具没有
 * 任何路径可以把一张卡片创建成公司标准场景。
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, resolve } from 'node:path';

import {
  BUSINESS_SYSTEMS,
  DEFAULT_ICON,
  ICON_CATALOG,
  LIMITS,
  PLUGIN_ID,
  PLUGIN_VERSION,
  PRESET_ATTACHMENT_ROLE,
  SCENARIO_CATEGORIES,
  SCENARIO_SOURCE_TYPES,
} from './core/constants.js';

const TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_TOKENS = 100;

const MIME_BY_EXT = new Map([
  ['.pdf', 'application/pdf'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.csv', 'text/csv'],
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.json', 'application/json'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
]);

const TOOL_NAMES = [
  'scenario_capabilities',
  'scenario_list',
  'scenario_skills',
  'scenario_validate',
  'scenario_create',
];

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function contentBlock(value) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const clipped = [...raw].length > 12000 ? `${[...raw].slice(0, 12000).join('')}\n…（已截断）` : raw;
  return [{ type: 'text', text: clipped }];
}

function failure(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function guessMimeType(fileName) {
  return MIME_BY_EXT.get(extname(fileName).toLowerCase()) ?? 'application/octet-stream';
}

async function inspectAttachmentSource(sourcePath, options = {}) {
  const raw = text(sourcePath);
  if (raw === '') return failure('INVALID_ATTACHMENT', '预设附件缺少 sourcePath（本地文件路径）');

  const cwd = text(options.cwd);
  const absolute = isAbsolute(raw) ? raw : resolve(cwd === '' ? process.cwd() : cwd, raw);

  let stats;
  try {
    stats = await stat(absolute);
  } catch (error) {
    return failure(
      'ATTACHMENT_NOT_FOUND',
      `找不到预设附件：${absolute}（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
  if (!stats.isFile()) {
    return failure('ATTACHMENT_NOT_FILE', `预设附件不是文件：${absolute}`);
  }
  if (stats.size <= 0) {
    return failure('ATTACHMENT_EMPTY', `预设附件是空文件：${absolute}`);
  }
  if (stats.size > LIMITS.fileSize) {
    return failure(
      'ATTACHMENT_TOO_LARGE',
      `预设附件超过 ${Math.round(LIMITS.fileSize / (1024 * 1024))}MiB：${absolute}`,
    );
  }

  const fileName = text(options.fileName) || basename(absolute);
  if (fileName === '' || fileName.length > LIMITS.fileName || /[\\/]/.test(fileName)) {
    return failure('INVALID_ATTACHMENT_NAME', '预设附件文件名不合法（不能包含路径分隔符，且不能超过 200 字符）');
  }

  let buffer;
  try {
    buffer = await readFile(absolute);
  } catch (error) {
    return failure(
      'ATTACHMENT_READ_FAILED',
      `读取预设附件失败：${absolute}（${error instanceof Error ? error.message : String(error)}）`,
    );
  }

  return {
    ok: true,
    sourcePath: absolute,
    fileName,
    mimeType: text(options.mimeType) || guessMimeType(fileName),
    fileSize: buffer.byteLength,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    buffer,
  };
}

async function inspectPlannedAttachments(draft, cwd) {
  const raw = Array.isArray(draft?.presetAttachments) ? draft.presetAttachments : [];
  if (raw.length > LIMITS.presetAttachments) {
    return failure('TOO_MANY_ATTACHMENTS', `预设附件最多 ${LIMITS.presetAttachments} 个`);
  }

  const rows = [];
  for (const [index, item] of raw.entries()) {
    if (!isPlainObject(item)) {
      return failure('INVALID_ATTACHMENT', `第 ${index + 1} 个预设附件不是对象`);
    }
    if (text(item.sourcePath) === '') {
      return failure(
        'INVALID_ATTACHMENT',
        `第 ${index + 1} 个预设附件缺少 sourcePath；请把本地模板路径放进 sourcePath，不要只给文件名`,
      );
    }
    const inspected = await inspectAttachmentSource(item.sourcePath, {
      cwd,
      fileName: item.fileName,
      mimeType: item.mimeType,
    });
    if (inspected.ok !== true) return inspected;
    const { buffer, ...row } = inspected;
    rows.push({ ...row, role: PRESET_ATTACHMENT_ROLE });
  }
  return { ok: true, rows };
}

function prunePending(pending, now = Date.now()) {
  for (const [token, record] of pending) {
    if (record.expiresAt <= now) pending.delete(token);
  }
  while (pending.size > MAX_PENDING_TOKENS) {
    const oldest = pending.keys().next().value;
    if (oldest === undefined) break;
    pending.delete(oldest);
  }
}

function renderValidation(value) {
  if (value?.ok === false) {
    const errors = Array.isArray(value.errors) ? value.errors : [];
    const lines = errors.map((error) => `- ${error.field || '配置'}：${error.message}`);
    return contentBlock(
      [`场景草案校验未通过（尚未创建）：`, ...(lines.length > 0 ? lines : [`- ${value.message ?? '未知错误'}`])].join('\n'),
    );
  }
  const card = value?.draft ?? {};
  const skills = Array.isArray(value?.skills) ? value.skills : [];
  const attachments = Array.isArray(value?.attachments) ? value.attachments : [];
  const warnings = Array.isArray(value?.warnings) ? value.warnings : [];
  return contentBlock(
    [
      '场景草案校验通过（尚未创建）。',
      `标题：${card.title ?? ''}`,
      `场景编码：${card.scenarioId ?? ''}`,
      `快捷指令：${card.slashCommand ?? ''}`,
      `业务系统：${card.businessSystem ?? ''}`,
      `技能栈：${skills.length > 0 ? skills.map((item) => `${item.name}${item.missing ? '（缺失）' : item.route === 'ok' ? '' : `（${item.route}）`}`).join(' → ') : '未绑定'}`,
      `预设附件：${attachments.length > 0 ? attachments.map((item) => item.fileName).join('、') : '无'}`,
      `范围：仅本地场景，不发布为标准场景`,
      ...(warnings.length > 0 ? ['警告：', ...warnings.map((item) => `- ${item.field || '配置'}：${item.message}`)] : []),
      '',
      `确认令牌：${value.confirmationToken ?? ''}`,
      '确认创建请调用 scenario_create，并传入 confirmationToken 与 confirmed=true。',
    ].join('\n'),
  );
}

function renderCreated(value) {
  if (value?.ok === false) {
    return contentBlock(`场景未创建：${value.message ?? value.code ?? '未知错误'}`);
  }
  const card = value?.card ?? {};
  return contentBlock(
    [
      '场景已创建为本地场景（未设为标准场景）。',
      `标题：${card.title ?? ''}`,
      `场景编码：${card.scenarioId ?? ''}`,
      `快捷指令：${card.slashCommand ?? ''}`,
      `业务系统：${card.businessSystem ?? ''}`,
      `技能栈：${Array.isArray(card.pinnedSkills) && card.pinnedSkills.length > 0 ? card.pinnedSkills.join(' → ') : '未绑定'}`,
      `预设附件：${Array.isArray(card.presetAttachments) && card.presetAttachments.length > 0 ? card.presetAttachments.map((item) => item.fileName).join('、') : '无'}`,
      '用户可在「场景工作台」中查看、编辑或进入该场景；如需设为标准场景，由管理员在面板中勾选。',
    ].join('\n'),
  );
}

function definitions(api, config, logger) {
  const pending = new Map();

  const capabilities = {
    name: 'scenario_capabilities',
    description:
      '读取「场景工作台」创建场景所需的能力边界：字段限制、图标/业务系统候选、只允许创建本地场景的规则、当前场景数量。创建场景前先调用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => contentBlock(value) },
    async execute() {
      const listed = await api.listLocalScenarios({ includeDisabled: true });
      return {
        ok: true,
        plugin: { id: PLUGIN_ID, version: PLUGIN_VERSION },
        policy: {
          localOnly: true,
          standardScenario: 'admin-panel-only',
          requiresExplicitConfirmation: true,
          createIsOneTime: true,
          toolNames: TOOL_NAMES,
        },
        limits: LIMITS,
        taxonomy: {
          icons: ICON_CATALOG,
          defaultIcon: DEFAULT_ICON,
          businessSystems: BUSINESS_SYSTEMS,
          categories: SCENARIO_CATEGORIES,
          sourceType: SCENARIO_SOURCE_TYPES.LOCAL,
          presetAttachmentRole: PRESET_ATTACHMENT_ROLE,
        },
        counts: {
          scenarios: listed.ok === true ? listed.total : 0,
          maxScenarios: config.maxScenarioCards,
        },
      };
    },
  };

  const list = {
    name: 'scenario_list',
    description: '列出当前工作台已有的本地场景卡片（可按关键词过滤）。用于避免重复创建、复用已有场景，或回答用户“我有哪些场景”。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选：按标题、介绍、编码、业务系统或分类模糊过滤' },
        includeDisabled: { type: 'boolean', description: '是否包含已停用的场景，默认 false' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => contentBlock(value) },
    async execute(args = {}) {
      return api.listLocalScenarios({
        query: typeof args.query === 'string' ? args.query : '',
        includeDisabled: args.includeDisabled === true,
      });
    },
  };

  const skills = {
    name: 'scenario_skills',
    description:
      '搜索本地可绑定的 Skill，或校验一组 Skill 名能否被 /技能名 路由。创建场景前用它确认 pinnedSkills 真实存在、可路由，不要凭记忆编造。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词；省略时列出本地 Skill' },
        names: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：要校验的 Skill 名列表（最多 40 个）',
        },
        cwd: { type: 'string', description: '可选：按该工作目录的技能分层视图校验' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => contentBlock(value) },
    async execute(args = {}) {
      const cwd = text(args.cwd);
      const names = Array.isArray(args.names)
        ? [...new Set(args.names.map((item) => text(item)).filter((item) => item !== ''))]
        : [];
      if (names.length > LIMITS.pinnedSkills) {
        return failure('TOO_MANY_SKILLS', `一次最多校验 ${LIMITS.pinnedSkills} 个 Skill`);
      }
      if (names.length > 0) {
        const checked = await api.checkSkills({ names, cwd: cwd || undefined });
        return { ...checked, mode: 'check', limit: LIMITS.pinnedSkills };
      }
      const searched = await api.listSkills({ query: typeof args.query === 'string' ? args.query : '', cwd: cwd || undefined });
      if (searched.ok === false) return searched;
      const rows = Array.isArray(searched.skills) ? searched.skills : [];
      return {
        ok: true,
        mode: 'search',
        skills: rows.slice(0, 50).map((row) => ({
          name: row.name,
          description: row.description,
          whenToUse: row.whenToUse,
          source: row.source,
          origin: row.origin,
          modelInvocable: row.modelInvocable,
          invocation: row.invocation,
        })),
        total: rows.length,
        truncated: rows.length > 50,
        directory: searched.directory,
      };
    },
  };

  const validate = {
    name: 'scenario_validate',
    description:
      '校验一份只允许本地创建的场景草案，不落盘。返回 confirmationToken；只有用户明确确认后才能把它交给 scenario_create。会强制剥离标准场景相关字段。',
    parameters: {
      type: 'object',
      properties: {
        draft: {
          type: 'object',
          description:
            '场景草案。必填 title/businessSystem/slashCommand/inputDraft；可选 description/icon/category/enabled/pinnedSkills/版本；presetAttachments 每项用 sourcePath 指向本地模板。',
          additionalProperties: true,
        },
        cwd: { type: 'string', description: '可选：解析相对附件路径与技能分层视图的工作目录' },
      },
      required: ['draft'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => renderValidation(value) },
    async execute(args = {}, exec) {
      if (!isPlainObject(args.draft)) {
        return failure('INVALID_ARGUMENT', 'draft 必须是一个场景对象');
      }
      const cwd = text(args.cwd);
      const planned = await inspectPlannedAttachments(args.draft, cwd);
      if (planned.ok !== true) return planned;

      const validated = await api.validateLocalDraft({
        draft: args.draft,
        cwd: cwd || undefined,
        plannedAttachments: planned.rows.map(({ sourcePath, ...row }) => row),
      });
      if (validated.ok !== true) return validated;

      prunePending(pending);
      const token = randomBytes(24).toString('base64url');
      const expiresAt = Date.now() + TOKEN_TTL_MS;
      pending.set(token, {
        sessionId: text(exec?.agent?.id),
        cwd,
        draft: validated.draft,
        planned: planned.rows,
        expiresAt,
        inUse: false,
      });

      if (logger && typeof logger.info === 'function') {
        logger.info(`[crm-workspace] 创建场景草案已校验：${validated.draft.scenarioId}（待用户确认）`);
      }

      return {
        ok: true,
        confirmationToken: token,
        expiresAt: new Date(expiresAt).toISOString(),
        localOnly: true,
        standardScenario: false,
        draft: validated.draft,
        skills: validated.skills,
        skillTokens: validated.skillTokens,
        attachments: validated.attachments,
        warnings: validated.warnings,
        preview: validated.preview,
      };
    },
  };

  const create = {
    name: 'scenario_create',
    description:
      '在用户明确确认后，把 scenario_validate 校验过的草案创建为本地场景。必须传 confirmationToken 与 confirmed=true；一次令牌只能创建一次，不会覆盖已有场景，也不会发布为标准场景。',
    parameters: {
      type: 'object',
      properties: {
        confirmationToken: { type: 'string', description: 'scenario_validate 返回的一次性令牌' },
        confirmed: { type: 'boolean', description: '必须为 true，表示用户已明确同意创建' },
      },
      required: ['confirmationToken', 'confirmed'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => renderCreated(value) },
    async execute(args = {}, exec) {
      if (args.confirmed !== true) {
        return failure('CONFIRMATION_REQUIRED', '用户尚未明确确认创建；请先展示草案并取得确认，再传 confirmed=true');
      }
      const token = text(args.confirmationToken);
      if (token === '') return failure('INVALID_ARGUMENT', '缺少 confirmationToken');

      prunePending(pending);
      const record = pending.get(token);
      if (record === undefined) {
        return failure('TOKEN_UNKNOWN', '确认令牌不存在或已使用；请重新调用 scenario_validate 生成新的草案');
      }
      if (record.expiresAt <= Date.now()) {
        pending.delete(token);
        return failure('TOKEN_EXPIRED', '确认令牌已过期；请重新调用 scenario_validate');
      }
      if (record.inUse === true) {
        return failure('TOKEN_IN_USE', '该确认令牌正在创建中，请勿重复提交');
      }
      const sessionId = text(exec?.agent?.id);
      if (record.sessionId !== '' && sessionId !== '' && record.sessionId !== sessionId) {
        return failure('TOKEN_SESSION_MISMATCH', '确认令牌属于另一个会话；请在该会话内重新校验');
      }

      record.inUse = true;
      const staged = [];
      try {
        for (const item of record.planned) {
          const inspected = await inspectAttachmentSource(item.sourcePath, {
            cwd: record.cwd,
            fileName: item.fileName,
            mimeType: item.mimeType,
          });
          if (inspected.ok !== true) {
            await cleanupStaged(staged);
            return inspected;
          }
          if (inspected.sha256 !== item.sha256) {
            await cleanupStaged(staged);
            return failure('TOKEN_STALE', `预设附件在确认后发生变化：${item.fileName}；请重新校验并确认`);
          }
          const saved = await api.saveAttachment({
            fileName: inspected.fileName,
            mimeType: inspected.mimeType,
            dataBase64: inspected.buffer.toString('base64'),
          });
          if (saved.ok !== true) {
            await cleanupStaged(staged);
            return failure('ATTACHMENT_SAVE_FAILED', saved.message ?? '预设附件保存失败');
          }
          staged.push(saved.attachment);
        }

        const draft = {
          ...record.draft,
          presetAttachments: staged.map((item) => ({
            attachmentId: item.attachmentId,
            fileName: item.fileName,
            mimeType: item.mimeType,
            fileSize: item.fileSize,
            sha256: item.sha256,
            role: item.role ?? PRESET_ATTACHMENT_ROLE,
            localPathOrUrl: item.localPathOrUrl,
          })),
        };
        const created = await api.createLocalScenario({ draft });
        if (created.ok !== true) {
          await cleanupStaged(staged);
          return failure('SAVE_FAILED', created.message ?? '场景保存失败', {
            errors: created.errors,
            warnings: created.warnings,
          });
        }

        pending.delete(token);
        return {
          ok: true,
          card: created.card,
          warnings: created.warnings,
          localOnly: true,
          standardScenario: false,
          message: '已创建为本地场景；未设为标准场景，管理员可在面板中另行勾选',
        };
      } catch (error) {
        await cleanupStaged(staged);
        return failure('CREATE_FAILED', error instanceof Error ? error.message : String(error));
      } finally {
        if (record.inUse === true && pending.get(token) === record) record.inUse = false;
      }
    },
  };

  async function cleanupStaged(staged) {
    for (const item of staged) {
      if (text(item?.localPathOrUrl) === '') continue;
      await api.removeAttachment({ localPathOrUrl: item.localPathOrUrl }).catch(() => undefined);
    }
  }

  return [capabilities, list, skills, validate, create];
}

/**
 * 注册 5 个模型工具。返回 disposer，交给 ctx.effect 管理生命周期。
 *
 * @param {object} tools Cordis `tools` 服务
 * @param {{api: object, config: object, logger?: object}} deps
 */
export function registerScenarioTools(tools, { api, config, logger } = {}) {
  if (tools === undefined || tools === null || typeof tools.register !== 'function') {
    throw new TypeError('registerScenarioTools 需要 Cordis tools 服务');
  }
  if (api === undefined || api === null) {
    throw new TypeError('registerScenarioTools 需要场景 API');
  }
  const disposers = [];
  for (const definition of definitions(api, config, logger)) {
    try {
      disposers.push(tools.register(definition));
    } catch (error) {
      // 工具名可能与其他插件冲突。注册失败只影响这一个工具，
      // 不应该让整个「场景工作台」插件起不来。
      if (logger && typeof logger.warn === 'function') {
        logger.warn(
          `[crm-workspace] 注册工具 ${definition.name} 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // 清理阶段不掩盖主要错误。
      }
    }
  };
}
