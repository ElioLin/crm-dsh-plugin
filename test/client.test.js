/**
 * 客户端纯逻辑单测。
 *
 * lib/client.js 是「classic script + window.__ModuleLoader__」形态，不能在 Node 里
 * 直接 import。这里用 node:vm 提供最小的 window/React 桩，取出文件末尾导出的
 * `__pure`，只验证不依赖浏览器与宿主的那部分逻辑（预填文本、退出时是否清空）。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const SOURCE_URL = new URL('../lib/client.js', import.meta.url);

/** 最小 React 桩：只够文件顶层定义组件（不渲染）。 */
function reactStub() {
  class Component {
    constructor(props) {
      this.props = props;
      this.state = {};
    }

    setState(next) {
      this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state) : next) };
    }
  }
  return {
    Component,
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: (fn) => fn,
    useEffect: () => undefined,
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useState: (value) => [typeof value === 'function' ? value() : value, () => undefined],
  };
}

async function loadPure() {
  const source = await readFile(SOURCE_URL, 'utf8');
  let exported;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (definition) => {
          exported = definition.factory((name) => {
            if (name === 'react') return reactStub();
            throw new Error(`unexpected require: ${name}`);
          });
        },
      },
    },
    document: { addEventListener: () => undefined, removeEventListener: () => undefined },
    console,
    fetch: () => Promise.reject(new Error('no network in unit test')),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
  };
  vm.runInNewContext(source, vm.createContext(sandbox), { filename: 'lib/client.js' });
  assert.ok(exported !== undefined, 'client.js 没有通过 window.__ModuleLoader__.load 导出');
  assert.ok(exported.__pure !== undefined, 'client.js 没有导出 __pure');
  return exported.__pure;
}

test('场景栈去重键：同一套场景稳定，换场景或改版本就换键', async () => {
  const pure = await loadPure();
  const one = [{ scenarioId: 'crm_a', version: '1.0.0' }];
  const two = [
    { scenarioId: 'crm_a', version: '1.0.0' },
    { scenarioId: 'crm_b', version: '2.0.0' },
  ];
  // 同一个栈必须给出同一个键：面板与场景栏靠它认出「这批附件已经挂过」。
  assert.equal(pure.scenarioSeedKey(one), pure.scenarioSeedKey([...one]));
  assert.equal(pure.scenarioSeedKey(one), 'crm_a@1.0.0');
  assert.equal(pure.scenarioSeedKey(two), 'crm_a@1.0.0+crm_b@2.0.0');
  // 顺序不同 = 技能栈顺序不同，必须换键。
  assert.notEqual(pure.scenarioSeedKey(two), pure.scenarioSeedKey([...two].reverse()));
  // 版本升级后场景内容可能变了，也应该重新挂一次附件。
  assert.notEqual(pure.scenarioSeedKey(one), pure.scenarioSeedKey([{ scenarioId: 'crm_a', version: '1.0.1' }]));
  assert.equal(pure.scenarioSeedKey([]), '');
  assert.equal(pure.scenarioSeedKey(undefined), '');
});

test('预填文本只取填写模板，绝不带 /场景标题 假指令', async () => {
  const pure = await loadPure();
  assert.equal(pure.prefillTextFor({ title: 'CRM单据新建与修改（副本）', inputDraft: '  订单号：\n客户：  ' }), '订单号：\n客户：');
  assert.equal(pure.prefillTextFor({ title: 'CRM', inputDraft: '' }), '');
  assert.equal(pure.prefillTextFor({ title: 'CRM' }), '');
  assert.equal(pure.prefillTextFor(undefined), '');
  // 关键回归：旧实现会返回 `/CRM单据新建与修改` 这样的首行。
  assert.ok(!pure.prefillTextFor({ title: 'CRM', inputDraft: '正文' }).includes('/CRM'));
});

test('只有 inputDraft 才进输入框，场景介绍不进', async () => {
  const pure = await loadPure();
  assert.equal(pure.seededDraftTextFor({ source: 'inputDraft', text: ' 订单号： ' }), '订单号：');
  assert.equal(pure.seededDraftTextFor({ source: 'description', text: '请描述你要新建的单据。' }), '');
  assert.equal(pure.seededDraftTextFor(null), '');
  assert.equal(pure.seededDraftTextFor(undefined), '');
});

