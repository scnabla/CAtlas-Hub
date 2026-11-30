import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { getTodoCommentSyntax, getTodoInsertionToken, inferTodoLanguageId } from '../todo/todoCommentSyntax';
import { collectSelectableTodoDescriptions, EMPTY_TODO_DESCRIPTION, formatTodoDescription, normalizeTodoDescription, todoDescriptionGroupKey, todoDescriptionInputValue } from '../todo/todoDescription';
import { formatTodoFreshness, todoUpdateAgeDays } from '../todo/todoFreshness';
import type { TextDocument } from 'vscode';
import { MAX_TODO_FILE_BYTES, todoDocumentText } from '../todo/todoDocumentText';
import { TodoIndex } from '../todo/todoIndex';
import { findMarker } from '../todo/todoMarkerModel';
import { isMyTodoOwner, normalizeTodoOwner, normalizeTodoOwners } from '../todo/todoOwner';
import { parseTodoText } from '../todo/todoParser';
import {
  isTodoMetadataPath, createTodoSearchQuery,
  normalizeTodoCandidatePath, parseTodoCandidatePathOutput,
} from '../todo/todoScanPlan';
import { combineTodoScanBackends, todoScanBackendLabel } from '../todo/todoSearchBackend';
import { runTodoScanEngine } from '../todo/todoScanEngine';
import {
  createTodoTagDefinitions,
  DEFAULT_TODO_TAG_NAMES,
  getAllTodoTagChoices,
  normalizeTodoTagName,
  normalizeTodoTagNames,
} from '../todo/todoTags';
import { TodoViewRefreshPolicy } from '../todo/todoViewRefreshPolicy';
import { TodoUpdateQueue } from '../todo/todoUpdateQueue';
import { buildTodoHierarchy } from '../todo/todoTreeModel';
import { TodoMatch } from '../todo/todoTypes';

const SAMPLE_MATCH: TodoMatch = {
  tag: 'TODO', rawTag: 'TODO', text: 'sample', line: 0,
  startCharacter: 3, endCharacter: 7, completed: false, source: 'comment',
};

describe('TODO 文件名白名单', () => {
  it('批处理单后缀、允许多点的源码、已知构建产物与无后缀语言', () => {
    assert.equal(inferTodoLanguageId('C:\\build.v1\\setup.CMD'), 'bat');
    for (const name of ['.cmd', '.foo.o.cmd', 'foo.o.cmd', 'foo.bar.cmd', 'foo.mod.c', 'bundle.min.js', 'theme.min.css', 'x.bin']) {
      assert.equal(inferTodoLanguageId(name), undefined);
      assert.equal(inferTodoLanguageId(name, 'cpp'), undefined);
    }
    assert.equal(inferTodoLanguageId('board.rev2.c'), 'c');
    assert.equal(inferTodoLanguageId('main.test.ts'), 'typescript');
    assert.equal(inferTodoLanguageId('Kconfig'), 'kconfig');
    assert.equal(inferTodoLanguageId('configure'), undefined);
    assert.equal(inferTodoLanguageId('configure', 'shellscript'), 'shellscript');
  });
});

describe('TODO 任务描述', () => {
  it('规范化空白并限制 30 个 Unicode 字符', () => {
    assert.equal(normalizeTodoDescription('  添加   账号功能  '), '添加 账号功能');
    assert.equal(normalizeTodoDescription(''), undefined);
    assert.equal(normalizeTodoDescription('任'.repeat(31)), undefined);
    assert.equal(normalizeTodoDescription('🚀'.repeat(30)), '🚀'.repeat(30));
  });

  it('展示标题对旧空描述降级并在 30 字符内省略', () => {
    assert.equal(formatTodoDescription('   '), EMPTY_TODO_DESCRIPTION);
    const formatted = formatTodoDescription('优'.repeat(31));
    assert.equal([...formatted].length, 30);
    assert.equal(formatted, `${'优'.repeat(29)}…`);
    assert.equal(todoDescriptionInputValue('改'.repeat(35)), '改'.repeat(30));
  });

  it('已有描述选项规范化、去重并排除不能直接复用的值', () => {
    assert.deepEqual(collectSelectableTodoDescriptions([
      ' 修改连接问题 ', '添加  账号功能', '修改连接问题', '', '超'.repeat(31),
    ]), ['添加 账号功能', '修改连接问题'].sort((left, right) => left.localeCompare(right, 'zh-CN', { numeric: true })));
  });

  it('使用规范化后的完整描述作为任务分组键', () => {
    assert.equal(todoDescriptionGroupKey(' 添加  账号设置功能 '), '添加 账号设置功能');
    assert.notEqual(todoDescriptionGroupKey('优化缓存刷新逻辑'), todoDescriptionGroupKey('优化连接刷新逻辑'));
    assert.equal(todoDescriptionGroupKey('   '), '');
  });
});