test('卡片上的预填首行：取模板第一行压成单行，空模板不显示', async () => {
  const pure = await loadPure();
  assert.equal(pure.draftFirstLine(''), '');
  assert.equal(pure.draftFirstLine('   '), '');
  assert.equal(pure.draftFirstLine(undefined), '');
  assert.equal(pure.draftFirstLine('订单号：'), '订单号：');
  // 模板常常以空行开头，不能因此显示成空白。
  assert.equal(pure.draftFirstLine('\n\n订单号：   \n客户：'), '订单号：');
  // 第一行内部的连续空白压成一个空格：卡片只有一行高度，多了会被裁掉。
  assert.equal(pure.draftFirstLine('订单号：\t  ABC  \n客户：'), '订单号： ABC');
});

test('两个页签共用的搜索口径：标题、介绍、预填、业务系统、技能都能命中', async () => {
  const pure = await loadPure();
  const card = {
    title: 'CRM单据新建',
    description: '按描述补齐必填字段',
    inputDraft: '订单号：',
    businessSystem: 'CRM',
    category: '单据',
    slashCommand: '/crm-new',
    pinnedSkills: ['sf-query'],
  };
  assert.equal(
    pure.scenarioSearchText(card),
    'crm单据新建 按描述补齐必填字段 订单号： crm 单据 /crm-new sf-query',
  );
  // 缺字段时不能拼出 'undefined' 字面量（否则搜 "undef" 会命中所有空卡片）。
  assert.equal(pure.scenarioSearchText({ title: 'A' }), 'a');
  // 业务系统也进搜索：搜 tapd 能命中 TAPD 场景。
  assert.ok(pure.scenarioSearchText({ title: '需求', businessSystem: 'TAPD' }).includes('tapd'));
  assert.equal(pure.scenarioSearchText(undefined), '');
});

test('退出场景只在内容仍等于预填文本时清空输入框', async () => {
  const pure = await loadPure();
  assert.equal(pure.shouldClearSeededDraft('订单号：\n客户：', '订单号：\n客户：'), true);
  assert.equal(pure.shouldClearSeededDraft('  订单号：  ', '订单号：'), true);
  // 用户改过、删过、或本来就没有预填：一律不动用户的输入。
  assert.equal(pure.shouldClearSeededDraft('订单号：\n客户：A', '订单号：\n客户：'), false);
  assert.equal(pure.shouldClearSeededDraft('', '订单号：'), false);
  assert.equal(pure.shouldClearSeededDraft('订单号：', ''), false);
});

test('上一个场景的模板被宿主搬进新会话时，换成这次场景的模板', async () => {
  const pure = await loadPure();
  const templates = new Set(['请描述你要新建的单据。']);

  // 空输入框：正常写入。
  assert.equal(pure.seedConflict('', '订单号：', templates), 'write');
  // 内容就是这一份：不动。
  assert.equal(pure.seedConflict(' 订单号： ', '订单号：', templates), 'keep');
  // 内容是用户自己打的：绝不动（宿主把草稿搬过来这件事不能成为覆盖用户输入的理由）。
  assert.equal(pure.seedConflict('帮我建一张订单', '订单号：', templates), 'keep');
  // 内容是我们之前写进别的会话、被宿主搬过来的模板：替换掉。
  assert.equal(pure.seedConflict('请描述你要新建的单据。', '订单号：', templates), 'replace');
  // 没有模板可写：什么也不做。
  assert.equal(pure.seedConflict('', '', templates), 'skip');
  assert.equal(pure.seedConflict('随便什么', '', templates), 'skip');
  // 没有登记表时退化成保守行为。
  assert.equal(pure.seedConflict('请描述你要新建的单据。', '订单号：', undefined), 'keep');
});

test('空白会话里留着别的场景模板时，换成这次场景的模板', async () => {
  const pure = await loadPure();
  // 宿主会把草稿跟着会话搬，浏览器重开后旧模板也会留在空白会话里。
  pure.rememberScenarioTemplates([{ inputDraft: 'CRM问答助手' }, { inputDraft: '请你基于附件创建和编辑单据' }, {}]);
  // 注意：knownTemplates() 返回的是 vm 沙箱里的数组，先在本 realm 里展开再比较。
  assert.deepEqual([...pure.knownTemplates()].sort(), ['CRM问答助手', '请你基于附件创建和编辑单据'].sort());
  const templates = new Set(pure.knownTemplates());
  assert.equal(pure.seedConflict('CRM问答助手', '请你基于附件创建和编辑单据', templates), 'replace');
  // 用户自己打的字仍然不动。
  assert.equal(pure.seedConflict('帮我建一张线索', '请你基于附件创建和编辑单据', templates), 'keep');
});

/* ── 1.9.0：/技能名 预填 ─────────────────────────────────────────── */

test('预填把技能 token 放在模板前面，长得跟用户自己引用技能一样', async () => {
  const pure = await loadPure();
  // 宿主算好的 token 串在前、模板在后：手势要求 token 后面是空白或行尾，换行满足它。
  assert.equal(pure.composePrefillText('/crm-core /crm-data-analysis', '客户：'), '/crm-core /crm-data-analysis\n客户：');
  // 没有技能 / 没有模板时都不要留空行。
  assert.equal(pure.composePrefillText('', '客户：'), '客户：');
  assert.equal(pure.composePrefillText('/crm-core', ''), '/crm-core');
  assert.equal(pure.composePrefillText('', ''), '');
  assert.equal(pure.composePrefillText(undefined, undefined), '');
  // 只有 inputDraft 才进输入框；场景介绍仍然什么都不写。
  assert.equal(
    pure.seededDraftTextFor({ source: 'inputDraft', text: '客户：', skillTokens: '/crm-core' }),
    '/crm-core\n客户：',
  );
  assert.equal(pure.seededDraftTextFor({ source: 'description', text: '要做什么？', skillTokens: '/crm-core' }), '');
});

test('去掉技能 token 行之后还是同一份模板，就不重写草稿', async () => {
  const pure = await loadPure();
  assert.equal(pure.stripSkillTokens('/crm-core /x\n客户：'), '客户：');
  assert.equal(pure.stripSkillTokens('客户：'), '客户：');
  // 只认「整行都是 /kebab-case」的行：正文里的斜杠不能被吃掉。
  assert.equal(pure.stripSkillTokens('/usr/bin 与 5/8 都在正文里'), '/usr/bin 与 5/8 都在正文里');
  assert.equal(pure.stripSkillTokens('/CRM core\n客户：'), '/CRM core\n客户：');
  assert.equal(pure.stripSkillTokens(''), '');
  // 只差 token 前缀时保持原样：重写会把用户的光标位置弄丢。
  assert.equal(pure.seedConflict('/crm-core\n客户：', '客户：', new Set()), 'keep');
  assert.equal(pure.seedConflict('/crm-core\n客户：', '/crm-core\n客户：', new Set()), 'keep');
  // 配置默认开：只有显式 `false` 才退回纯模板预填。
  assert.equal(pure.skillRoutePrefillEnabled({}), true);
  assert.equal(pure.skillRoutePrefillEnabled({ skillRoutePrefill: true }), true);
  assert.equal(pure.skillRoutePrefillEnabled({ skillRoutePrefill: false }), false);
  assert.equal(pure.skillRoutePrefillEnabled(undefined), true);
});

test('被宿主搬过来的「/技能名 + 旧模板」仍然认成我们自己的模板', async () => {
  const pure = await loadPure();
  const templates = new Set(['/crm-core\n旧模板']);
  assert.equal(pure.isKnownTemplate('/crm-core\n旧模板', templates), true);
  assert.equal(pure.isKnownTemplate('用户自己打的字', templates), false);
  // 宿主把草稿搬过来时可能只留下正文（token 被去掉），也必须认得出来。
  assert.equal(pure.isKnownTemplate('旧模板', new Set(['旧模板'])), true);
  assert.equal(pure.seedConflict('/crm-core\n旧模板', '/crm-record-change\n新模板', templates), 'replace');
  assert.equal(pure.isKnownTemplate('', templates), false);
});

/* ── 1.11.1：预填一律纯文本，和手打同一条路 ───────────────────────── */

test('预填载荷永远是纯字符串：宿主走 setDraft(text)，不进 restoreDraft', async () => {
  const pure = await loadPure();
  // 手打一段 `/crm-core` 进来，编辑器得到的就是普通文本节点 + lexicon 装饰（TextRefNode）。
  // 传 { text, references } 则改走 restoreDraft()，插成 ReferenceChipNode —— 那是「进入场景」
  // 独有的一种长相，用户手打永远得不到，同一个输入框于是出现两套样子。
  assert.equal(
    pure.draftPayloadFor('/crm-core /crm-record-change\n请你基于附件创建单据'),
    '/crm-core /crm-record-change\n请你基于附件创建单据',
  );
  assert.equal(pure.draftPayloadFor('/crm-core\n客户：'), '/crm-core\n客户：');
  assert.equal(pure.draftPayloadFor(''), '');
  assert.equal(pure.draftPayloadFor(undefined), '');
  // 引用源的名字仍在导出里：1.11.0 写进存档的草稿节点还指着它。
  assert.equal(pure.SKILL_REF_SOURCE, 'crm-workspace-skill');
});