describe('代码 TODO 关键词', () => {
  it('提供五个默认标签并规范化自定义关键词', () => {
    assert.deepEqual(normalizeTodoTagNames(undefined), [...DEFAULT_TODO_TAG_NAMES]);
    assert.equal(normalizeTodoTagName(' debug '), 'DEBUG');
    assert.equal(normalizeTodoTagName('bad tag'), undefined);
    assert.equal(normalizeTodoTagName('A'.repeat(33)), undefined);
  });

  it('不区分大小写去重且空配置回退默认标签', () => {
    assert.deepEqual(normalizeTodoTagNames(['todo', 'TODO', 'review']), ['TODO', 'REVIEW']);
    assert.deepEqual(normalizeTodoTagNames([]), [...DEFAULT_TODO_TAG_NAMES]);
  });

  it('DEBUG 等预置关键词默认关闭但可以启用', () => {
    const choices = getAllTodoTagChoices(['TODO', 'DEBUG']);
    assert.equal(choices.find((choice) => choice.name === 'DEBUG')?.enabled, true);
    assert.equal(choices.find((choice) => choice.name === 'NOTE')?.enabled, false);
  });
});

describe('代码 TODO 注释解析', () => {
  const tags = createTodoTagDefinitions(['TODO', 'FIXME', 'DEBUG']);
  const cSyntax = getTodoCommentSyntax('c')!;

  it('识别行注释、行尾注释和块注释', () => {
    const results = parseTodoText([
      '// TODO: first',
      'call(); // FIXME second',
      '/* DEBUG: inspect */',
      '/*',
      ' * TODO: block',
      ' */',
    ].join('\n'), { tags, markdownTasks: false, lineCommentTokens: cSyntax.lineTokens, blockCommentTokens: cSyntax.blockTokens });
    assert.deepEqual(results.map((result) => [result.tag, result.text, result.line]), [
      ['TODO', 'first', 0], ['FIXME', 'second', 1], ['DEBUG', 'inspect', 2], ['TODO', 'block', 4],
    ]);
  });

  it('不匹配字符串、标识符、普通正文和已完成标记', () => {
    const results = parseTodoText([
      'const char *value = "// TODO: text";',
      '// TODO_COUNT: 1',
      '// explain DEBUG mode',
      '// DEBUG_MODE: active',
      '// TODO [x]: done',
    ].join('\n'), { tags, markdownTasks: false, lineCommentTokens: cSyntax.lineTokens, blockCommentTokens: cSyntax.blockTokens });
    assert.deepEqual(results, []);
  });

  it('DEBUG 不误匹配条件编译但识别井号注释标记', () => {
    const syntax = getTodoCommentSyntax('python')!;
    const results = parseTodoText('#ifdef DEBUG\n# DEBUG: inspect\nDEBUG_MODE = true', {
      tags, markdownTasks: false, lineCommentTokens: syntax.lineTokens, blockCommentTokens: syntax.blockTokens,
    });
    assert.deepEqual(results.map((result) => [result.tag, result.text, result.line]), [['DEBUG', 'inspect', 1]]);
  });

  it('识别负责人语法并保留普通未分配标记', () => {
    const results = parseTodoText('// TODO(scnable): mine\n// FIXME: shared', {
      tags, markdownTasks: false, lineCommentTokens: cSyntax.lineTokens, blockCommentTokens: cSyntax.blockTokens,
    });
    assert.deepEqual(results.map((result) => [result.tag, result.owner, result.text]), [
      ['TODO', 'scnable', 'mine'], ['FIXME', undefined, 'shared'],
    ]);
  });

  it('个人模式只保留当前标识和历史别名并排除 Markdown 项目任务', () => {
    const results = parseTodoText([
      '// TODO(scnable): current',
      '// FIXME(old-name): historical',
      '// BUG(other): foreign',
      '// TODO: unassigned',
      '- [ ] markdown task',
    ].join('\n'), {
      tags, markdownTasks: true, lineCommentTokens: cSyntax.lineTokens, blockCommentTokens: cSyntax.blockTokens,
      ownerIdentities: ['scnable', 'OLD-NAME'], includeProjectMarkers: false,
    });
    assert.deepEqual(results.map((result) => [result.tag, result.owner, result.text]), [
      ['TODO', 'scnable', 'current'], ['FIXME', 'old-name', 'historical'],
    ]);
  });

  it('识别 Markdown 未完成项并排除已完成项', () => {
    const results = parseTodoText('- [ ] first\n* [x] done', {
      tags, markdownTasks: true, lineCommentTokens: [], blockCommentTokens: [],
    });
    assert.deepEqual(results.map((result) => [result.source, result.text]), [['markdownTask', 'first']]);
  });

  it('TODO 关键词停用后不生成 Markdown TODO 结果', () => {
    const results = parseTodoText('- [ ] first', {
      tags: createTodoTagDefinitions(['DEBUG']), markdownTasks: true, lineCommentTokens: [], blockCommentTokens: [],
    });
    assert.deepEqual(results, []);
  });
});

describe('代码 TODO 注释语法与索引', () => {
  it('按语言和扩展名选择注释语法', () => {
    assert.deepEqual(getTodoInsertionToken('typescript'), { open: '//', close: '' });
    assert.deepEqual(getTodoInsertionToken('html'), { open: '<!--', close: '-->' });
    assert.equal(getTodoInsertionToken('unknown'), undefined);
    assert.equal(inferTodoLanguageId('src/main.CPP'), 'cpp');
    assert.equal(inferTodoLanguageId('Dockerfile'), 'dockerfile');
  });

  it('索引拒绝旧修订覆盖并保持路径排序', () => {
    const index = new TodoIndex();
    assert.equal(index.replace('b', [SAMPLE_MATCH], 2, 'src/b.ts'), true);
    assert.equal(index.replace('b', [SAMPLE_MATCH], 1, 'src/b.ts'), false);
    assert.equal(index.replace('a', [SAMPLE_MATCH], 1, 'src/a.ts'), true);
    assert.deepEqual(index.values().map((entry) => entry.uri), ['a', 'b']);
    assert.equal(index.remove('a'), true);
  });

  it('零结果不进入绘制索引且修订墓碑阻止旧结果回写', () => {
    const index = new TodoIndex();
    assert.equal(index.replace('a', [SAMPLE_MATCH], 2, 'src/a.ts'), true);
    assert.equal(index.replace('a', [], 3, 'src/a.ts'), true);
    assert.equal(index.size, 0);
    assert.equal(index.replace('a', [SAMPLE_MATCH], 2, 'src/a.ts'), false);
    assert.equal(index.get('a'), undefined);
  });

  it('索引快照可恢复结果和修订边界', () => {
    const index = new TodoIndex();
    index.replace('a', [SAMPLE_MATCH], 4, 'src/a.ts');
    index.replace('removed', [], 6, 'src/removed.ts');
    const snapshot = index.snapshot();
    index.clear();
    index.replace('temporary', [SAMPLE_MATCH], 10, 'src/temporary.ts');

    index.restore(snapshot);

    assert.deepEqual(index.values().map((entry) => entry.uri), ['a']);
    assert.equal(index.get('temporary'), undefined);
    assert.equal(index.replace('removed', [SAMPLE_MATCH], 5, 'src/removed.ts'), false);
  });

  it('完整扫描提交时保留扫描开始后的实时修改和删除', () => {
    const index = new TodoIndex();
    index.replace('old', [SAMPLE_MATCH], 2, 'src/old.ts');
    index.replace('live', [{ ...SAMPLE_MATCH, text: 'live' }], 12, 'src/live.ts');
    index.removeAtRevision('removed-live', 13);

    const staging = new TodoIndex();
    staging.replace('scanned', [SAMPLE_MATCH], 10, 'src/scanned.ts');
    staging.replace('live', [{ ...SAMPLE_MATCH, text: 'stale' }], 10, 'src/live.ts');
    staging.replace('removed-live', [SAMPLE_MATCH], 10, 'src/removed-live.ts');
    index.reconcile(staging.snapshot(), 10);

    assert.deepEqual(index.values().map((entry) => entry.uri), ['live', 'scanned']);
    assert.equal(index.get('live')?.matches[0]?.text, 'live');
    assert.equal(index.get('old'), undefined);
    assert.equal(index.get('removed-live'), undefined);
  });
});