test('预填路径上不再出现 references / appearance，两个写入口都只递字符串', async () => {
  const text = await source();
  assert.doesNotMatch(text, /composeDraftPayload/);
  assert.doesNotMatch(text, /appearance: 'file'/);
  assert.match(text, /facade\.setDraft\(draftPayloadFor\(text\)\)/);
  assert.match(text, /const payload = draftPayloadFor\(text\);/);
});

test('引用源退成宿主技能源的补充：只提供名字表与兜底打开', async () => {
  const text = await source();
  // 空候选：`/` 菜单里的技能列表由宿主自己的源出，空分组宿主不渲染。
  assert.match(text, /candidates: \(\) => Promise\.resolve\(\[\]\)/);
  assert.match(text, /showGroupTitle: false/);
  assert.match(text, /onPick: \(pick\) =>/);
  // 着色参与声明（lexicon）+ 点击兜底（skills.check 查路径再开右侧栏）。
  assert.match(text, /lexicon: \(\) => \(catalog\.rows/);
  assert.match(text, /openReference: \(session, reference\) => \{/);
  assert.match(text, /await callHost\('skills\.check', \{ names: \[name\], cwd \}\)/);
  assert.match(text, /openFileInSidebar\(ctx, sessionId, path\)/);
  // 注册点在 apply 里，注销交给 ctx.effect。
  assert.match(text, /inputTriggers\.registerSource\(createSkillRefSource\(cctx\)\)/);
});

test('codec 只留给 1.11.0 的存档草稿，免得升级后回车被拒收', async () => {
  const text = await source();
  assert.match(text, /codec: \{/);
  assert.match(text, /clipboardText: \(ref\) => String\(ref \?\? ''\)/);
  assert.match(text, /serialize: async \(ref\) => String\(ref \?\? ''\)/);
});

test('预设附件与手动拖拽同一份语义：普通会话才预上传图片', async () => {
  const text = await source();
  assert.match(text, /typeof ctx\.sessions\?\.binding === 'function'/);
  assert.match(text, /sessionState\.subagent === null/);
  assert.match(text, /createDrafts\(sessionId, files, ordinary\)/);
});

test('进入场景前先预检技能，缺的先自动装，装不上才拦住', async () => {
  const text = await source();
  // 预检走宿主接口（同源 /crm-workspace/api），不直接读本地目录。
  assert.match(text, /callHost\('skills\.check', \{ names, cwd: dir \}\)/);
  // 自动安装走「智能体中心」的同源路由，插件自己不碰 token。
  assert.match(text, /fetch\(`\/api\/runner-library\/skills\?page=\$\{page\}`/);
  assert.match(text, /fetch\('\/api\/runner-library\/install'/, '要能直接装技能市场里的同名技能');
  // 装不上时给出三个出口：去装 / 仍然进入 / 取消。
  assert.match(text, /function SkillGateDialog/);
  assert.match(text, /打开智能体中心安装/);
  assert.match(text, /仍然进入/);
  // 「仍然进入」不能再次被拦。
  assert.match(text, /skipSkillGate: true/);
  // 拦在激活之前：不能在会话建好、场景激活之后才发现技能没装。
  assert.ok(
    text.indexOf('await verifyScenarioSkills(') < text.indexOf("callHost('activation.activate'", text.indexOf('const enterScenario')),
    '技能预检要排在激活之前',
  );
  // 激活结果里的 token 必须拼进预填文本，否则输入框里只有一个光秃秃的模板。
  assert.match(text, /composePrefillText\(\s*skillRoutePrefillEnabled\([^)]*\) === true \? result\?\.skillTokens : ''/);
  // 关掉 skillRoutePrefill 就退回纯模板：token 与预检一起消失。
  assert.match(text, /function skillRoutePrefillEnabled/);
  assert.match(text, /options\.skipSkillGate !== true && skillRoutePrefillEnabled\(/);
  // /指令 路径没有弹窗余地：绑定技能不生效时要当场说出来，不能悄悄当成用上了。
  assert.match(text, /function routeLabel\(route\)/);
  assert.match(text, /这些技能不会被当成 \/引用：\$\{lines\}/);
});

test('场景栏的技能名能拼出右侧栏地址，点一下就能打开 SKILL.md', async () => {
  const pure = await loadPure();
  // 会话工作目录内的文件走 session 形式（相对路径更稳），盘符与斜杠都规范化。
  assert.equal(
    pure.fileAddressFor('session-1', 'D:\\dsh\\home\\crm-workspace\\workspaces\\crm', 'D:\\dsh\\home\\crm-workspace\\workspaces\\crm\\skills\\crm-core\\SKILL.md'),
    'dsh-resource://file/session/session-1/skills/crm-core/SKILL.md',
  );
  // 不在工作目录里时退回 absolute 形式：盘符的冒号必须保留，否则打不开。
  assert.equal(
    pure.fileAddressFor('session-1', 'D:\\crm', 'D:\\dsh\\home\\skills\\crm-core\\SKILL.md'),
    'dsh-resource://file/absolute/D:/dsh/home/skills/crm-core/SKILL.md',
  );
  // 每段都转义（空格、中文都不例外），盘符的 `:` 例外。
  assert.equal(pure.encodeAddressSegment('C:'), 'C:');
  assert.equal(pure.encodeAddressSegment('a b'), 'a%20b');
  assert.equal(pure.fileAddressFor('session-1', '', ''), '');

  const text = await source();
  // 场景栏把技能名渲染成可点 chip，点击走右侧栏资源地址。
  assert.match(text, /const routeSkills = \(Array\.isArray\(seed\?\.skills\)/);
  assert.match(text, /function openSkillFile\(ctx, sessionId, skill\)/);
  assert.match(text, /crmw-pill-skills/);
  assert.match(text, /sidebar\.openResource\(address\)/);
  // 没有路径信息时退回纯文字提示，不给出「点了没反应」的假按钮。
  assert.match(text, /没有可打开的文件路径/);
  // host 侧要把 path 下发给客户端，chip 才有落点。
  const api = await readFile(new URL('../lib/core/api.js', import.meta.url), 'utf8');
  assert.match(api, /path: text\(summary\?\.path\) \|\| text\(definition\?\.path\)/);
  assert.match(api, /skills: routeInfo\.skills/);
});


/** 读源码做契约断言：这些规则写在组件里，没法单独 import 出来测。 */
async function source() {
  return readFile(SOURCE_URL, 'utf8');
}

test('技能栈只接受本地已有的 Skill：没有追加按钮，输入不存在的名字会报错', async () => {
  const text = await source();
  // 追加按钮已移除：回车或点候选才是唯一的添加方式。
  assert.ok(!text.includes('追加</'), '技能栈不该再有「追加」按钮');
  // 必须按本地池精确匹配，找不到就报错而不是硬塞一个不存在的名字。
  assert.match(text, /const findSkill = \(name\) =>/);
  assert.match(text, /本地没有名为/);
  assert.match(text, /if \(suggestions\.length > 0\) addSkill\(suggestions\[0\]\.name\)/);
  // 搜索候选要能出结果：Skill 列表对所有人加载，不再只给管理员。
  assert.ok(!text.includes('if (admin !== true || skillPool.length > 0) return;'));
  assert.match(text, /if \(skillPool\.length > 0\) return;/);
});

test('新建场景默认带业务系统，并默认允许附件', async () => {
  const text = await source();
  const draftAt = text.indexOf('function emptyDraft');
  assert.ok(draftAt > 0, '找不到 emptyDraft');
  const slice = text.slice(draftAt, draftAt + 1200);
  assert.match(slice, /businessSystem: 'CRM'/, '新建场景要预填一个业务系统（必填项）');
  assert.match(slice, /allowAttachments: true/, '新建场景默认勾选允许附件');
  assert.match(text, /const DEFAULT_BUSINESS_SYSTEMS = \[/);
});

test('场景列表按业务系统过滤，分类不再当筛选维度', async () => {
  const text = await source();
  assert.match(text, /if \(system !== '' && card\.businessSystem !== system\) return false;/);
  assert.match(text, /const systems = useMemo/);
  assert.ok(!text.includes('const categories = useMemo'), '分类筛选已换成业务系统');
  // 卡片元信息里业务系统排在分类前面。
  assert.match(text, /const meta = \[\s*card\.businessSystem,\s*card\.category,/);
});

test('进入场景前先确保业务系统工作区，叠加也落在同一工作区', async () => {
  const text = await source();
  assert.match(text, /callHost\('workspace\.ensure', \{ system: wanted \}\)/);
  assert.match(text, /const target = await ensureSystemWorkspaceEntry\(ctx, card\.businessSystem\);/);
  // 不在目标工作区时，非叠加与叠加都要先在目标工作区拿到会话。
  assert.match(text, /const alreadyThere =/);
  assert.match(text, /sessionBelongsTo\(ctx, current, target\.workspaceId, target\.path\)/);
  assert.match(text, /stack === true && alreadyThere && current !== undefined/);
});

test('字段改好之后，旧的保存报错会立刻消失', async () => {
  const text = await source();
  // 宿主把「字段: 说明」映射回表单后，这些红字只在下一次保存时才清 —— 删掉附件、改好字段都不会消失。
  assert.ok(text.includes('const clearFieldError = (key) =>'), '缺少 clearFieldError');
  assert.ok(text.includes("clearFieldError('presetAttachments')"), '删附件/传附件后要清掉附件报错');
  assert.ok(text.includes("clearFieldError('pinnedSkills')"), '技能栈变了要清掉技能报错');
});
test('跨业务系统的场景不能叠加进同一段会话', async () => {
  const text = await source();
  // 叠加前把当前栈里的业务系统与目标卡比一遍，不一致就拦住并说明怎么继续。
  assert.match(text, /if \(stack === true\) \{/);
  assert.match(text, /const conflicts = liveStack/);
  assert.match(text, /跨业务系统不能叠加/);
  // 拦住之后不能再往下走去建会话/激活：冲突判断必须排在 setBusyId 之前。
  assert.ok(text.indexOf('跨业务系统不能叠加') < text.indexOf('setBusyId(card.scenarioId)'), '冲突拦截要在激活之前');
  // 同一张卡已经在栈里时再点叠加，也不能换会话（否则旧会话的预填/附件会被收走）。
  assert.match(text, /liveStack\.some\(\(item\) => item\.scenarioId === card\.scenarioId\)/);
  assert.ok(text.includes('已经在当前对话里了'), '重复叠加要给出提示');
  // 守卫必须看宿主上的真实栈：面板里的 activation 可能是上一轮轮询的旧值。
  assert.match(text, /callHost\('activation\.state', \{[\s\S]{0,120}sessionId: stackSession/, '要读真实栈再判断');
});

test('/指令 进入场景时也会带上预填与预设附件', async () => {
  const text = await source();
  const at = text.indexOf('async function runScenarioCommand');
  assert.ok(at > 0, '找不到 runScenarioCommand');
  const body = text.slice(at, at + 2600);
  // 空白会话才塞内容；已有消息的会话只是换场景。
  assert.ok(body.includes('isBlankSession(ctx, sessionId) === true'), '只在空白会话里预填');
  assert.ok(body.includes('seedComposer(ctx, sessionId'), '/指令 进入后要调用 seedComposer');
  assert.ok(body.includes('scenarioSeedKey([card])'), '要与面板用同一个去重键');
});

test('客户端版本号与 package.json 一致，显示名是「场景工作台」', async () => {
  const text = await source();
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const match = text.match(/const CLIENT_VERSION = '([^']+)';/);
  assert.ok(match !== null, '找不到 CLIENT_VERSION');
  assert.equal(match[1], manifest.version);
  assert.match(text, /label: \(\) => t\('场景工作台'\)/);
  assert.ok(!text.includes('CRM 智能工作台'), '旧名字应该已经全部换掉');
});

/* ── 1.17.0：标准场景可见范围（DSH-02） ───────────────────────── */

test('可见范围文案：全员 / 事业体标签 / 白名单人数只给管理者', async () => {
  const pure = await loadPure();
  const units = [
    { api: 'SALES_EAST', label: '华东销售事业体' },
    { api: 'SALES_WEST', label: '华西销售事业体' },
  ];
  assert.equal(pure.scopeSummary(undefined), '全员可见');
  assert.equal(pure.scopeSummary({ scopeMode: 'ALL' }), '全员可见');

  const restricted = {
    scopeMode: 'RESTRICTED',
    businessUnitApis: ['SALES_EAST', 'SALES_WEST'],
    allowedPlatformUserIds: [],
  };
  assert.equal(pure.scopeSummary(restricted, { units }), '事业体：华东销售事业体、华西销售事业体');
  // 词表里没有的编码原样显示：事业体可能已停用/改名，不能显示成空白。
  assert.equal(
    pure.scopeSummary({ scopeMode: 'RESTRICTED', businessUnitApis: ['LEGACY_UNIT'] }),
    '事业体：LEGACY_UNIT',
  );
  // 非管理者拿到的白名单恒为 []：不能显示成「指定用户 0 人」。
  assert.ok(!pure.scopeSummary(restricted, { units, canManage: false }).includes('0'));
  assert.equal(
    pure.scopeSummary({ ...restricted, allowedPlatformUserIds: ['P1', 'P2'] }, { units, canManage: true }),
    '事业体：华东销售事业体、华西销售事业体 · 指定用户 2 人',
  );
  assert.equal(
    pure.scopeSummary({ scopeMode: 'RESTRICTED', allowedPlatformUserIds: ['P1'] }, { canManage: true }),
    '指定用户 1 人',
  );
  assert.equal(pure.scopeSummary({ scopeMode: 'RESTRICTED' }), '指定范围');
});

test('可见范围校验：没动过就不校验，指定范围至少要有一项', async () => {
  const pure = await loadPure();
  // 没动过范围控件 → 不发 scope，也不该拦保存（老卡片里本来就没有这两个字段）。
  assert.equal(pure.scopeValidationError({ scopeMode: 'RESTRICTED' }), '');
  assert.equal(pure.scopeValidationError(undefined), '');
  assert.equal(pure.scopeValidationError({ scopeTouched: true, scopeMode: 'ALL' }), '');
  assert.match(
    pure.scopeValidationError({
      scopeTouched: true,
      scopeMode: 'RESTRICTED',
      businessUnitApis: [],
      allowedPlatformUserIds: [],
    }),
    /至少要有一个事业体或一个用户/,
  );
  assert.equal(
    pure.scopeValidationError({ scopeTouched: true, scopeMode: 'RESTRICTED', businessUnitApis: ['SALES_EAST'] }),
    '',
  );
  assert.equal(
    pure.scopeValidationError({ scopeTouched: true, scopeMode: 'RESTRICTED', allowedPlatformUserIds: ['P1'] }),
    '',
  );
  assert.match(
    pure.scopeValidationError({
      scopeTouched: true,
      scopeMode: 'RESTRICTED',
      businessUnitApis: new Array(51).fill('UNIT').map((item, index) => `${item}${index}`),
    }),
    /50/,
  );
  assert.match(
    pure.scopeValidationError({
      scopeTouched: true,
      scopeMode: 'RESTRICTED',
      allowedPlatformUserIds: new Array(501).fill('P').map((item, index) => `${item}${index}`),
    }),
    /500/,
  );
});

test('保存失败按错误码给可操作文案，服务端原文不丢', async () => {
  const pure = await loadPure();
  const invalid = pure.saveFailureMessage('MCP_CONTROL_PLANE_CONFIGURATION_INVALID', 'businessUnitApis: unknown');
  assert.match(invalid, /事业体编码不存在/);
  assert.match(invalid, /至少要有一个事业体或一个用户/);
  assert.match(invalid, /50/);
  assert.match(invalid, /businessUnitApis: unknown/, '服务端原文要保留，便于排障');
  assert.match(pure.saveFailureMessage('MCP_CONTROL_PLANE_CONFLICT', 'x'), /版本冲突/);
  assert.match(pure.saveFailureMessage('DSH_SCENARIO_PERMISSION_DENIED', 'x'), /没有管理公司标准场景的权限/);
  // 不认识的码：原样透传，不吞掉信息。
  assert.equal(pure.saveFailureMessage(undefined, '随手一句'), '随手一句');
});

test('人员检索失败：403 与「部署还没升级」都要指回手工输入这条路', async () => {
  const pure = await loadPure();
  assert.match(pure.platformSearchErrorMessage('DSH_SCENARIO_PERMISSION_DENIED', 403, ''), /只有标准场景管理员/);
  // 203 测试环境真实现象：platform-users 还没部署，未知段回落成 404 DSH_SCENARIO_NOT_FOUND。
  const notDeployed = pure.platformSearchErrorMessage('DSH_SCENARIO_NOT_FOUND', 404, 'HTTP 404');
  assert.match(notDeployed, /还没有开放人员检索接口/);
  assert.match(notDeployed, /直接输入编号授权/);
  assert.equal(pure.platformSearchErrorMessage(undefined, 0, '网络抖动'), '网络抖动');
});

test('范围选择器读词表、允许手工填未建档编号、空词表给引导', async () => {
  const text = await source();
  // 词表与人员检索都走 Host 同源接口，插件不内置通讯录。
  assert.match(text, /callHost\('registry\.businessUnits', \{\}\)/);
  assert.match(text, /callHost\('registry\.platformUsers', \{ query: q \}\)/);
  // 单选：全员可见 / 指定范围。
  assert.match(text, /t\('全员可见'\)/);
  assert.match(text, /t\('指定范围'\)/);
  // 大小写原样提交：界面上明确说清，代码里不做归一化。
  assert.match(text, /编码区分大小写/);
  // 白名单不是硬校验：检索不到的编号照样能授权。
  assert.match(text, /该编号尚未建档时仍可授权/);
  // 空词表要有「去 MCP 后台建事业体」的引导，不能只给一个空下拉。
  assert.match(text, /事业体管理/);
  // 新建草稿默认全员可见，且 scopeTouched 初始为 false（没动过就不发 scope）。
  assert.match(text, /scopeTouched: false/);

  const api = await readFile(new URL('../lib/core/api.js', import.meta.url), 'utf8');
  assert.match(api, /draft\.scopeTouched === true/, '「没动过范围」必须等价于「不发送 scope」');
  const registry = await readFile(new URL('../lib/core/registry.js', import.meta.url), 'utf8');
  // scope 只能出现在顶层：塞进 scenarioPayload 服务端不会当成可见范围。
  assert.match(registry, /payload\.scope = scope/);
  assert.ok(!registry.includes('scenarioPayload.scope'), 'scope 不能混进 scenarioPayload');
});

test('后台同步只回 scenarios 时，标准场景页签状态不能丢掉其他字段', async () => {
  const pure = await loadPure();
  const current = {
    loading: true,
    scenarios: null,
    businessUnits: [{ api: 'BU_A', label: '事业体 A' }],
    unavailableScenarioIds: ['old-id'],
    error: '',
    fetchedAt: 1,
  };
  const next = pure.mergeCompanySnapshot(current, { scenarios: [{ scenarioId: 's1' }], fetchedAt: 2 });
  assert.equal(next.loading, false);
  assert.deepEqual(next.scenarios, [{ scenarioId: 's1' }]);
  // 1.17.0 崩溃点：结果里没有这两项时，渲染层会读 undefined.length。
  assert.deepEqual(next.businessUnits, current.businessUnits);
  assert.deepEqual(next.unavailableScenarioIds, ['old-id']);
  assert.equal(next.fetchedAt, 2);

  // 即使从空状态合并，也必须补成数组，不能留下 undefined。
  // 注意：数组来自 vm 沙箱，跨 realm 不能用 deepEqual 比较，按长度断言。
  const empty = pure.mergeCompanySnapshot({ loading: true }, { scenarios: [] });
  assert.ok(Array.isArray(empty.unavailableScenarioIds));
  assert.equal(empty.unavailableScenarioIds.length, 0);
  assert.ok(Array.isArray(empty.businessUnits));
  assert.equal(empty.businessUnits.length, 0);
  assert.equal(empty.fetchedAt, 0);

  // 接线也要守住：两处同步都必须走合并函数，不能退回整对象替换。
  const text = await source();
  assert.match(text, /mergeCompanySnapshot\(current, result\)/);
});

test('渲染前把标准场景状态收敛成数组：undefined 不会传给 .length', async () => {
  const pure = await loadPure();
  const fallback = [{ scenarioId: 'fallback' }];
  const lists = pure.companyListsOf(
    { scenarios: undefined, businessUnits: undefined, unavailableScenarioIds: undefined },
    fallback,
  );
  // 账户未建档 / 同步失败时 scenarios 可能还是 undefined：退回 bootstrap 的清单。
  assert.deepEqual(lists.scenarios, fallback);
  assert.ok(Array.isArray(lists.businessUnits));
  assert.equal(lists.businessUnits.length, 0);
  assert.ok(Array.isArray(lists.unavailableScenarioIds));
  assert.equal(lists.unavailableScenarioIds.length, 0);

  // 连兜底清单都没有时也要给空数组，渲染层的 .length / .filter 才不会抛。
  const empty = pure.companyListsOf(undefined, undefined);
  assert.ok(Array.isArray(empty.scenarios));
  assert.equal(empty.scenarios.length, 0);
});

test('账号未建档 / 无事业体：同步失败文案要指向建档与授权', async () => {
  const pure = await loadPure();
  assert.match(pure.companyFailureMessage({ status: 401 }), /重新登录/);
  assert.match(
    pure.companyFailureMessage({ code: 'DSH_PLATFORM_USER_NOT_FOUND', message: 'x' }),
    /建档/,
  );
  assert.match(
    pure.companyFailureMessage({ code: 'DSH_IDENTITY_NOT_FOUND', message: 'x' }),
    /建档/,
  );
  assert.match(
    pure.companyFailureMessage({ status: 403, code: 'DSH_SCENARIO_PERMISSION_DENIED' }),
    /事业体|权限/,
  );
  assert.match(
    pure.companyFailureMessage({ status: 409, code: 'DSH_PLATFORM_USER_ROUTE_DISABLED' }),
    /身份路由.*停用/,
  );
  assert.match(
    pure.companyFailureMessage({ status: 409, code: 'DSH_PLATFORM_USER_DISABLED' }),
    /档案已被管理员停用/,
  );
  assert.match(
    pure.companyFailureMessage({ status: 401, code: 'DSH_SCENARIO_TOKEN_INVALID' }),
    /登录凭据无效/,
  );
  // 后端原话保留，不要吞掉排障信息。
  assert.equal(pure.companyFailureMessage({ message: '服务器抖了一下' }), '服务器抖了一下');
});