describe('代码 TODO 快速标记定位', () => {
  it('定位当前标记、完成状态和安全删除边界', () => {
    const marker = findMarker('  // TODO [x]: keep this text', ['TODO', 'FIXME']);
    assert.ok(marker);
    assert.equal(marker.tag, 'TODO');
    assert.equal('  // TODO [x]: keep this text'.slice(marker.tagStart, marker.tagEnd), 'TODO');
    assert.equal('  // TODO [x]: keep this text'.slice(marker.syntaxEnd), 'keep this text');
    assert.deepEqual(marker.completedRange, { start: 9, end: 13 });
  });

  it('不把普通代码或未启用关键词当作当前标记', () => {
    assert.equal(findMarker('const TODO = 1;', ['TODO']), undefined);
    assert.equal(findMarker('// DEBUG: inspect', ['TODO']), undefined);
  });

  it('定位负责人及完成状态且保留安全编辑边界', () => {
    const line = '// TODO(scnable) [x]: keep';
    const marker = findMarker(line, ['TODO']);
    assert.ok(marker);
    assert.equal(marker.owner, 'scnable');
    assert.equal(line.slice(marker.ownerRange?.start, marker.ownerRange?.end), 'scnable');
    assert.equal(line.slice(marker.ownerSyntaxRange?.start, marker.ownerSyntaxRange?.end), '(scnable)');
    assert.equal(marker.qualifierEnd, line.indexOf(' [x]'));
    assert.equal(line.slice(marker.syntaxEnd), 'keep');
  });
});

describe('代码 TODO 个人标识与目录模型', () => {
  it('规范化个人标识、历史别名并按大小写无关方式判断归属', () => {
    assert.equal(normalizeTodoOwner(' scnable '), 'scnable');
    assert.equal(normalizeTodoOwner('bad owner'), undefined);
    assert.deepEqual(normalizeTodoOwners('scnable', ['OLD', 'old', 'bad owner']), ['scnable', 'OLD']);
    assert.equal(isMyTodoOwner('ScNaBlE', ['scnable', 'OLD']), true);
    assert.equal(isMyTodoOwner(undefined, ['scnable']), false);
  });

  it('提取公共根并压缩连续的单子目录链', () => {
    const hierarchy = buildTodoHierarchy([
      { relativePath: 'src/pages/user/profile/settings/AccountSettings.ts' },
      { relativePath: 'src/pages/user/profile/settings/NotificationSettings.ts' },
      { relativePath: 'src/pages/admin/dashboard/Overview.ts' },
    ]);
    assert.equal(hierarchy.directories[0]?.label, 'src/pages/');
    const children = buildTodoHierarchy(hierarchy.directories[0]!.resources, hierarchy.directories[0]!.path);
    assert.deepEqual(children.directories.map((directory) => directory.label), [
      'admin/dashboard/', 'user/profile/settings/',
    ]);
  });
});

describe('代码 TODO 扫描计划', () => {
  it('屏蔽目录中和依赖目录中的源码仍属于工作区源文件', () => {
    for (const path of ['docs/index.md', 'sdk/generated/main.cpp', '.vendor/lib.rs', 'lib/shared/driver.c', 'build/stubs.c', 'node_modules/lib/index.ts']) {
      assert.equal(isTodoMetadataPath(path), false, path);
    }
  });

  it('目录名必须完整匹配版本控制元数据目录', () => {
    for (const path of ['.github/script.js', 'project.hg/driver.c', '.gitignore']) assert.equal(isTodoMetadataPath(path), false);
  });

  it('跳过版本控制元数据目录', () => {
    for (const path of ['.git/test.c', 'lib/.svn/db.c', 'sub/.hg/store/note.md']) assert.ok(isTodoMetadataPath(path), path);
  });

  it('分别生成项目固定字符串查询和个人负责人正则查询', () => {
    assert.deepEqual(createTodoSearchQuery(['TODO', 'DEBUG'], true), {
      mode: 'fixed', patterns: ['TODO', 'DEBUG', '[ ]'],
    });
    assert.deepEqual(createTodoSearchQuery(['TODO', 'DEBUG'], true, ['scnable', 'old.name'], false), {
      mode: 'regex',
      patterns: ['(TODO|DEBUG)[[:space:]]*\\([[:space:]]*(scnable|old\\.name)[[:space:]]*\\)'],
    });
    assert.deepEqual(createTodoSearchQuery(['TODO'], true, [], false), { mode: 'regex', patterns: [] });
    assert.equal(normalizeTodoCandidatePath('.\\src\\main.c'), 'src/main.c');
    assert.equal(normalizeTodoCandidatePath('../outside.c'), undefined);
    assert.equal(normalizeTodoCandidatePath('C:\\outside.c'), undefined);
  });

  it('解析 Git 和 ripgrep 的 NUL 分隔路径并安全去重', () => {
    assert.deepEqual(parseTodoCandidatePathOutput(Buffer.from('src/a.c\0src\\b.c\0src/a.c\0../outside.c\0')), ['src/a.c', 'src/b.c']);
  });
});

describe('代码 TODO 快速扫描视图策略', () => {
  it('大量扫描进度不触发树刷新，仅首屏和完成各刷新一次', () => {
    const policy = new TodoViewRefreshPolicy();
    assert.equal(policy.shouldRefreshTree('start'), true);
    assert.equal(policy.shouldRefreshTree('openFiles'), true);
    assert.equal(policy.shouldRefreshTree('openFiles'), false);
    for (let index = 0; index < 10_000; index += 1) assert.equal(policy.shouldRefreshTree('progress'), false);
    assert.equal(policy.shouldRefreshTree('incremental'), false);
    assert.equal(policy.shouldRefreshTree('live'), true);
    assert.equal(policy.shouldRefreshTree('complete'), true);
    assert.equal(policy.shouldRefreshTree('incremental'), true);
  });

  it('组合后端状态并提供稳定中文标签', () => {
    assert.equal(combineTodoScanBackends(['git', 'git']), 'git');
    assert.equal(combineTodoScanBackends(['git', 'vscode']), 'mixed');
    assert.equal(todoScanBackendLabel('ripgrep'), 'ripgrep 快速搜索');
    assert.equal(todoScanBackendLabel(undefined), '兼容扫描');
  });

  it('并发扫描引擎限制并发并在结果上限处停止提交', async () => {
    let active = 0;
    let peakActive = 0;
    const committed: number[] = [];
    const summary = await runTodoScanEngine({
      items: [1, 2, 3, 4, 5, 6],
      concurrency: 2,
      maxResults: 3,
      isCancelled: () => false,
      load: async (item) => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
        return [item];
      },
      commit: (_item, results) => committed.push(...results),
    });
    assert.equal(peakActive, 2);
    assert.deepEqual(committed, [1, 2, 3]);
    assert.equal(summary.results, 3);
    assert.equal(summary.truncated, true);
  });

  it('取消后不再提交已经开始但尚未完成的读取结果', async () => {
    let cancelled = false;
    const committed: number[] = [];
    const summary = await runTodoScanEngine({
      items: [1, 2, 3, 4],
      concurrency: 2,
      isCancelled: () => cancelled,
      load: async (item) => {
        if (item === 1) cancelled = true;
        await Promise.resolve();
        return [item];
      },
      commit: (_item, results) => committed.push(...results),
    });
    assert.deepEqual(committed, []);
    assert.equal(summary.cancelled, true);
    assert.equal(summary.results, 0);
  });
});

describe('代码 TODO 后台更新队列与更新时间', () => {
  it('合并同一文件的重复事件并保留最后一次内容', async () => {
    const processed: string[] = [];
    const queue = new TodoUpdateQueue<string>(async (key, value) => {
      processed.push(`${key}:${value}`);
    }, { delayMs: 5, batchDelayMs: 1, batchSize: 2, concurrency: 1 });
    queue.enqueue('a', 'old');
    queue.enqueue('a', 'new');
    queue.enqueue('b', 'only');

    await queue.whenIdle();
    queue.dispose();

    assert.deepEqual(processed.sort(), ['a:new', 'b:only']);
  });

  it('事件积压跨页后保留每个路径及最后一次变动', async () => {
    const processed = new Map<string, boolean>();
    const queue = new TodoUpdateQueue<boolean>(async (key, deleted) => {
      processed.set(key, deleted);
    }, { delayMs: 0, batchDelayMs: 0, batchSize: 128 });
    try {
      for (let i = 0; i < 50_000; i++) queue.enqueue('src/文件-' + i, false);
      for (let i = 0; i < 50_000; i += 37) queue.enqueue('src/文件-' + i, true);
      await queue.whenIdle();
      assert.equal(processed.size, 50_000);
      for (let i = 0; i < 50_000; i++) assert.equal(processed.get('src/文件-' + i), i % 37 === 0);
      queue.enqueue('src/新文件', false);
      await queue.whenIdle();
      assert.equal(processed.get('src/新文件'), false);
    } finally { queue.dispose(); }
  });

  it('积压期间关闭队列会释放待处理事件并结束等待', async () => {
    let count = 0;
    const queue = new TodoUpdateQueue<string>(async () => { count++; });
    for (let i = 0; i < 1_500; i++) queue.enqueue(String(i), '修改');
    const idle = queue.whenIdle();
    queue.dispose();
    await idle;
    assert.equal(count, 0);
  });

  it('按分钟、小时和天显示上次完整更新时间', () => {
    const now = Date.UTC(2026, 7, 29, 12);
    assert.equal(formatTodoFreshness(undefined, now), '尚未完整更新');
    assert.equal(formatTodoFreshness(now - 30_000, now), '刚刚更新');
    assert.equal(formatTodoFreshness(now - 5 * 60_000, now), '上次完整更新 5 分钟前');
    assert.equal(formatTodoFreshness(now - 3 * 60 * 60_000, now), '上次完整更新 3 小时前');
    assert.equal(formatTodoFreshness(now - 4 * 24 * 60 * 60_000, now), '上次完整更新 4 天前');
    assert.equal(todoUpdateAgeDays(now - 4 * 24 * 60 * 60_000, now), 4);
  });
});

describe('TODO 注释边界与结果上限', () => {
  const options = { languageId: 'cpp', tags: createTodoTagDefinitions(['TODO']), markdownTasks: false,
    lineCommentTokens: ['//'], blockCommentTokens: [{ open: '/*', close: '*/' }], ownerIdentities: ['dev'] };

  it('识别同一行的多个注释并跳过跨行原始字符串', () => {
    const text = ['auto s = u8R"delim(', '// TODO(dev): 假标记', ')delim"; /* 普通注释 */ /* TODO(TODO): 甲 */ // TODO(dev): 乙'].join('\r\n');
    const matches = parseTodoText(text, options);
    assert.deepEqual(matches.map(m => [m.line, m.text]), [[2, '甲'], [2, '乙']]);
    const line = text.split('\r\n')[2]!;
    const marker = findMarker(text, ['TODO'], 'cpp', 2, line.indexOf('TODO'));
    assert.ok(marker);
    assert.equal(line.slice(marker.tagStart, marker.tagEnd), 'TODO');
    assert.equal(line.slice(marker.syntaxEnd, marker.descriptionEnd), '甲');
    assert.equal(line.slice(marker.descriptionEnd), ' */ // TODO(dev): 乙');
    assert.equal(findMarker('// TODOING: 普通文本', ['TODO']), undefined);
  });

  it('打开的文档按 UTF-8 字节数检查，字符数已超限时跳过读取全文', () => {
    let reads = 0;
    const document = (length: number, text: string) => ({
      lineCount: 1, lineAt: () => ({ range: { end: { line: 0, character: length } } }),
      offsetAt: () => length, getText: () => { reads++; return text; },
    }) as unknown as TextDocument;
    assert.equal(todoDocumentText(document(MAX_TODO_FILE_BYTES + 1, '')), undefined);
    assert.equal(reads, 0);
    const chinese = '字'.repeat(Math.ceil(MAX_TODO_FILE_BYTES / 3));
    assert.equal(todoDocumentText(document(chinese.length, chinese)), undefined);
    const boundary = 'a'.repeat(MAX_TODO_FILE_BYTES);
    assert.equal(todoDocumentText(document(boundary.length, boundary)), boundary);
  });

  it('合并扫描期间的编辑后，个人和项目标记分别遵守工作区总量上限', () => {
    const index = new TodoIndex(), staging = new TodoIndex();
    const mine = Array.from({ length: 3500 }, () => ({ ...SAMPLE_MATCH, owner: 'dev' }));
    staging.replace('a', mine, 1, 'a');
    staging.replace('b', [SAMPLE_MATCH], 1, 'b');
    index.replace('c', mine, 2, 'c');
    index.reconcile(staging.snapshot(), 1);
    assert.equal(index.limitResults(['dev']), true);
    assert.equal(index.total, 5001);
    assert.equal(index.get('b')?.matches.length, 1);
    index.remove('c');
    assert.equal(index.total, 3501);
  });

  it('达到个人结果上限后继续收集项目标记', () => {
    let limited = false;
    const matches = parseTodoText('// TODO(dev): 甲\n'.repeat(6200) + '// TODO: 乙', options, () => { limited = true; });
    assert.ok(limited);
    assert.equal(matches.length, 5001);
    assert.equal(matches.at(-1)?.text, '乙');
  });
});
