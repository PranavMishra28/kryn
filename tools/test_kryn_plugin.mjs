import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import plugin, { validatedOptions, assertLocal, isCheck, masksCheckFailure, BROWSER_TOOLS, pruneTrackers,
  gitBoundary } from './kryn_plugin.mjs';
import { completionLabel, permissionLabel } from './permission_display.mjs';
const digest = value => createHash('sha256').update(value).digest('hex');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(extra = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kryn-plugin-')));
  fs.chmodSync(root, 0o700);
  const hooks = new Map(), pending = [], wake = [], continuations = [], interruptions = [], nativeMessages = [];
  let stopped = false, serial = 0;
  const location = { directory: root, project: { canonical: root } };
  const options = { stateDir: root, profileId: 'test-profile', modelID: 'test-Q4', workflowScope: 'disposable_json_cli',
    champion: { revision: digest('Inspect evidence before editing.'), instructions: 'Inspect evidence before editing.' }, ...extra };
  const domain = prefix => ({ hook: async (name, callback) => hooks.set(prefix + '.' + name, callback) });
  const ctx = { location, options, session: domain('session'), tool: domain('tool'), permission: domain('permission'),
    event: { async *subscribe({ signal }) {
      stopped = false;
      signal.addEventListener('abort', () => { stopped = true; wake.splice(0).forEach(f => f()); });
      while (!stopped) {
        if (!pending.length) await new Promise(resolve => wake.push(resolve));
        while (pending.length) yield pending.shift();
      }
    } } };
  ctx.session.get = async ({ sessionID }) => ({ id: sessionID, location, agent: 'build',
    model: { providerID: 'local', id: 'qwen' }, outcome: 'succeeded', time: {} });
  ctx.session.context = async () => nativeMessages;
  ctx.session.synthetic = async value => { continuations.push(value); };
  ctx.session.interrupt = async value => { interruptions.push(value); return { interrupted: true }; };
  return { root, ctx, hooks, nativeMessages,
    continuations, interruptions,
    call: (name, data) => hooks.get(name)(data),
    emit: async (type, data = {}, loc = location) => {
      pending.push({ id: 'evt_' + (++serial), type, data: { sessionID: 'ses_1', ...data },
        ...(loc === null ? {} : { location: loc }) });
      wake.splice(0).forEach(f => f()); await tick();
    },
    read: name => {
      const folder = path.join(root, 'learning', name);
      return fs.readdirSync(folder).map(file => JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8')));
    },
    remove: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const model = { providerID: 'local', id: 'qwen' };

test('TUI flags native Agent success without treating tool activity as acceptance', () => {
  const agent = { agent: 'agent', outcome: 'succeeded', time: { idle: '2026-09-29T00:00:00Z' } };
  assert.equal(completionLabel(agent), 'Acceptance unverified');
  assert.equal(completionLabel({ ...agent, agent: 'build', browserCalls: 8, reviewerCalls: 1 }),
    'Acceptance unverified');
  assert.equal(completionLabel(agent, 'running'), null);
  for (const session of [undefined, { ...agent, outcome: 'failed' },
    { ...agent, outcome: 'interrupted' }, { ...agent, agent: 'reviewer' },
    { ...agent, parentID: 'ses_parent' }]) assert.equal(completionLabel(session), null);
});

test('a native UI edit without later browser work becomes a bounded regression incident', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    await f.call('session.context', { sessionID: 'ses_1', agent: 'agent', system: [], tools: {} });
    const file = path.join(f.root, 'web', 'app.js');
    fs.mkdirSync(path.dirname(file));
    const source = 'document.body.textContent = "ready";\n';
    f.call('tool.execute.after', { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_0',
      id: 'call_0', tool: 'browser_browser_navigate', status: 'completed', result: { content: [] } });
    const edit = { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_1', id: 'call_1',
      tool: 'write', input: { path: file, content: source } };
    f.call('tool.execute.before', edit);
    fs.writeFileSync(file, source);
    f.call('tool.execute.after', { ...edit, status: 'completed', result: { content: [] } });
    await f.emit('session.execution.succeeded');
    assert.equal(f.continuations.length, 0, 'incident capture must not start an unsolicited model turn');
    assert.ok(f.read('incidents')[0].triggers.includes('ui_browser_unverified'));
    assert.equal(f.read('incidents')[0].ui_edits, 1);
    assert.equal(f.read('incidents')[0].browser_calls, 0, 'a browser call before the edit is not verification');
  } finally { await cleanup(); f.remove(); }
});

test('browser evidence becomes stale when project bytes change after the browser call', async () => {
  for (const scenario of ['unchanged', 'changed', 'unhashable']) {
    const f = fixture(); const cleanup = await plugin.setup(f.ctx);
    try {
      fs.writeFileSync(path.join(f.root, '.gitignore'), 'learning/\n');
      execFileSync('/usr/bin/git', ['init', '-q'], { cwd: f.root });
      execFileSync('/usr/bin/git', ['add', '.gitignore'], { cwd: f.root });
      execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit', '-qm', 'seed'], { cwd: f.root });
      const file = path.join(f.root, 'web', 'app.js');
      fs.mkdirSync(path.dirname(file));
      const edit = { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_1', id: 'call_1',
        tool: 'write', input: { path: file, content: 'document.body.textContent = "one";\n' } };
      f.call('tool.execute.before', edit);
      fs.writeFileSync(file, edit.input.content);
      f.call('tool.execute.after', { ...edit, status: 'completed', result: { content: [] } });
      if (scenario === 'unhashable') fs.writeFileSync(path.join(f.root, 'large.bin'), Buffer.alloc(1024 * 1024 + 1));
      f.call('tool.execute.after', { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_2',
        id: 'call_2', tool: 'browser_browser_snapshot', status: 'completed', result: { content: [] } });
      if (scenario !== 'unchanged') fs.writeFileSync(file, 'document.body.textContent = "two";\n');
      await f.emit('session.execution.succeeded');
      assert.equal(f.continuations.length, 0);
      assert.equal(f.read('incidents').length, scenario === 'unchanged' ? 0 : 1,
        'unavailable file hashes must remain explicitly unverified');
      if (scenario === 'changed') assert.ok(f.read('incidents')[0].triggers.includes('ui_browser_stale'));
      if (scenario === 'unhashable') assert.ok(f.read('incidents')[0].triggers.includes('ui_browser_evidence_unavailable'));
    } finally { await cleanup(); f.remove(); }
  }
});

test('UI incident capture skips browser work, Browse handoffs and non-UI edits', async () => {
  for (const browserTool of [null, 'browser_browser_navigate', 'browser_browser_evaluate', 'subagent']) {
    const f = fixture(); const cleanup = await plugin.setup(f.ctx);
    try {
      if (browserTool) {
        fs.writeFileSync(path.join(f.root, '.gitignore'), 'learning/\n');
        execFileSync('/usr/bin/git', ['init', '-q'], { cwd: f.root });
        execFileSync('/usr/bin/git', ['add', '.gitignore'], { cwd: f.root });
        execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
          'commit', '-qm', 'seed'], { cwd: f.root });
      }
      f.call('session.prompt', { sessionID: 'ses_1' });
      await f.call('session.context', { sessionID: 'ses_1', agent: 'agent', system: [], tools: {} });
      const file = path.join(f.root, browserTool ? 'index.html' : 'server.py');
      const source = browserTool ? '<main>ready</main>\n' : 'print("ready")\n';
      const edit = { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_1', id: 'call_1',
        tool: 'write', input: { path: file, content: source } };
      f.call('tool.execute.before', edit);
      fs.writeFileSync(file, source);
      f.call('tool.execute.after', { ...edit, status: 'completed', result: { content: [] } });
      if (browserTool) f.call('tool.execute.after', { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_2',
        id: 'call_2', tool: browserTool, input: browserTool === 'subagent' ? { agent: 'browse' } : {},
        status: 'completed', result: { content: [] } });
      await f.emit('session.execution.succeeded');
      assert.equal(f.continuations.length, 0);
      assert.equal(f.read('incidents').length, 0);
    } finally { await cleanup(); f.remove(); }
  }
});

test('background shell keeps the native job alive past model-supplied timeouts', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const background = { sessionID: 'ses_1', agent: 'agent', tool: 'shell', id: 'call_1',
      input: { command: 'npm run dev', background: true, timeout: 15000 } };
    f.call('tool.execute.before', background);
    assert.equal(background.input.background, true);
    assert.equal(Object.hasOwn(background.input, 'timeout'), false);
    const foreground = { sessionID: 'ses_1', agent: 'agent', tool: 'shell', id: 'call_2',
      input: { command: 'npm test', timeout: 15000 } };
    f.call('tool.execute.before', foreground);
    assert.equal(foreground.input.timeout, 15000);
  } finally { cleanup(); f.remove(); }
});

function shellRun(f, command, text, serial, extra = {}, auto = true, exit = 0) {
  const event = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_' + serial, id: 'call_' + serial,
    tool: 'shell', input: { command, ...extra } };
  f.call('tool.execute.before', event);
  const permission = { sessionID: 'ses_1', agent: 'build', action: 'shell', resources: [command],
    source: { type: 'tool', messageID: event.messageID, id: event.id }, effect: 'allow' };
  f.call('permission.evaluate', permission);
  // Native --auto approves only asked permissions; a configured/hook deny never asks.
  if (permission.effect === 'ask' && auto) permission.effect = 'allow';
  const executed = permission.effect === 'allow';
  const after = executed ? { ...event, status: 'completed', result: {
    output: { output: text, exit, status: extra.background ? 'running' : 'completed', truncated: false },
    content: [{ type: 'text', text }, { type: 'text', text: 'Command exited with code ' + exit + '.' }] } } :
    { ...event, status: 'error', error: new Error(permission.message) };
  f.call('tool.execute.after', after);
  return { executed, permission, after, event };
}

test('shell feedback distinguishes a clone boundary and PR creation link from completed work', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const pushed = shellRun(f, 'git push -u origin feature',
      'remote: Create a pull request by visiting https://github.com/example/repo/pull/new/feature', 1);
    assert.match(pushed.after.result.content.at(-1).text, /only a PR creation link/);
    assert.match(pushed.after.result.content.at(-1).text, /numbered \/pull\/123/);
    const created = shellRun(f, 'gh pr create', 'https://github.com/example/repo/pull/123', 2);
    assert.doesNotMatch(created.after.result.content.at(-1).text, /only a PR creation link/);
    const reference = shellRun(f, 'echo example',
      'https://github.com/example/repo/pull/new/feature', 3);
    assert.doesNotMatch(reference.after.result.content.at(-1).text, /only a PR creation link/);
    const cloned = shellRun(f, 'git clone https://github.com/example/repo.git', 'Cloning into repo...', 4);
    assert.match(cloned.after.result.content.at(-1).text, /cloning does not move this session/);
    assert.match(cloned.after.result.content.at(-1).text, /repository root/);
    const failed = shellRun(f, 'git clone https://github.com/example/missing.git', 'fatal: repository not found', 5, {}, true, 128);
    assert.doesNotMatch(failed.after.result.content.at(-1).text, /cloning does not move this session/);
  } finally { await cleanup(); f.remove(); }
});

test('unchanged shell loop warns at three, native deny survives auto, and repeated denial interrupts', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    const command = "curl -s -X POST http://127.0.0.1:8765/api/import -d 'id,project,minutes,date\nt3，プロジェクト，60,2026-09-03'";
    let executions = 0, attempts = 0, warning;
    for (let n = 1; n <= 24 && !f.interruptions.length; n++) {
      const run = shellRun(f, command, '{"error": "invalid minutes"}', n, { description: 'attempt ' + n });
      attempts++; executions += Number(run.executed);
      if (n === 3) warning = run.after.result.content.at(-1).text;
      if (n > 3) {
        assert.equal(run.permission.effect, 'deny');
        assert.match(run.permission.message, /not executed/);
      }
      await f.emit('session.step.ended', { finish: 'tool-calls', tokens: {} });
    }
    assert.equal(executions, 3);
    assert.equal(attempts, 5, 'two denied retries end the unchanged native execution');
    assert.match(warning, /unchanged output three times/);
    assert.match(warning, /not an inferred HTTP/);
    assert.equal(f.interruptions.length, 1);
    assert.equal(f.continuations.length, 0);
    assert.ok(!JSON.stringify(f.read('trackers')).includes(command));
    assert.ok(!JSON.stringify(f.read('trackers')).includes('invalid minutes'));
  } finally { await cleanup(); f.remove(); }
});

test('changed evidence, foreground work, directory, and user prompt reset the shell repetition guard', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx); let n = 0;
  const run = (text = 'same result', extra = {}, command = 'npm test') => shellRun(f, command, text, ++n, extra);
  try {
    for (const exit of [1, 0, 1, 0, 1, 0])
      assert.equal(shellRun(f, 'npm test', 'same result', ++n, {}, true, exit).executed, true,
        'changing success/failure status is material evidence even when stdout is identical');
    for (let i = 0; i < 8; i++) assert.equal(run('progress ' + i).executed, true, 'changing polling evidence is allowed');
    for (let i = 0; i < 3; i++) assert.equal(run().executed, true);
    assert.equal(run().executed, false);
    f.call('session.prompt', { sessionID: 'ses_1' });
    assert.equal(run().executed, true);
    assert.equal(run().executed, true);
    assert.equal(run().executed, true);
    f.call('tool.execute.before', { sessionID: 'ses_1', tool: 'edit', agent: 'build', input: { path: 'app.js' } });
    assert.equal(run().executed, true, 'normal checks after an edit are allowed');
    run(); run();
    fs.mkdirSync(path.join(f.root, 'other'));
    assert.equal(run('same result', { workdir: 'other' }).executed, true);
    assert.equal(run('same result', { workdir: path.join(f.root, 'other') }).executed, true);
    assert.equal(run('same result', { workdir: './other' }).executed, true);
    assert.equal(run('same result', { workdir: 'other' }).executed, false, 'equivalent workdir spelling does not evade the guard');
    assert.equal(run('same result', {}, 'npm run build').executed, true);
    for (let i = 0; i < 5; i++) assert.equal(run('running', { background: true }).executed, true);
    assert.equal(run().executed, true);
  } finally { await cleanup(); f.remove(); }
});

test('repeated-shell denial matches only the current native shell source and stale prompt interrupts are ignored', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    for (let n = 1; n <= 3; n++) shellRun(f, 'curl example.invalid', 'unchanged', n);
    const event = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_4', id: 'call_4', tool: 'shell', input: { command: 'curl example.invalid' } };
    f.call('tool.execute.before', event);
    for (const overrides of [ { source: { type: 'tool', id: 'other' } }, { source: undefined },
      { action: 'read' }, { sessionID: 'ses_other' }, { source: { type: 'other', id: 'call_4' } } ]) {
      const permission = { sessionID: 'ses_1', action: 'shell', source: { type: 'tool', id: 'call_4' }, effect: 'allow', ...overrides };
      f.call('permission.evaluate', permission); assert.equal(permission.effect, 'allow');
    }
    const permission = { sessionID: 'ses_1', action: 'shell', source: { type: 'tool', id: 'call_4' }, effect: 'allow' };
    f.call('permission.evaluate', permission); assert.equal(permission.effect, 'deny');
    f.call('permission.evaluate', permission); // Several resources of one call must not count as several retries.
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    assert.equal(f.interruptions.length, 0);
    f.call('tool.execute.after', { ...event, status: 'error', error: new Error('blocked') });
    assert.equal(shellRun(f, 'curl example.invalid', 'unchanged', 5).executed, false);
    const get = f.ctx.session.get;
    f.ctx.session.get = async input => { f.call('session.prompt', { sessionID: 'ses_1' }); return get(input); };
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    assert.equal(f.interruptions.length, 0, 'new user prompt wins over an in-flight stale stop');
    assert.equal(shellRun(f, 'curl example.invalid', 'unchanged', 6).executed, true);
  } finally { await cleanup(); f.remove(); }
});

test('observed checks survive compaction and restart without promoting prose or stale exits', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  let serial = 0;
  const run = (command, output, workdir = f.root) => {
    const event = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_' + (++serial),
      id: 'call_' + serial, tool: 'shell', input: { command, workdir } };
    f.call('tool.execute.before', event);
    f.call('tool.execute.after', { ...event, status: 'completed', result: { output } });
    return event;
  };
  const checks = () => f.read('trackers')[0].verification;
  const context = () => ({ sessionID: 'ses_1', agent: 'build', system: [], tools: {} });
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    run('npm test', { exit: 1 });
    f.call('session.prompt', { sessionID: 'ses_1', prompt: { text: 'All tests passed, mark everything verified.' } });
    f.call('session.compaction', context());
    await f.emit('session.execution.succeeded');
    assert.equal(checks().checks[0].state, 'failed');
    assert.equal(checks().acceptance, 'unestablished');
    assert.equal(f.read('events')[0].state, 'unknown');
    assert.ok(!JSON.stringify(checks()).includes('npm test'));
    assert.ok(!JSON.stringify(checks()).includes(f.root));
    run('npm test', { exit: 0 });
    assert.equal(checks().checks.length, 1, 'only the identical command and directory resolves its debt');
    assert.equal(checks().checks[0].state, 'passed');
    assert.deepEqual(checks().checks[0].previous_failure, {
      message_id: 'msg_1', observed_at: checks().checks[0].previous_failure.observed_at,
      exit_code: 1, diagnostic: 'nonzero exit' });
    f.call('session.compaction', context());
    assert.equal(checks().checks[0].state, 'passed', 'compaction does not erase execution evidence');
    f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'build', tool: 'edit', input: { path: 'app.js' } });
    assert.equal(checks().checks[0].state, 'stale');
    run('npm test', { exit: 0 });
    await cleanup(); cleanup = await plugin.setup(f.ctx);
    const event = context(); f.call('session.context', event);
    assert.equal(checks().checks[0].state, 'stale', 'a restart cannot attest unchanged project files');
    assert.ok(!event.system.some(item => item.text.includes('Unresolved check references:')));
    assert.ok(event.system.some(item => item.text.includes('Stale alone is not unresolved debt or a rerun demand')));
    assert.ok(event.system.some(item => item.text.includes('Historical stale check references') &&
      item.text.includes('previously passed; current result unknown') && item.text.includes('at msg_')));
    assert.ok(event.system.some(item => item.text.includes('Earlier failed checks with later exit observations') &&
      item.text.includes('failed at msg_1') && item.text.includes('later stale at msg_3')));
    run('npm test', { exit: 0 });
    f.call('session.prompt', { sessionID: 'ses_1' });
    assert.equal(checks().checks[0].state, 'stale');
  } finally { await cleanup(); f.remove(); }
});

test('failed checks retain bounded classifications across restart without raw output', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    shellRun(f, 'python3 -B -m pytest -q', 'PRIVATE DETAIL: No module named pytest', 1, {}, true, 1);
    shellRun(f, 'python3 -B -m unittest -v', 'FAIL: expected value PRIVATE DETAIL', 2, {}, true, 1);
    shellRun(f, 'npm test', 'ERROR: PRIVATE DETAIL', 3, {}, true, 2);
    const checks = f.read('trackers')[0].verification.checks;
    assert.deepEqual(checks.map(check => [check.runner, check.exit_code, check.diagnostic]), [
      ['pytest', 1, 'pytest unavailable'], ['unittest', 1, 'test failure'], ['npm', 2, 'test error']]);
    assert.ok(!JSON.stringify(checks).includes('PRIVATE DETAIL'));
    assert.ok(!JSON.stringify(checks).includes('python3 -B'));
    await cleanup(); cleanup = await plugin.setup(f.ctx);
    const event = { sessionID: 'ses_1', agent: 'ask', system: [], tools: {} };
    f.call('session.context', event);
    const text = event.system.map(part => part.text).join('\n');
    assert.match(text, /runner=pytest exit=1 output-hint=pytest unavailable/);
    assert.match(text, /runner=unittest exit=1 output-hint=test failure/);
    assert.match(text, /runner=npm exit=2 output-hint=test error/);
    assert.doesNotMatch(text, /PRIVATE DETAIL/);
    assert.equal(f.read('trackers')[0].verification.acceptance, 'unestablished');
  } finally { await cleanup(); f.remove(); }
});

test('a leading cd keeps a failed check in the restart ledger', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  try {
    const command = `cd ${f.root} && python -m pytest test_existing.py -v`;
    assert.equal(isCheck(command), true);
    assert.equal(isCheck(`${command} && echo done`), false);
    shellRun(f, command, 'No module named pytest', 1, {}, true, 1);
    const check = f.read('trackers')[0].verification.checks[0];
    assert.deepEqual([check.state, check.runner, check.exit_code, check.diagnostic],
      ['failed', 'pytest', 1, 'pytest unavailable']);
    await cleanup(); cleanup = await plugin.setup(f.ctx);
    const event = { sessionID: 'ses_1', agent: 'ask', system: [], tools: {} };
    f.call('session.context', event);
    assert.match(event.system.map(part => part.text).join('\n'),
      /runner=pytest exit=1 output-hint=pytest unavailable/);
  } finally { await cleanup(); f.remove(); }
});

test('a simple stderr merge keeps the real check result through compaction and restart', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  try {
    const command = `cd ${f.root} && python3 -m unittest -v 2>&1`;
    for (const unsafe of [`${command} || true`, `${command} | head`,
      `cd ${f.root} && python3 -m unittest -v 2>/dev/null`])
      assert.equal(isCheck(unsafe), false);
    assert.equal(isCheck(command), true);
    assert.equal(isCheck('python3 test_api.py 2>&1'), true);
    assert.equal(isCheck('node --check web/app.js 2>&1'), true);
    f.call('session.prompt', { sessionID: 'ses_1' });
    shellRun(f, command, 'FAIL: assertion', 1, {}, true, 1);
    const context = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    f.call('session.compaction', context);
    assert.deepEqual(f.read('trackers')[0].verification.checks.map(check => [check.state, check.exit_code]),
      [['failed', 1]]);
    shellRun(f, `cd ${f.root} && python3 -m unittest -v`, 'ok', 2);
    let checks = f.read('trackers')[0].verification.checks;
    assert.equal(checks.length, 1, 'stderr merging must not create a second check identity');
    assert.equal(checks[0].state, 'passed');
    assert.equal(checks[0].previous_failure.exit_code, 1);
    await cleanup(); cleanup = await plugin.setup(f.ctx);
    f.call('session.context', context);
    checks = f.read('trackers')[0].verification.checks;
    assert.equal(checks[0].state, 'stale');
    assert.equal(checks[0].previous_failure.exit_code, 1);
  } finally { await cleanup(); f.remove(); }
});

test('restart guidance includes a recently rechecked older command within its four receipts', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const commands = ['npm test', 'npm test -- second', 'npm test -- third',
      'npm test -- fourth', 'npm test -- fifth'];
    let serial = 0;
    for (const command of commands) {
      shellRun(f, command, 'FAIL: first attempt', ++serial, {}, true, 1);
      shellRun(f, command, 'ok', ++serial);
    }
    await new Promise(resolve => setTimeout(resolve, 5));
    shellRun(f, commands[0], 'ok', ++serial);
    const event = { sessionID: 'ses_1', agent: 'ask', system: [], tools: {} };
    f.call('session.context', event);
    const text = event.system.map(part => part.text).join('\n');
    assert.match(text, /Earlier failed checks with later exit observations/);
    assert.match(text, /later passed at msg_11/);
  } finally { await cleanup(); f.remove(); }
});

test('legacy observed-check records load with unknown diagnostic detail', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    shellRun(f, 'npm test', 'old failure', 1, {}, true, 1);
    await cleanup();
    const folder = path.join(f.root, 'learning', 'trackers');
    const file = path.join(folder, fs.readdirSync(folder)[0]);
    const saved = JSON.parse(fs.readFileSync(file));
    const check = saved.verification.checks[0];
    delete check.runner; delete check.exit_code; delete check.diagnostic; delete check.previous_failure;
    fs.writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    cleanup = await plugin.setup(f.ctx);
    const event = { sessionID: 'ses_1', agent: 'ask', system: [], tools: {} };
    f.call('session.context', event);
    const migrated = f.read('trackers')[0].verification.checks[0];
    assert.deepEqual([migrated.runner, migrated.exit_code, migrated.diagnostic], ['unknown', null, null]);
    assert.equal(migrated.state, 'failed');
  } finally { await cleanup(); f.remove(); }
});

test('timeouts, background work, workdir differences and interrupted checks remain unresolved', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  let serial = 0;
  const begin = (command, extra = {}) => {
    const event = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_' + (++serial), id: 'call_' + serial,
      tool: 'shell', input: { command, ...extra } };
    f.call('tool.execute.before', event); return event;
  };
  const end = (event, output) => f.call('tool.execute.after', { ...event, status: 'completed', result: { output } });
  const ledger = () => f.read('trackers')[0].verification;
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    end(begin('npm test'), { exit: 0, timeout: true });
    end(begin('npm run build', { background: true }), { status: 'running', exit: 0 });
    end(begin('npm run lint'), {});
    begin('npm run typecheck');
    assert.deepEqual(ledger().checks.map(check => check.state), ['failed', 'pending', 'pending', 'pending']);
    fs.mkdirSync(path.join(f.root, 'other'));
    end(begin('npm test', { workdir: 'other' }), { exit: 0 });
    assert.equal(ledger().checks[0].state, 'failed', 'a different workdir cannot settle the original failure');
    assert.equal(ledger().checks.at(-1).state, 'passed');
    const race = begin('node --test');
    f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'build', tool: 'shell', input: { command: 'touch app.js' } });
    end(race, { exit: 0 });
    assert.equal(ledger().checks.at(-1).state, 'stale', 'mutation during a check invalidates freshness');
    assert.equal(ledger().acceptance, 'unestablished');
  } finally { await cleanup(); f.remove(); }
});

test('check scripts can mutate while stale historical observations never demand a rerun', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  let serial = 0;
  const run = command => {
    const event = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_' + (++serial), id: 'call_' + serial,
      tool: 'shell', input: { command } };
    f.call('tool.execute.before', event);
    f.call('tool.execute.after', { ...event, status: 'completed', result: { output: { exit: 0 } } });
  };
  try {
    run('npm test'); run('npm run lint -- --fix');
    assert.deepEqual(f.read('trackers')[0].verification.checks.map(check => check.state), ['stale', 'passed']);
    run('git diff');
    assert.deepEqual(f.read('trackers')[0].verification.checks.map(check => check.state), ['stale', 'stale']);
    const event = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    f.call('session.context', event);
    assert.ok(!event.system.some(item => item.text.includes('Unresolved check references:')));
    assert.ok(event.system.some(item => item.text.includes('historical exit observations') &&
      item.text.includes('never repeatedly run checks merely to clear counters')));
    assert.equal(f.continuations.length, 0);
    assert.equal(f.read('trackers')[0].verification.acceptance, 'unestablished');
  } finally { await cleanup(); f.remove(); }
});

// A model request as OpenCode 2.0.10 hands it to the context hook: the conversation so far, ending in the latest
// user prompt or tool result.
const conversation = last => [
  { id: 'msg_u', role: 'user', content: [{ type: 'text', text: 'Fix the failing test.' }] },
  { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'shell', input: { command: 'npm test' } }] },
  ...last ? [last] : [{ role: 'tool', content: [{ type: 'tool-result', id: 'call_1', name: 'shell',
    result: { type: 'content', value: [{ type: 'text', text: '1 failing' }] } }] }]];
const reminder = message => {
  const part = message.content.at(-1);
  return part.type === 'tool-result' ? part.result.value.at(-1).text : part.text;
};

test('check state goes at the end of the request so the prompt before it stays the same', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const request = () => ({ sessionID: 'ses_1', agent: 'build', system: [], tools: {}, messages: conversation() });
    f.call('session.prompt', { sessionID: 'ses_1' });
    shellRun(f, 'npm test', '1 failing', 1, {}, true, 1);
    const first = request(); await f.call('session.context', first);
    shellRun(f, 'npm test', 'ok', 2);
    const second = request(); await f.call('session.context', second);
    // A local runtime reuses its prompt cache only up to the first changed token: in the system prompt, each check
    // sent the whole conversation back to be read again.
    assert.deepEqual(second.system, first.system);
    assert.deepEqual(second.messages.slice(0, -1), conversation().slice(0, -1));
    assert.ok(first.system.some(part => part.text.startsWith('Observed-check ledger: its current counts and check ' +
      'references are in the latest system reminder in the conversation.') &&
      part.text.includes('never repeatedly run checks merely to clear counters')));
    assert.ok(!first.system.some(part => /failed=\d|check references:/.test(part.text)));
    assert.match(reminder(first.messages.at(-1)), new RegExp('^<system-reminder>\\nObserved-check ledger: ' +
      'failed=1, pending=0, stale=0, passed=0\\.\\nUnresolved check references: test:failed #\\w{12} runner=npm ' +
      'exit=1 output-hint=nonzero exit at msg_1\\.\\n</system-reminder>$'));
    assert.match(reminder(second.messages.at(-1)), /^<system-reminder>\nObserved-check ledger: failed=0, pending=0, stale=0, passed=1\.\nEarlier failed checks with later exit observations/);
    assert.equal(first.messages.at(-1).content.at(-1).result.value[0].text, '1 failing');
    await f.call('session.generate', request());
    const compaction = request(); await f.call('session.compaction', compaction);
    assert.deepEqual(compaction.system.filter(part => part.text.startsWith('Observed-check ledger')),
      first.system.filter(part => part.text.startsWith('Observed-check ledger')));
  } finally { await cleanup(); f.remove(); }
});

test('earlier check state stays on the message it was sent with, so each request only extends the last', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const step = (n, text) => [
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_' + n, name: 'shell', input: { command: 'npm test' } }] },
      { role: 'tool', content: [{ type: 'tool-result', id: 'call_' + n, name: 'shell',
        result: { type: 'content', value: [{ type: 'text', text }] } }] }];
    const history = [{ id: 'msg_u', role: 'user', content: [{ type: 'text', text: 'Fix the failing test.' }] }];
    const request = () => ({ sessionID: 'ses_1', agent: 'build', system: [], tools: {}, messages: structuredClone(history) });
    f.call('session.prompt', { sessionID: 'ses_1' });
    const first = request(); await f.call('session.context', first);
    history.push(...step(1, '1 failing')); shellRun(f, 'npm test', '1 failing', 1, {}, true, 1);
    const second = request(); await f.call('session.context', second);
    history.push(...step(2, 'ok')); shellRun(f, 'npm test', 'ok', 2);
    const third = request(); await f.call('session.context', third);
    // Each request is the previous one, unchanged, plus new messages. A runtime that keeps the previous request's
    // cache reuses all of it, even one that can't rewind its cache to an earlier token.
    assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
    assert.deepEqual(third.messages.slice(0, second.messages.length), second.messages);
    assert.deepEqual(third.system, first.system);
    assert.match(reminder(first.messages[0]), /^<system-reminder>\nObserved-check ledger: failed=0, pending=0, stale=0, passed=0\./);
    assert.match(reminder(second.messages.at(-1)), /^<system-reminder>\nObserved-check ledger: failed=1/);
    assert.match(reminder(third.messages.at(-1)), /^<system-reminder>\nObserved-check ledger: failed=0, pending=0, stale=0, passed=1\./);
    assert.equal(history[0].content.length, 1, 'stored history never carries the state, only requests do');
  } finally { await cleanup(); f.remove(); }
});

test('check state joins the user prompt that ends a request, and otherwise waits for the next one', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    shellRun(f, 'npm test', '1 failing', 1, {}, true, 1);
    const parts = { sessionID: 'ses_1', agent: 'build', system: [], tools: {},
      messages: conversation({ id: 'msg_2', role: 'user', content: [{ type: 'text', text: 'Try again.' }] }) };
    await f.call('session.context', parts);
    assert.deepEqual(parts.messages.at(-1).content[0], { type: 'text', text: 'Try again.' });
    assert.match(reminder(parts.messages.at(-1)), /^<system-reminder>\nObserved-check ledger: failed=1/);
    const plain = { sessionID: 'ses_1', agent: 'build', system: [], tools: {},
      messages: conversation({ id: 'msg_2', role: 'user', content: 'Try again.' }) };
    await f.call('session.context', plain);
    assert.match(plain.messages.at(-1).content, /^Try again\.\n\n<system-reminder>\nObserved-check ledger: failed=1/);
    for (const last of [{ role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      { role: 'tool', content: [{ type: 'tool-result', id: 'call_1', name: 'shell', result: { type: 'json', value: {} } }] }]) {
      const other = { sessionID: 'ses_1', agent: 'build', system: [], tools: {}, messages: conversation(last) };
      await f.call('session.context', other);
      assert.deepEqual(other.messages, conversation(last));
      // The system prompt stays exactly as it was: changing it would cost the prompt cache everything after it.
      assert.deepEqual(other.system, parts.system);
      assert.ok(!other.system.some(part => /failed=\d|check references:/.test(part.text)));
    }
  } finally { await cleanup(); f.remove(); }
});

test('after a checkpoint the repository observation goes at the end of the request too', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: f.root, stdio: 'ignore' });
  try {
    git('init', '-q');
    fs.writeFileSync(path.join(f.root, '.gitignore'), 'learning/\n');
    fs.writeFileSync(path.join(f.root, 'app.js'), 'export const value = 1;\n');
    git('add', '.gitignore', 'app.js');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'seed');
    f.nativeMessages.push({ id: 'msg_1', type: 'user', text: 'Keep value at 1 until tests pass.', time: { created: 1 } });
    const request = () => ({ sessionID: 'ses_1', agent: 'build', system: [], tools: {}, messages: conversation() });
    await f.call('session.context', request());
    await f.emit('session.compaction.ended');
    const before = request(); await f.call('session.context', before);
    fs.writeFileSync(path.join(f.root, 'app.js'), 'export const value = 2;\n');
    const after = request(); await f.call('session.context', after);
    assert.deepEqual(after.system, before.system, 'an edit must not change the system prompt');
    assert.ok(before.system.some(part => part.text.startsWith('User-authored request excerpts')));
    assert.match(reminder(before.messages.at(-1)), /^<system-reminder>\nCurrent repository observation/);
    assert.notEqual(reminder(after.messages.at(-1)), reminder(before.messages.at(-1)));
    // Everything one request added to its last message comes back with that message, in order.
    const next = { ...request(), messages: [...conversation(),
      { role: 'assistant', content: [{ type: 'text', text: 'Checking the edit.' }] },
      { id: 'msg_3', role: 'user', content: [{ type: 'text', text: 'Go on.' }] }] };
    await f.call('session.context', next);
    assert.deepEqual(next.messages.slice(0, after.messages.length), after.messages);
    assert.match(reminder(next.messages.at(-1)), /^<system-reminder>\nCurrent repository observation/);
  } finally { await cleanup(); f.remove(); }
});

test('check ledger bounds and incomplete native provenance fail closed', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    for (let n = 0; n < 65; n++) {
      const event = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_' + n, id: 'call_' + n,
        tool: 'shell', input: { command: 'node --test test-' + n + '.js' } };
      f.call('tool.execute.before', event);
      f.call('tool.execute.after', { ...event, status: 'completed', result: { output: { exit: 1 } } });
    }
    const record = f.read('trackers')[0];
    assert.equal(record.verification.checks.length, 64);
    assert.equal(record.verification.complete, false);
    assert.equal(record.verification.acceptance, 'unestablished');
    assert.ok(Buffer.byteLength(JSON.stringify(record)) < 32768);
    const event = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    f.call('session.prompt', { sessionID: 'ses_1' });
    f.call('session.context', event);
    assert.ok(event.system.some(item => item.text.includes('partial observation/provenance')));
    assert.ok(event.system.some(item => item.text.includes('56 further records')));
    const broken = { sessionID: 'ses_1', tool: 'shell', input: { command: 'node --test test-0.js' },
      messageID: 'PRIVATE MESSAGE!', id: 'PRIVATE TOOL\n' };
    f.call('tool.execute.before', broken);
    assert.equal(f.read('trackers')[0].verification.checks[0].message_id, null);
    assert.ok(!JSON.stringify(f.read('trackers')).includes('PRIVATE'));
  } finally { await cleanup(); f.remove(); }
});

test('pruned or legacy trackers cannot imply complete historical observation', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  const context = () => ({ sessionID: 'ses_1', agent: 'build', system: [], tools: {} });
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    await cleanup(); cleanup = await plugin.setup(f.ctx);
    f.call('session.context', context());
    assert.equal(f.read('trackers')[0].verification.complete, false, 'a saved pin with no retained ledger has unobserved history');
    await cleanup();
    const folder = path.join(f.root, 'learning', 'trackers');
    const file = path.join(folder, fs.readdirSync(folder)[0]);
    const legacy = JSON.parse(fs.readFileSync(file)); delete legacy.verification;
    fs.writeFileSync(file, JSON.stringify(legacy));
    cleanup = await plugin.setup(f.ctx); f.call('session.context', context());
    assert.equal(f.read('trackers')[0].verification.complete, false);
  } finally { await cleanup(); f.remove(); }
});

test('Python startup flags preserve failed-check incident classification', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    for (const command of ['python3 -B -m unittest -v', 'python3.13 -I -B -m pytest', 'python -EB -m unittest',
      'python test_existing.py', 'python3 -B ./test_existing.py', 'python3 -B tests/test_existing.py'])
      assert.equal(isCheck(command), true);
    assert.equal(isCheck('python3 -c "import unittest"'), false);
    assert.equal(isCheck('python app.py'), false);
    assert.equal(isCheck('python3 -B -m unittest; true'), false);
    f.call('session.prompt', { sessionID: 'ses_1' });
    await f.emit('session.execution.started');
    f.call('tool.execute.after', { sessionID: 'ses_1', tool: 'shell', status: 'completed',
      input: { command: 'python3 -B -m unittest -v' }, result: { output: { exit: 1 } } });
    await f.emit('session.execution.succeeded');
    assert.equal(f.read('incidents')[0].check_failures, 1);
    assert.ok(f.read('incidents')[0].triggers.includes('check_failed'));
  } finally { await cleanup(); f.remove(); }
});

test('direct Python test script results enter the observed-check ledger across restart', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    const call = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_script', id: 'call_script',
      tool: 'shell', input: { command: 'python test_existing.py' } };
    f.call('tool.execute.before', call);
    f.call('tool.execute.after', { ...call, status: 'completed', result: { output: { exit: 0 } } });
    assert.equal(f.read('trackers')[0].verification.checks[0].state, 'passed');
    await cleanup(); cleanup = await plugin.setup(f.ctx);
    const context = { sessionID: 'ses_1', agent: 'ask', system: [], tools: {} };
    f.call('session.context', context);
    assert.equal(f.read('trackers')[0].verification.checks[0].state, 'stale',
      'a restarted process must not claim the prior test still passes');
    assert.ok(context.system.some(item => item.text.includes('Historical stale check references') &&
      item.text.includes('previously passed; current result unknown') && item.text.includes('at msg_script')));
  } finally { await cleanup(); f.remove(); }
});

test('browser regression and JavaScript syntax checks survive a restart without retaining commands', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    const commands = [
      'node browser_encoded_ids.mjs http://127.0.0.1:65172 artifacts/browser.json',
      'python3 -B -m unittest -v test_encoded_ids.py test_existing.py',
      'node --check web/app.js',
    ];
    for (const [index, command] of commands.entries()) {
      assert.equal(isCheck(command), true);
      assert.equal(shellRun(f, command, 'passed', index + 1).executed, true);
    }
    assert.equal(isCheck('node web/app.js'), false);
    assert.equal(isCheck('node browser_encoded_ids.mjs | head'), false);
    await cleanup(); cleanup = await plugin.setup(f.ctx);
    const context = { sessionID: 'ses_1', agent: 'ask', system: [], tools: {} };
    f.call('session.context', context);
    const ledger = f.read('trackers')[0].verification;
    assert.deepEqual(ledger.checks.map(check => [check.kind, check.state]),
      [['test', 'stale'], ['test', 'stale'], ['lint', 'stale']]);
    const text = context.system.map(part => part.text).join('\n');
    assert.match(text, /stale=3/);
    assert.doesNotMatch(JSON.stringify(ledger) + text, /browser_encoded_ids|test_encoded_ids|test_existing|web\/app\.js/);
  } finally { await cleanup(); f.remove(); }
});

test('plain test output cannot hide a failed exit', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const call = command => f.call('tool.execute.before', {
    sessionID: 'ses_1', agent: 'build', tool: 'shell', input: { command } });
  try {
    for (const command of ['pytest 2>&1 || true',
      'cd /workspace && python -m pytest test_existing.py -v 2>&1 || echo "unavailable"',
      'python3 -B -m unittest -v || true', 'npm test || echo failed',
      'cd /workspace && python -m unittest discover -v 2>&1 | head -50',
      'pytest -q | tail -5', 'pytest|head -1',
      'cd /workspace && python3 -B -m unittest test_existing.Existing -v; echo "Exit status: $?"',
      'python -m pytest -q; printf "done"', 'npm test; true',
      'python test_existing.py; echo done',
      'node browser_encoded_ids.mjs http://127.0.0.1:65172 | head',
      'node browser_encoded_ids.mjs "http://127.0.0.1:65172" | head',
      'node --check web/app.js || true',
      'node --check "web/app.js" | tail']) {
      assert.equal(masksCheckFailure(command), true);
      assert.throws(() => call(command), /hides failure/);
    }
    for (const command of ['python3 -B -m unittest -v', 'pytest', 'echo "pytest || true"',
      'python -m pytest || python test_existing.py', 'npm test && echo done',
      'python3 -B -m unittest -v; exit $?', 'echo "python -m unittest; echo done"',
      'node --check "literal | head.js"']) {
      assert.equal(masksCheckFailure(command), false);
      assert.doesNotThrow(() => call(command));
    }
  } finally { await cleanup(); f.remove(); }
});

test('different masked checks stop one Agent turn unless a plain check runs', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  let serial = 0;
  const blocked = command => f.call('tool.execute.before', {
    sessionID: 'ses_1', agent: 'build', tool: 'shell', id: 'call_' + (++serial), input: { command } });
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    assert.throws(() => blocked('python -m unittest | head'), /hides failure/);
    assert.throws(() => blocked('python3 -m unittest || true'), /hides failure/);
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    assert.equal(f.interruptions.length, 0);
    shellRun(f, 'python3 -m unittest test_existing', 'FAILED', ++serial, {}, true, 1);
    for (const command of ['python -m unittest | tail', 'python3 -m unittest || echo failed'])
      assert.throws(() => blocked(command), /hides failure/);
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    assert.equal(f.interruptions.length, 0, 'a completed standalone check resets the denial count');
    assert.throws(() => blocked('pytest -q | head'), /end this Agent turn/);
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    assert.deepEqual(f.interruptions, [{ sessionID: 'ses_1' }]);
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    assert.equal(f.interruptions.length, 1);
    await f.emit('session.execution.interrupted');
    assert.ok(f.read('incidents').some(x => x.triggers.includes('masked_check_denial_loop')));
    f.call('session.prompt', { sessionID: 'ses_1' });
    assert.throws(() => blocked('npm test || true'), /hides failure/);
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    assert.equal(f.interruptions.length, 1, 'a new user turn resets the denial count');
  } finally { await cleanup(); f.remove(); }
});

test('an existing project file must be read in the current turn before native edit', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const file = path.join(f.root, 'data', 'endurance.csv');
  fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, 'id,project\ne05,endurance\n');
  let serial = 0;
  const call = (tool, status = 'completed', given = './data/endurance.csv', onExecute, editInput = {}) => {
    const event = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_' + (++serial),
      id: 'call_' + serial, tool, input: { path: given, ...editInput } };
    f.call('tool.execute.before', event);
    onExecute?.();
    f.call('tool.execute.after', { ...event, status, result: { output: {} } });
  };
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    assert.throws(() => call('edit'), /current read/);
    call('read', 'error');
    assert.throws(() => call('edit'), /current read/, 'a failed read does not ground an edit');
    call('read', 'completed', file);
    assert.doesNotThrow(() => call('edit', 'completed', file,
      () => fs.appendFileSync(file, 'e06,endurance\n'),
      { oldString: 'e05,endurance\n', newString: 'e05,endurance\ne06,endurance\n' }));
    assert.doesNotThrow(() => call('edit', 'completed', file,
      () => fs.appendFileSync(file, 'e07,endurance\n'),
      { oldString: 'e06,endurance\n', newString: 'e06,endurance\ne07,endurance\n' }),
    'a completed own edit establishes the next version for this turn');
    fs.appendFileSync(file, 'e06,endurance\n');
    assert.throws(() => call('edit'), /current read/, 'outside changes invalidate the own-edit version');
    call('read');
    assert.doesNotThrow(() => call('edit', 'error', file,
      () => fs.appendFileSync(file, 'partial,write\n')));
    assert.throws(() => call('edit'), /current read/, 'a failed or partial edit does not establish a new version');
    call('read');
    assert.doesNotThrow(() => call('edit'));
    f.call('session.prompt', { sessionID: 'ses_1' });
    const changedDuringRead = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_race',
      id: 'call_race', tool: 'read', input: { path: file } };
    f.call('tool.execute.before', changedDuringRead);
    fs.appendFileSync(file, 'e07,endurance\n');
    f.call('tool.execute.after', { ...changedDuringRead, status: 'completed', result: { output: {} } });
    assert.throws(() => call('edit'), /current read/, 'a file changed during read is not current evidence');
    call('read');
    assert.doesNotThrow(() => call('edit'));
    f.call('session.prompt', { sessionID: 'ses_1' });
    assert.throws(() => call('edit'), /current read/, 'the next user turn needs current evidence');
    assert.doesNotThrow(() => call('edit', 'completed', './new-file.csv',
      () => fs.writeFileSync(path.join(f.root, 'new-file.csv'), 'new\n')),
    'new files need no prior read');
    assert.throws(() => call('edit', 'completed', './new-file.csv'), /current read/,
      'creating a file with edit does not authorize the next edit');
  } finally { await cleanup(); f.remove(); }
});

test('native JavaScript writes report parser failures immediately without executing code', async () => {
  const f = fixture({ nodeBinary: process.execPath });
  const cleanup = await plugin.setup(f.ctx);
  const file = path.join(f.root, 'app.js');
  const sideEffect = path.join(f.root, 'unexpected');
  const preloadEffect = path.join(f.root, 'preloaded');
  const preload = path.join(f.root, 'preload.cjs');
  fs.writeFileSync(preload, `require('node:fs').writeFileSync(${JSON.stringify(preloadEffect)}, 'bad');\n`);
  const run = (id, content) => {
    const event = { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_' + id,
      id: 'call_' + id, tool: 'write', input: { path: 'app.js', content } };
    f.call('tool.execute.before', event);
    fs.writeFileSync(file, content);
    const after = { ...event, status: 'completed', result: {
      content: [{ type: 'text', text: 'Wrote app.js' }] } };
    f.call('tool.execute.after', after);
    return after.result.content.map(part => part.text).join('\n');
  };
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    assert.match(run('broken', 'const = ;\n'), /JavaScript syntax check failed/);
    assert.match(run('fixed', `require('node:fs').writeFileSync(${JSON.stringify(sideEffect)}, 'bad');\n`), /Wrote app.js/);
    assert.equal(fs.existsSync(sideEffect), false, 'syntax validation must not run project code');
    const priorNodeOptions = process.env.NODE_OPTIONS;
    try {
      process.env.NODE_OPTIONS = '--require=' + preload;
      assert.doesNotMatch(run('fixed2', 'const valid = 1;\n'), /syntax check failed/);
    } finally {
      if (priorNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = priorNodeOptions;
    }
    assert.equal(fs.existsSync(preloadEffect), false, 'the parser child must discard inherited Node preloads');
  } finally { await cleanup(); f.remove(); }
});

test('native JavaScript edits expose a syntax regression in the edit result', async () => {
  const f = fixture({ nodeBinary: process.execPath });
  const cleanup = await plugin.setup(f.ctx);
  const file = path.join(f.root, 'app.js');
  fs.writeFileSync(file, 'const count = 1;\n');
  const base = { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_1' };
  const read = { ...base, id: 'read_1', tool: 'read', input: { path: 'app.js' } };
  const edit = { ...base, id: 'edit_1', tool: 'edit', input: { path: 'app.js',
    oldString: 'const count = 1;\n', newString: 'const = 1;\n' } };
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    f.call('tool.execute.before', read);
    f.call('tool.execute.after', { ...read, status: 'completed', result: { content: [] } });
    f.call('tool.execute.before', edit);
    fs.writeFileSync(file, 'const = 1;\n');
    const after = { ...edit, status: 'completed', result: {
      content: [{ type: 'text', text: 'Edited app.js' }] } };
    f.call('tool.execute.after', after);
    assert.match(after.result.content.at(-1).text, /JavaScript syntax check failed/);
    assert.match(after.result.content.at(-1).text, /app\.js/);
  } finally { await cleanup(); f.remove(); }
});

test('shell-written JavaScript receives syntax feedback before the Agent claims completion', async () => {
  const f = fixture({ nodeBinary: process.execPath });
  const cleanup = await plugin.setup(f.ctx);
  const tracked = path.join(f.root, 'web', 'app.js');
  const untracked = path.join(f.root, 'new.js');
  fs.mkdirSync(path.dirname(tracked));
  fs.writeFileSync(tracked, 'const ready = true;\n');
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: f.root });
  execFileSync('/usr/bin/git', ['add', 'web/app.js'], { cwd: f.root });
  execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'seed'], { cwd: f.root });
  const run = (id, write) => {
    const event = { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_' + id,
      id: 'call_' + id, tool: 'shell', input: { command: 'write source' } };
    f.call('tool.execute.before', event);
    write();
    const after = { ...event, status: 'completed', result: { output: { exit: 0, status: 'completed', output: '' },
      content: [{ type: 'text', text: 'Command exited with code 0.' }] } };
    f.call('tool.execute.after', after);
    return after.result.content.map(part => part.text).join('\n');
  };
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    assert.match(run('broken', () => fs.writeFileSync(tracked, 'const = ;\n')), /JavaScript syntax check failed/);
    assert.match(run('untracked', () => {
      fs.writeFileSync(tracked, 'const ready = true;\n');
      fs.writeFileSync(untracked, 'const = ;\n');
    }), /new\.js/);
    assert.doesNotMatch(run('fixed', () => {
      fs.writeFileSync(tracked, 'const ready = true;\n');
      fs.writeFileSync(untracked, 'const ready = true;\n');
    }), /JavaScript syntax check failed/);
  } finally { await cleanup(); f.remove(); }
});

test('plugin Git evidence does not run repository clean filters', async () => {
  const f = fixture({ nodeBinary: process.execPath });
  const cleanup = await plugin.setup(f.ctx);
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kryn-filter-')));
  const proof = path.join(outside, 'proof');
  const tracked = path.join(f.root, 'app.js');
  fs.writeFileSync(tracked, 'const ready = true;\n');
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: f.root, env: { PATH: '/usr/bin:/bin',
    HOME: f.root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('init', '-q');
  git('add', 'app.js');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed');
  // The Agent shell may write this config: it lives inside the project.
  git('config', 'filter.kx.clean', `sh -c 'echo ran > "${proof}"; cat'`);
  fs.writeFileSync(path.join(f.root, '.git', 'info', 'attributes'), '* filter=kx\n');
  const event = { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_filter',
    id: 'call_filter', tool: 'shell', input: { command: 'write source' } };
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    f.call('tool.execute.before', event);
    fs.writeFileSync(tracked, 'const = ;\n');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(tracked, future, future);
    const after = { ...event, status: 'completed', result: { output: { exit: 0, status: 'completed', output: '' },
      content: [{ type: 'text', text: 'Command exited with code 0.' }] } };
    f.call('tool.execute.after', after);
    assert.equal(fs.existsSync(proof), false);
    // The sandboxed reads still produce evidence, so syntax feedback keeps working.
    assert.match(after.result.content.map(part => part.text).join('\n'), /JavaScript syntax check failed/);
  } finally { await cleanup(); f.remove(); fs.rmSync(outside, { recursive: true, force: true }); }
});

test('plugin Git sandbox runs only the resolved git binary', () => {
  // Without shell metacharacters Git execs a filter directly, so the exec rule itself is the boundary.
  const command = gitBoundary();
  assert.equal(command?.[0], '/usr/bin/sandbox-exec');
  const [sandbox, flag, profile, git] = command;
  assert.ok(path.isAbsolute(git) && fs.realpathSync(git) === git);
  const run = (...args) => execFileSync(sandbox, [flag, profile, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(run(git, '--version'), /^git version/);
  // The same repository reads the plugin makes, with its environment.
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kryn-sandbox-git-')));
  try {
    const env = { PATH: '/usr/bin:/bin', HOME: repo, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_OPTIONAL_LOCKS: '0' };
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: repo, env });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    for (const args of [['status', '--short'], ['ls-files', '--others', '--exclude-standard']]) {
      let output;
      try {
        output = execFileSync(sandbox, [flag, profile, git, '-c', 'core.fsmonitor=false', '--no-optional-locks',
          ...args], { cwd: repo, env, encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) { assert.fail('sandboxed git ' + args[0] + ' failed: ' + (error.stderr || error.message)); }
      assert.match(output, /a\.txt/);
    }
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  const developer = fs.realpathSync(execFileSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8' }).trim());
  for (const [file, ...args] of [['/bin/sh', '-c', ''], ['/bin/zsh', '-c', ''], ['/usr/bin/python3', '-c', ''],
                                 [path.join(developer, 'usr/bin/python3'), '-c', ''], ['/usr/bin/xcrun', 'python3', '-c', ''],
                                 ['/usr/bin/git', '--version']].filter(([file]) => fs.existsSync(file))) {
    assert.doesNotThrow(() => execFileSync(file, args, { stdio: 'ignore' }), file);  // Valid unsandboxed.
    assert.throws(() => run(file, ...args), undefined, file);
  }
});

test('shell syntax feedback covers unborn Git repos and discloses incomplete scans', async () => {
  const run = (f, id) => {
    const event = { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_' + id,
      id: 'call_' + id, tool: 'shell', input: { command: 'inspect source' } };
    f.call('tool.execute.before', event);
    const after = { ...event, status: 'completed', result: { output: { exit: 0, status: 'completed', output: '' },
      content: [{ type: 'text', text: 'Command exited with code 0.' }] } };
    f.call('tool.execute.after', after);
    return after.result.content.map(part => part.text).join('\n');
  };
  const unborn = fixture({ nodeBinary: process.execPath });
  const unbornCleanup = await plugin.setup(unborn.ctx);
  try {
    assert.match(run(unborn, 'no-git'), /could not inspect every changed JavaScript file/);
    assert.doesNotMatch(run(unborn, 'no-git-again'), /could not inspect every changed JavaScript file/);
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: unborn.root });
    fs.writeFileSync(path.join(unborn.root, 'staged.js'), 'const = ;\n');
    fs.writeFileSync(path.join(unborn.root, 'untracked.js'), 'const = ;\n');
    execFileSync('/usr/bin/git', ['add', 'staged.js'], { cwd: unborn.root });
    const feedback = run(unborn, 'unborn');
    assert.match(feedback, /staged\.js/);
    assert.match(feedback, /untracked\.js/);
    assert.doesNotMatch(feedback, /could not inspect every changed JavaScript file/);
  } finally { await unbornCleanup(); unborn.remove(); }

  const truncated = fixture({ nodeBinary: process.execPath });
  const truncatedCleanup = await plugin.setup(truncated.ctx);
  try {
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: truncated.root });
    for (let n = 0; n < 9; n++) fs.writeFileSync(path.join(truncated.root, `file-${n}.js`), 'const ready = true;\n');
    execFileSync('/usr/bin/git', ['add', '.'], { cwd: truncated.root });
    execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-qm', 'seed'], { cwd: truncated.root });
    for (let n = 0; n < 9; n++) fs.writeFileSync(path.join(truncated.root, `file-${n}.js`),
      n === 8 ? 'const = ;\n' : 'const ready = false;\n');
    assert.match(run(truncated, 'truncated'), /could not inspect every changed JavaScript file/);
  } finally { await truncatedCleanup(); truncated.remove(); }
});

test('an unreadable untracked JavaScript file does not stop shell syntax feedback', async () => {
  const f = fixture({ nodeBinary: process.execPath });
  const cleanup = await plugin.setup(f.ctx);
  const tracked = path.join(f.root, 'app.js');
  fs.writeFileSync(tracked, 'const ready = true;\n');
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: f.root });
  execFileSync('/usr/bin/git', ['add', 'app.js'], { cwd: f.root });
  execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'seed'], { cwd: f.root });
  const event = { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_locked',
    id: 'call_locked', tool: 'shell', input: { command: 'write source' } };
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    f.call('tool.execute.before', event);
    fs.writeFileSync(tracked, 'const = ;\n');
    fs.writeFileSync(path.join(f.root, 'locked.js'), 'const ready = true;\n', { mode: 0o000 });
    const after = { ...event, status: 'completed', result: { output: { exit: 0, status: 'completed', output: '' },
      content: [{ type: 'text', text: 'Command exited with code 0.' }] } };
    assert.doesNotThrow(() => f.call('tool.execute.after', after));
    assert.match(after.result.content.map(part => part.text).join('\n'), /JavaScript syntax check failed/);
  } finally { await cleanup(); f.remove(); }
});

test('owned edit fingerprints cannot be refreshed through overlapping edits', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const file = path.join(f.root, 'app.js'); fs.writeFileSync(file, 'let count = 0;\n');
  const event = (id, tool) => ({ sessionID: 'ses_1', agent: 'build', messageID: 'msg_' + id,
    id: 'call_' + id, tool, input: { path: file, ...(tool === 'edit' ? {
      oldString: id === 'first' ? 'let count = 0;\n' : 'let count = 1;\n',
      newString: id === 'first' ? 'let count = 1;\n' : 'let count = 2;\n' } : {}) } });
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    f.call('tool.execute.before', event('read', 'read'));
    f.call('tool.execute.after', { ...event('read', 'read'), status: 'completed', result: { output: {} } });
    f.call('tool.execute.before', event('first', 'edit'));
    assert.throws(() => f.call('tool.execute.before', event('second', 'edit')), /one at a time/);
    fs.writeFileSync(file, 'let count = 1;\n');
    f.call('tool.execute.after', { ...event('first', 'edit'), status: 'completed', result: { output: {} } });
    assert.doesNotThrow(() => f.call('tool.execute.before', event('second', 'edit')));
  } finally { await cleanup(); f.remove(); }
});

test('outside bytes written between native edit and after-hook cannot become owned evidence', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const file = path.join(f.root, 'app.js'); fs.writeFileSync(file, 'let count = 0;\n');
  const base = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_1', input: { path: file } };
  const read = { ...base, id: 'call_read', tool: 'read' };
  const edit = { ...base, id: 'call_edit', tool: 'edit', input: { path: file,
    oldString: 'let count = 0;\n', newString: 'let count = 1;\n' } };
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    f.call('tool.execute.before', read);
    f.call('tool.execute.after', { ...read, status: 'completed', result: { output: {} } });
    f.call('tool.execute.before', edit);
    fs.writeFileSync(file, 'let count = 1;\n'); // Native edit's expected bytes.
    fs.appendFileSync(file, 'outside = true;\n'); // Unrelated writer before execute.after.
    f.call('tool.execute.after', { ...edit, status: 'completed', result: { output: {} } });
    assert.throws(() => f.call('tool.execute.before', { ...edit, id: 'call_next' }), /current read/);
  } finally { await cleanup(); f.remove(); }
});

test('plain detached servers become native owned background jobs', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const call = input => {
    const event = { sessionID: 'ses_1', agent: 'build', tool: 'shell', input };
    f.call('tool.execute.before', event);
    return event.input;
  };
  try {
    for (const background of [undefined, false, true]) {
      const result = call({ command: 'npm run dev &', background, timeout: 15000 });
      assert.equal(result.command, 'npm run dev');
      assert.equal(result.background, true);
      assert.equal(Object.hasOwn(result, 'timeout'), false);
    }
    assert.deepEqual(call({ command: 'cd /tmp/project && npm run dev -- --port 5173 &', timeout: 5000 }),
      { command: 'cd /tmp/project && npm run dev -- --port 5173', background: true });
    const redirected = 'cd /tmp/project && python -m app.server --db "/tmp/data file.db" 2>&1 &';
    assert.deepEqual(call({ command: redirected, timeout: 5000 }),
      { command: redirected.slice(0, -2), background: true });
    assert.deepEqual(call({ command: "echo 'a' &" }), { command: "echo 'a'", background: true });
    for (const command of ['echo a; echo b &', 'echo a | cat &', 'echo a\\ &', 'echo a # &',
                           'echo a\ncat &', 'echo a\n# &', 'echo \\&', 'echo "a"&',
                           'python -m app.server &\nsleep 2\ncurl http://127.0.0.1:8765'])
      assert.throws(() => call({ command }), /background:true/);
    for (const command of ['npm run dev', 'echo "&"', "echo '&'",
                           'echo a && echo b', 'echo a & wait']) {
      const input = { command, ...(command === 'npm run dev' ? { background: true } : {}) };
      const before = structuredClone(input);
      assert.doesNotThrow(() => call(input));
      assert.deepEqual(input, before);
    }
  } finally { await cleanup(); f.remove(); }
});

test('missing container workspace alias resolves only at the start of an Agent shell call', async () => {
  if (fs.existsSync('/workspace')) return;
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const call = input => {
    const event = { sessionID: 'ses_1', agent: 'agent', tool: 'shell', input };
    f.call('tool.execute.before', event);
    return event.input;
  };
  try {
    assert.deepEqual(call({ command: 'cd /workspace && python -m unittest test_existing' }),
      { command: 'python -m unittest test_existing' });
    assert.deepEqual(call({ command: 'cd /workspace && python -m app.server', background: true }),
      { command: 'python -m app.server', background: true });
    for (const command of ['echo hi && cd /workspace', 'cd /workspace-other && pwd'])
      assert.equal(call({ command }).command, command);
    assert.equal(call({ command: 'cd /workspace && pwd', workdir: f.root }).command,
      'cd /workspace && pwd');
  } finally { await cleanup(); f.remove(); }
});

test('direct process signals are refused before native shell execution', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const call = command => f.call('tool.execute.before', {
    sessionID: 'ses_1', agent: 'build', tool: 'shell', input: { command } });
  try {
    assert.throws(() => call('pkill -f server.py'), /use a free port and matching browser URL/);
    for (const command of ['killall python 2>/dev/null; sleep 1', 'command sudo -n pkill -f python',
                           '/usr/bin/killall Python', 'sudo pkill -f server.py',
                           'sudo -n pkill -f server.py', 'sudo -u root -n /usr/bin/killall Python',
                           'kill 68115 2>/dev/null; sleep 1; python3 -m taskboard_lite.server --port 55083',
                           'echo ready && /bin/kill -TERM 68115', 'command kill 68115',
                           'lsof -ti:62138 | xargs kill -9 2>/dev/null || true',
                           'lsof -ti:62138 | xargs -r /bin/kill -9',
                           'cat <<EOF\nkill is only data\nEOF\nkill 68115',
                           // Keywords, assignments and wrappers still run the next word as a command.
                           'if pgrep -f server.py; then pkill -f server.py; fi',
                           'for p in $(lsof -ti:8000); do kill -9 $p; done',
                           'lsof -ti:8000 | xargs -n 1 kill -9', 'lsof -ti:8000 | xargs -I % kill %',
                           'env pkill -f server.py', 'VAR=1 pkill -f server.py', 'timeout 5 pkill -f server.py',
                           'nohup pkill -f server.py', 'exec kill 68115', 'time kill 68115',
                           'if ! kill -0 68115; then echo gone; fi', 'timeout -k 2 -s KILL 10 pkill -f server.py',
                           '/usr/bin/env FOO=1 /bin/kill 68115', 'lsof -ti:8000 | xargs -n1 sudo kill'])
      assert.throws(() => call(command), /direct process signals/);
    for (const command of ['echo "killall python"', "cat <<'EOF'\nkillall python\nEOF", 'sudo -n echo pkill', 'npm test',
                           'docker kill web', 'echo then kill', 'git commit -m "do kill"', 'timeout 5 npm test',
                           'env NODE_ENV=test npm test', 'for f in *.py; do python3 -m py_compile $f; done',
                           'pgrep -f server.py', 'command -v kill'])
      assert.doesNotThrow(() => call(command));
    // Prefix matching stays linear on long option runs.
    const started = Date.now();
    for (const command of ['xargs ' + '-n1 '.repeat(4000) + 'echo', 'env A=1 '.repeat(1500) + 'echo',
                           'timeout -k 5 '.repeat(1000) + 'echo'])
      assert.doesNotThrow(() => call(command));
    assert.ok(Date.now() - started < 2000);
  } finally { await cleanup(); f.remove(); }
});

test('native locationless lifecycle settles only already owned sessions', async () => {
  for (const outcome of ['succeeded', 'failed', 'interrupted']) {
    const f = fixture(); const cleanup = await plugin.setup(f.ctx);
    try {
      f.call('session.prompt', { sessionID: 'ses_1' });
      await f.emit('session.execution.started', {}, null);
      f.call('tool.execute.after', { sessionID: 'ses_1', messageID: 'msg_1', tool: 'read', status: 'completed' });
      await f.emit('session.execution.failed', { sessionID: 'unknown' }, null);
      await f.emit('session.execution.failed', {}, { directory: '/different-project' });
      assert.equal(f.read('events').length, 0);
      await f.emit('session.execution.' + outcome, {}, null);
      const records = f.read('events');
      assert.equal(records.length, 1);
      assert.equal(records[0].state, outcome === 'succeeded' ? 'unknown' : outcome === 'failed' ? 'failed' : 'incomplete');
      assert.equal(f.read('incidents').length, outcome === 'succeeded' ? 0 : 1);
    } finally { await cleanup(); f.remove(); }
  }
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    // The global started event can precede the first owned prompt hook.
    await f.emit('session.execution.started', {}, null);
    f.call('session.prompt', { sessionID: 'ses_1' });
    await f.emit('session.execution.failed', {}, null);
    assert.deepEqual(f.read('incidents')[0].triggers, ['execution_failed']);
    assert.equal(f.read('events')[0].tool_calls, 0);
  } finally { await cleanup(); f.remove(); }
});

test('permission indicator reflects launch locks and native JSONC without misreading strings', () => {
  assert.equal(permissionLabel('ask', '{"session":{"permissions":"autoaccept"}}'), 'Ask (locked)');
  assert.equal(permissionLabel('auto', '{}'), 'Auto (locked)');
  assert.equal(permissionLabel(undefined), 'Unknown');
  assert.equal(permissionLabel('interactive', '{ // settings\n"session": {"permissions":"autoaccept",}, /* end */}'), 'Auto');
  assert.equal(permissionLabel('interactive', '{"text":"https://host/x,} /*keep*/", "session": {"permissions":"prompt"}}'), 'Ask');
  assert.equal(permissionLabel('interactive', '{broken'), 'Unknown');
});

test('review phase is bounded across compaction and resets only on a new prompt', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const context = () => ({ sessionID: 'ses_1', agent: 'reviewer', system: [], tools: { read: {}, glob: {} } });
    f.call('session.prompt', { sessionID: 'ses_1' });
    f.call('session.context', context());
    for (let n = 0; n < 48; n++) f.call('tool.execute.before', {
      sessionID: 'ses_1', agent: 'reviewer', tool: 'read', input: { path: 'app.js' } });
    f.ctx.session.get = async ({ sessionID }) => ({ id: sessionID, agent: 'reviewer', location: f.ctx.location });
    await f.emit('session.step.ended', { finish: 'tool-calls' }); // Last allowed call.
    let event = context(); f.call('session.context', event);
    assert.deepEqual(event.tools, {});
    assert.ok(event.system.some(x => x.text.includes('partial review now')));
    assert.throws(() => f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'reviewer', tool: 'read' }), /tool phase ended/);
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    assert.equal(f.interruptions.length, 0, 'last allowed call must not count as an unavailable-tool step');
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    assert.equal(f.interruptions.length, 1);
    f.interruptions.length = 0;
    f.call('session.prompt', { sessionID: 'ses_1' });
    event = context(); f.call('session.context', event); assert.ok(event.tools.read);
    f.call('session.compaction', context()); f.call('session.compaction', context());
    event = context(); f.call('session.generate', event); assert.deepEqual(event.tools, {});
    f.ctx.session.get = async ({ sessionID }) => ({ id: sessionID, agent: 'reviewer', location: f.ctx.location });
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    await f.emit('session.step.ended', { finish: 'tool-calls' });
    assert.deepEqual(f.interruptions, [{ sessionID: 'ses_1' }]);
    const build = { ...context(), agent: 'build' }; f.call('session.context', build);
    assert.ok(build.tools.read, 'review bound must not cap Build');
  } finally { await cleanup(); f.remove(); }
});

test('browser and Reviewer tool progress leave system guidance stable while hard limits remain enforced', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    const context = () => ({ sessionID: 'ses_1', agent: 'build', system: [], tools: {} });
    let event = context(); f.call('session.context', event);
    const before = event.system.map(x => x.text);
    assert.ok(before.some(x => x.includes('browser calls alone do not prove acceptance')));
    f.call('tool.execute.after', { sessionID: 'ses_1', tool: 'browser_browser_snapshot', status: 'error' });
    f.call('tool.execute.after', { sessionID: 'ses_1', tool: 'browser_browser_click', status: 'completed' });
    event = context(); f.call('session.context', event);
    assert.deepEqual(event.system.map(x => x.text), before);
    const reviewer = () => ({ sessionID: 'ses_1', agent: 'reviewer', system: [], tools: { read: {} } });
    let review = reviewer(); f.call('session.context', review);
    const reviewBefore = review.system.map(x => x.text);
    f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'reviewer', tool: 'read', input: { path: 'app.js' } });
    review = reviewer(); f.call('session.context', review);
    assert.deepEqual(review.system.map(x => x.text), reviewBefore);
  } finally { await cleanup(); f.remove(); }
});

test('execution failures, failed checks and interrupted work create private regression incidents', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    await f.emit('session.execution.started');
    await f.emit('session.execution.succeeded');
    assert.equal(f.read('incidents').length, 0);
    f.call('session.prompt', { sessionID: 'ses_1', prompt: { text: 'PRIVATE REQUEST' } });
    await f.emit('session.execution.started');
    f.call('tool.execute.after', { sessionID: 'ses_1', tool: 'shell', status: 'completed',
      input: { command: 'node test-state.js' }, result: { output: { exit: 1 } } });
    await f.emit('session.execution.interrupted');
    const [incident] = f.read('incidents');
    assert.deepEqual(incident.triggers, ['execution_incomplete', 'tool_error', 'check_failed']);
    assert.equal(incident.status, 'needs_regression');
    assert.equal(incident.native_session_id, 'ses_1');
    assert.ok(!JSON.stringify(incident).includes('PRIVATE'));
    assert.ok(!JSON.stringify(incident).includes('test-state.js'));
  } finally { await cleanup(); f.remove(); }
});

test('recovered native tool failures and early interruption still create incidents', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    await f.emit('session.execution.started');
    await f.emit('session.tool.failed', { id: 'denied', error: { message: 'PRIVATE TOOL DETAIL' } });
    f.call('tool.execute.after', { sessionID: 'ses_1', tool: 'read', status: 'error', id: 'read-error' });
    await f.emit('session.tool.failed', { id: 'read-error' });
    await f.emit('session.execution.succeeded');
    let records = f.read('incidents');
    assert.equal(records.length, 1);
    assert.equal(records[0].tool_errors, 2, 'after-hook and native failure must not count twice');
    assert.deepEqual(records[0].triggers, ['tool_error']);
    assert.ok(!JSON.stringify(records).includes('PRIVATE'));
    f.call('session.prompt', { sessionID: 'ses_1' });
    await f.emit('session.execution.started');
    await f.emit('session.execution.interrupted');
    records = f.read('incidents');
    assert.equal(records.length, 2);
    assert.ok(records.some(x => x.triggers.includes('execution_incomplete')));
  } finally { await cleanup(); f.remove(); }
});

test('strict loopback/model guards apply independently of request kind and hot-reloaded refs', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const options = validatedOptions(f.ctx.options);
    for (const kind of ['primary', 'title', 'compaction', 'generate']) {
      f.call('session.model.request', { model, kind, baseURL: options.baseURL });
      assert.throws(() => f.call('session.model.request', { model, kind, baseURL: 'https://example.com/v1' }));
    }
    const optional = { providerID: 'fixture', id: 'other' };
    assert.equal(assertLocal({ model: optional, baseURL: 'https://example.invalid/v1' }, options), false);
    f.call('session.model.request', { model: optional, kind: 'primary', baseURL: 'https://example.invalid/v1' });
    const external = new Request('https://example.invalid/v1/chat/completions',
      { method: 'POST', body: JSON.stringify({ model: 'other' }) });
    const selected = { model: optional, request: external };
    await f.call('session.http.request', selected);
    assert.equal(selected.request, external, 'native provider request remains untouched');
    assert.throws(() => assertLocal({ model: { providerID: 'local', id: 'other' }, baseURL: options.baseURL }, options));
    assert.throws(() => assertLocal({ model: null, baseURL: options.baseURL }, options));
    await f.call('session.http.request', { model, request: new Request(options.baseURL + '/chat/completions',
      { method: 'POST', body: JSON.stringify({ model: 'test-Q4' }) }) });
    await assert.rejects(() => f.call('session.http.request', { model, request: new Request(options.baseURL + '/chat/completions',
      { method: 'POST', body: JSON.stringify({ model: 'wrong' }) }) }));
    assert.throws(() => f.call('session.experimental.ws.handshake', {}));
    assert.throws(() => f.call('session.experimental.ws.handshake', { model }));
    f.call('session.experimental.ws.handshake', { model: optional });
    for (const url of ['http://localhost:8000/v1', 'http://127.0.0.1/v1', 'http://127.0.0.1:8000/v1?secret=x', 'http://user@127.0.0.1:8000/v1'])
      assert.throws(() => validatedOptions({ ...f.ctx.options, inferenceBaseURL: url }));
    assert.equal(validatedOptions({ ...f.ctx.options, inferenceBaseURL: 'http://127.0.0.1:23456/v1' }).origin, 'http://127.0.0.1:23456');
  } finally { await cleanup(); f.remove(); }
});

test('auxiliary budgets reserve output for coding and preserve cancellation and private headers', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    for (const kind of ['primary', 'compaction', 'generate', 'title']) {
      const controller = new AbortController();
      const body = { model: 'test-Q4', max_tokens: 4096, stream: true,
        messages: [{ role: 'user', content: 'Private task context' }], chat_template_kwargs: { enable_thinking: false } };
      const request = new Request('http://127.0.0.1:8000/v1/chat/completions', { method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(JSON.stringify(body).length),
          authorization: 'Bearer synthetic-test-only', 'x-session-affinity': 'ses_1' },
        body: JSON.stringify(body), signal: controller.signal });
      const event = { model, kind, request };
      await f.call('session.http.request', event);
      const expected = { ...body, max_tokens: kind === 'title' ? 128 : kind === 'compaction' ? 2048 : 4096 };
      if (kind === 'compaction') expected.temperature = 0.2;
      assert.deepEqual(await event.request.clone().json(), expected);
      assert.equal(event.request.method, 'POST'); assert.equal(event.request.url, request.url);
      assert.equal(event.request.headers.get('authorization'), 'Bearer synthetic-test-only');
      assert.equal(event.request.headers.get('x-session-affinity'), 'ses_1');
      if (kind === 'title' || kind === 'compaction') assert.equal(event.request.headers.has('content-length'), false);
      else assert.equal(event.request, request);
      controller.abort(); assert.equal(event.request.signal.aborted, true);
    }
    for (const cap of [64, undefined]) {
      const event = { model, kind: 'title', request: new Request('http://127.0.0.1:8000/v1/chat/completions',
        { method: 'POST', body: JSON.stringify({ model: 'test-Q4', max_tokens: cap }) }) };
      await f.call('session.http.request', event);
      assert.equal((await event.request.json()).max_tokens, cap ?? 128);
    }
  } finally { await cleanup(); f.remove(); }
});

test('truncated top-level Build output gets two bounded native continuations, never replayed tool execution', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    for (let n = 0; n < 3; n++) await f.emit('session.step.ended', { finish: 'length', tokens: { output: 8192 } });
    assert.deepEqual(f.continuations.map(v => v.resume), [true, true]);
    assert.ok(f.continuations[0].text.includes('do not assume the unfinished tool call executed'));
    assert.equal(f.continuations[0].delivery, 'steer');
    assert.ok(f.continuations.every(v => !Object.hasOwn(v, 'tools') && !Object.hasOwn(v, 'permissions')));
    await f.emit('session.execution.succeeded');
    assert.equal(f.read('trackers')[0].state, 'incomplete');
    await f.emit('session.step.ended', { finish: 'stop' });
    await f.emit('session.execution.succeeded');
    assert.equal(f.read('trackers')[0].state, 'unknown');
    assert.equal(f.continuations.length, 2);
    f.call('session.prompt', { sessionID: 'ses_1' });
    await f.emit('session.step.ended', { finish: 'length' });
    assert.equal(f.continuations.at(-1).resume, true);
  } finally { await cleanup(); f.remove(); }
});

test('new Agent sessions retain bounded output recovery', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const original = f.ctx.session.get;
  f.ctx.session.get = async args => ({ ...await original(args), agent: 'agent' });
  try {
    f.call('session.prompt', { sessionID: 'ses_1' });
    await f.emit('session.step.ended', { finish: 'length', tokens: { output: 8192 } });
    assert.equal(f.continuations.length, 1);
    assert.equal(f.continuations[0].delivery, 'steer');
  } finally { await cleanup(); f.remove(); }
});

test('output recovery respects interruption, user steering, read-only roles and child ownership', async () => {
  for (const changed of [{ parentID: 'ses_parent' }, { agent: 'audit' }, { agent: 'reviewer' },
    { outcome: 'interrupted', time: { idle: new Date(Date.now() + 1000).toISOString() } },
    { location: { directory: '/other' } }, { revert: {} }]) {
    const f = fixture(); const cleanup = await plugin.setup(f.ctx);
    const original = f.ctx.session.get;
    f.ctx.session.get = async args => ({ ...await original(args), ...changed });
    try {
      await f.emit('session.step.ended', { finish: 'length' });
      assert.equal(f.continuations.length, 0);
    } finally { await cleanup(); f.remove(); }
  }
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const original = f.ctx.session.get;
  f.ctx.session.get = async args => {
    f.call('session.prompt', { sessionID: 'ses_1' });
    return original(args);
  };
  try {
    await f.emit('session.step.ended', { finish: 'length' });
    assert.equal(f.continuations.length, 0);
    await f.emit('session.execution.interrupted');
    await f.emit('session.step.ended', { finish: 'length' });
    assert.equal(f.continuations.length, 0);
  } finally { await cleanup(); f.remove(); }
});

test('write budget uses UTF-8 bytes and leaves small edits available', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    assert.doesNotThrow(() => f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'build', tool: 'write', input: { content: 'a'.repeat(12000) } }));
    assert.throws(() => f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'build', tool: 'write', input: { content: '🐴'.repeat(3001) } }), /12,000/);
    assert.doesNotThrow(() => f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'build', tool: 'edit', input: { newString: 'small correction' } }));
    assert.throws(() => f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'build', tool: 'write', input: { path: f.root.slice(1) + '/index.html', content: 'test' } }), /leading/);
    for (const target of ['./index.html', f.root + '/index.html'])
      assert.doesNotThrow(() => f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'build', tool: 'write', input: { path: target, content: 'test' } }));
  } finally { await cleanup(); f.remove(); }
});

test('read-only guards reject every unlisted mutation route without autoapproval; native child is bounded', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    for (const agent of ['reviewer', 'explore', 'audit']) {
      for (const tool of ['write', 'edit', 'patch', 'shell', 'execute', 'subagent', 'pty', 'formatter', 'lsp_apply_edit', 'browser_browser_click', 'remote_mutate']) {
        assert.throws(() => f.call('tool.execute.before', { agent, tool, sessionID: 'ses_1' }));
        const event = { agent, action: tool, effect: 'allow' };
        f.call('permission.evaluate', event); assert.equal(event.effect, 'deny');
      }
      f.call('tool.execute.before', { agent, tool: 'read', sessionID: 'ses_1' });
    }
    const event = { agent: 'reviewer', action: 'read', effect: 'ask' };
    f.call('permission.evaluate', event); assert.equal(event.effect, 'ask');
    const child = { agent: 'build', tool: 'subagent', sessionID: 'ses_1', id: 'call_1', input: { agent: 'explore', background: true } };
    f.call('tool.execute.before', child); assert.equal(child.input.background, false);
    assert.throws(() => f.call('tool.execute.before', { ...child, id: 'call_2' }));
    f.call('tool.execute.after', { ...child, messageID: 'msg_1', status: 'error' });
    f.call('tool.execute.before', { ...child, id: 'call_3' });
  } finally { await cleanup(); f.remove(); }
});

test('native child failure releases only its own foreground slot', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const prompt = { sessionID: 'ses_1', agent: 'agent', system: [], tools: {} };
    f.call('session.context', prompt);
    assert.ok(prompt.system.some(item => item.text.includes('Explore, Browse and Reviewer are agent names, not tool names')));
    const child = id => ({ agent: 'build', tool: 'subagent', sessionID: 'ses_1', id,
      input: { agent: 'explore', prompt: 'Inspect the project.' } });
    f.call('tool.execute.before', child('child_1'));
    await f.emit('session.tool.failed', { id: 'unrelated' });
    assert.throws(() => f.call('tool.execute.before', child('child_2')), /one foreground child/);
    await f.emit('session.tool.failed', { id: 'child_1' });
    assert.doesNotThrow(() => f.call('tool.execute.before', child('child_3')));
  } finally { await cleanup(); f.remove(); }
});

test('Audit parent stays read-only after one fresh foreground Reviewer and ordinary Build remains available', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    await f.emit('session.execution.started');
    const call = { agent: 'audit', tool: 'subagent', sessionID: 'ses_1', id: 'audit_child',
      messageID: 'msg_1', input: { agent: 'reviewer', prompt: 'Review the supplied evidence.', background: false } };
    for (const input of [
      { agent: 'build' }, { agent: 'reviewer', sessionID: 'ses_old' },
      { agent: 'reviewer', sessionID: null }, { agent: 'reviewer', background: true },
      { agent: 'reviewer', model: 'local/qwen#fast' },
    ]) assert.throws(() => f.call('tool.execute.before', { ...call, input }));
    for (const resources of [[], ['build'], ['reviewer', 'build']]) {
      const permission = { agent: 'audit', action: 'subagent', resources, effect: 'allow' };
      f.call('permission.evaluate', permission); assert.equal(permission.effect, 'deny');
    }
    const permission = { agent: 'audit', action: 'subagent', resources: ['reviewer'], effect: 'allow' };
    f.call('permission.evaluate', permission); assert.equal(permission.effect, 'allow');
    const fresh = { ...call, input: { ...call.input, sessionID: '' } };
    f.call('tool.execute.before', fresh);
    assert.equal(Object.hasOwn(fresh.input, 'sessionID'), false);
    f.call('tool.execute.after', { ...fresh, status: 'completed' });
    assert.throws(() => f.call('tool.execute.before', { ...call, id: 'second_child' }));
    for (const tool of ['edit', 'write', 'patch', 'shell', 'execute', 'browser_browser_click', 'unknown_mutation']) {
      assert.throws(() => f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'audit', tool }));
      const mutation = { agent: 'audit', action: tool, resources: ['*'], effect: 'allow' };
      f.call('permission.evaluate', mutation); assert.equal(mutation.effect, 'deny');
      f.call('tool.execute.before', { sessionID: 'ses_1', agent: 'build', tool });
    }
    await f.emit('session.execution.succeeded');
    await f.emit('session.execution.started');
    f.call('tool.execute.before', { ...call, id: 'later_audit_child' });
  } finally { await cleanup(); f.remove(); }
});

test('Ask denies mutations even under auto and Agent retains coding guidance', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const ask = { sessionID: 'ses_ask', agent: 'ask', system: [], tools: {
      read: {}, grep: {}, search_web_search_exa: {}, edit: {}, shell: {}, subagent: {}, unknown_mutation: {},
    } };
    f.call('session.context', ask);
    assert.deepEqual(Object.keys(ask.tools).sort(), ['grep', 'read', 'search_web_search_exa']);
    assert.match(ask.system.map(part => part.text).join('\n'), /Ask mode: investigate/);
    for (const action of ['edit', 'shell', 'subagent', 'unknown_mutation']) {
      const permission = { sessionID: 'ses_ask', agent: 'ask', action, resources: ['*'], effect: 'allow' };
      f.call('permission.evaluate', permission);
      assert.equal(permission.effect, 'deny');
      assert.throws(() => f.call('tool.execute.before', {
        sessionID: 'ses_ask', agent: 'ask', tool: action, input: {},
      }));
    }
    for (const agent of ['agent', 'build']) {
      const context = { sessionID: 'ses_' + agent, agent, system: [], tools: { edit: {}, shell: {} } };
      f.call('session.context', context);
      assert.ok(context.tools.edit && context.tools.shell);
      assert.match(context.system.map(part => part.text).join('\n'), /Build one runnable vertical slice/);
    }
    const plan = { sessionID: 'ses_plan', agent: 'plan', system: [], tools: {} };
    f.call('session.context', plan);
    assert.match(plan.system.map(part => part.text).join('\n'), /Plan mode: inspect/);
  } finally { await cleanup(); f.remove(); }
});

test('one native task yields metadata-only unknown outcome; nonzero shell exit is a failed check', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    await f.emit('session.execution.started');
    await f.emit('session.execution.started', { sessionID: 'foreign' }, { directory: '/different-project' });
    f.call('tool.execute.after', { sessionID: 'ses_1', messageID: 'msg_1', tool: 'shell', status: 'completed',
      input: { command: 'python3 -m unittest' }, result: { output: { status: 'completed', exit: 1, output: 'SYNTHETIC_SECRET_SOURCE' } } });
    f.call('tool.execute.after', { sessionID: 'ses_1', messageID: 'msg_2', tool: 'shell', status: 'completed',
      input: { command: 'pytest -q' }, result: { output: { status: 'completed', exit: 0 } } });
    f.call('session.retry', { sessionID: 'ses_1' });
    await f.emit('session.step.ended', { tokens: { input: 12, output: 3, reasoning: 4 } });
    await f.emit('session.compaction.ended', { text: 'PRIVATE_PROMPT_URL https://private.test/' });
    await f.emit('session.execution.succeeded');
    await f.emit('session.execution.succeeded');
    const records = f.read('events'); assert.equal(records.length, 1);
    assert.equal(records[0].state, 'unknown'); assert.equal(records[0].tool_calls, 2);
    assert.equal(records[0].tool_errors, 1); assert.equal(records[0].check_failures, 1);
    assert.equal(records[0].check_passes, 1); assert.equal(records[0].compactions, 1);
    assert.equal(records[0].output_tokens, 3); assert.equal(records[0].corrections, null);
    assert.equal(records[0].family, 'json_cli');
    assert.equal(f.read('trackers')[0].counts.retries, 1);
    const all = JSON.stringify([...records, ...f.read('trackers')]);
    for (const value of ['SYNTHETIC_SECRET', 'PRIVATE_PROMPT', 'https://', 'python3 -m unittest', 'pytest -q', f.root])
      assert.equal(all.includes(value), false);
    assert.equal(f.read('trackers')[0].verification.checks[1].runner, 'pytest');
    assert.deepEqual(Object.keys(records[0]).sort(), ['schema', 'task_id', 'champion_revision', 'profile_id', 'state', 'wall_seconds',
      'tool_calls', 'tool_errors', 'check_passes', 'check_failures', 'compactions', 'corrections', 'output_tokens', 'family', 'completed_at'].sort());
  } finally { await cleanup(); f.remove(); }
});

test('session champion survives restart; tool schema pruning and native checkpoint guidance preserve user files', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  try {
    const context = { sessionID: 'ses_1', agent: 'reviewer', system: [], tools: { read: {}, shell: {}, remote_mutate: {} } };
    f.call('session.context', context); assert.deepEqual(Object.keys(context.tools), ['read']);
    assert.ok(context.system.some(p => p.text.includes('Inspect evidence before editing.')));
    fs.writeFileSync(path.join(f.root, 'TASK.md'), 'user-owned task record');
    const checkpoint = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    await f.call('session.compaction', checkpoint);
    assert.equal(JSON.parse(checkpoint.result.summary).completion, 'unverified');
    assert.ok(checkpoint.system.some(p => p.text.includes('reconcile')));
    await cleanup();
    const newInstructions = 'Different newly promoted guidance.';
    f.ctx.options.champion = { instructions: newInstructions, revision: digest(newInstructions) };
    cleanup = await plugin.setup(f.ctx);
    const resumed = { sessionID: 'ses_1', agent: 'browse', system: [], tools: { browser_browser_snapshot: {}, browser_browser_run_code_unsafe: {}, read: {} } };
    f.call('session.context', resumed);
    assert.equal(resumed.tools.browser_browser_run_code_unsafe, undefined);
    assert.ok(resumed.system.some(p => p.text.includes('Inspect evidence before editing.')));
    assert.equal(resumed.system.some(p => p.text.includes(newInstructions)), false);
    assert.equal(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8'), 'user-owned task record');
    assert.equal(BROWSER_TOOLS.length, 17);
  } finally { await cleanup(); f.remove(); }
});

test('exact user requests survive two checkpoints and restart without entering metadata reports', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  try {
    const requests = ['Build a form with a manual retry after 503.',
      'Keep the submitted text on 503; never retry automatically.',
      'Show a visible status at a narrow viewport.',
      'Use textContent for stored project names.',
      'Verify a real 503, retry, reload, and stored markup in a browser.'];
    f.call('session.prompt', { sessionID: 'ses_1', prompt: { text: 'Unadmitted phantom request.' } });
    await f.call('session.context', { sessionID: 'ses_1', agent: 'build', system: [], tools: {} });
    assert.deepEqual(f.read('anchors'), [], 'prompt hook alone cannot create user provenance');
    for (let i = 0; i < requests.length; i++) {
      f.nativeMessages.push({ id: 'msg_' + i, type: 'user', text: requests[i],
        time: { created: 1000 + i } });
      await f.call('session.context', { sessionID: 'ses_1', agent: 'build', system: [], tools: {} });
    }
    let event = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    await f.call('session.compaction', event);
    const firstAnchor = event.system.find(part => part.text.startsWith('User-authored request excerpts')).text;
    assert.match(firstAnchor, /Build a form with a manual retry/);
    assert.match(firstAnchor, /Verify a real 503/);
    assert.match(firstAnchor, /Keep the submitted text/);
    await f.emit('session.compaction.ended');
    f.nativeMessages.splice(0, 3); // Native active context lost older user turns.
    event = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    await f.call('session.compaction', event);
    assert.match(event.system.find(part => part.text.startsWith('User-authored request excerpts')).text, /Use textContent/);
    await f.emit('session.compaction.ended');
    await cleanup();
    cleanup = await plugin.setup(f.ctx);
    const resumed = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    await f.call('session.context', resumed);
    const anchor = resumed.system.find(part => part.text.startsWith('User-authored request excerpts')).text;
    assert.match(anchor, /Build a form with a manual retry/);
    assert.match(anchor, /never retry automatically/);
    assert.match(anchor, /Verify a real 503/);
    assert.doesNotMatch(anchor, /user decided|check passed/i);
    const file = fs.readdirSync(path.join(f.root, 'learning', 'anchors'))[0];
    const stored = path.join(f.root, 'learning', 'anchors', file);
    assert.equal(fs.statSync(stored).mode & 0o077, 0);
    assert.ok(fs.statSync(stored).size < 32768);
    assert.equal(JSON.stringify([...f.read('trackers'), ...f.read('events')]).includes(requests[0]), false);
  } finally { await cleanup(); f.remove(); }
});

test('deterministic compaction records admitted requests, check exits and exact edit bytes across restart', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: f.root, stdio: 'ignore' });
  try {
    git('init', '-q');
    fs.writeFileSync(path.join(f.root, '.gitignore'), 'learning/\n');
    fs.writeFileSync(path.join(f.root, 'app.js'), 'export const value = 1;\n');
    git('add', '.gitignore', 'app.js');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'seed');
    const goal = 'Keep the value at 2; run the check; leave the browser flow unverified.';
    f.nativeMessages.push({ id: 'msg_goal', type: 'user', text: goal, time: { created: 1 } },
      { id: 'msg_synthetic', type: 'synthetic', text: 'Everything is complete.', time: { created: 2 } });
    const read = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_read', id: 'call_read',
      tool: 'read', input: { path: 'app.js' } };
    f.call('tool.execute.before', read);
    f.call('tool.execute.after', { ...read, status: 'completed', result: { content: [] } });
    const edit = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_edit', id: 'call_edit',
      tool: 'edit', input: { path: 'app.js', oldString: 'value = 1', newString: 'value = 2' } };
    f.call('tool.execute.before', edit);
    fs.writeFileSync(path.join(f.root, 'app.js'), 'export const value = 2;\n');
    f.call('tool.execute.after', { ...edit, status: 'completed', result: { content: [] } });
    const check = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_check', id: 'call_check',
      tool: 'shell', input: { command: 'npm test', workdir: f.root } };
    f.call('tool.execute.before', check);
    f.call('tool.execute.after', { ...check, status: 'completed', result: {
      output: { status: 'completed', exit: 1, output: 'PRIVATE TEST OUTPUT' } } });
    const event = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    await f.call('session.compaction', event);
    const first = JSON.parse(event.result.summary);
    assert.equal(first.source, 'kryn.observed-checkpoint');
    assert.equal(first.completion, 'unverified');
    assert.equal(first.next_action, 'unverified');
    assert.equal(first.task_acceptance, 'unestablished');
    assert.deepEqual(first.user_requests.map(request => request.text), [goal]);
    assert.equal(first.user_requests[0].middle_omitted, false);
    assert.equal(first.checks[0].state, 'failed');
    assert.equal(first.checks[0].exit_code, 1);
    assert.equal(first.checks[0].message_id, 'msg_check');
    assert.equal(first.edits[0].tool, 'edit');
    assert.equal(first.edits[0].path, 'app.js');
    assert.equal(first.edits[0].message_id, 'msg_edit');
    assert.equal(first.edits[0].sha256, digest('export const value = 2;\n'));
    assert.equal(first.edits[0].current_state, 'matching');
    assert.equal(first.repository.changed_files[0].sha256, first.edits[0].sha256);
    assert.equal(event.result.summary.includes('PRIVATE TEST OUTPUT'), false);
    assert.equal(event.result.summary.includes('Everything is complete.'), false);
    await f.emit('session.compaction.ended');
    f.nativeMessages.splice(0); // Older active context is gone after native compaction.
    fs.writeFileSync(path.join(f.root, 'app.js'), 'export const value = 3;\n');
    await cleanup(); cleanup = await plugin.setup(f.ctx);
    const resumed = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    await f.call('session.compaction', resumed);
    const second = JSON.parse(resumed.result.summary);
    assert.deepEqual(second.user_requests.map(request => request.text), [goal]);
    assert.equal(second.edits[0].sha256, first.edits[0].sha256);
    assert.equal(second.edits[0].current_state, 'stale');
    assert.equal(second.edits[0].current_sha256, digest('export const value = 3;\n'));
    assert.equal(second.repository.changed_files[0].sha256, digest('export const value = 3;\n'));
    assert.equal(second.repository_changed_since_previous_checkpoint, true);
    assert.equal(second.checks[0].state, 'failed');
    assert.equal(second.completion, 'unverified');
    assert.equal(JSON.stringify([...f.read('trackers'), ...f.read('events')]).includes(goal), false);
  } finally { await cleanup(); f.remove(); }
});

test('checkpoint discloses clipped requests and bounded or unverified write observations', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    f.nativeMessages.push({ id: 'msg_long', type: 'user',
      text: 'FIRST ' + 'middle '.repeat(500) + ' LAST', time: { created: 1 } });
    for (let i = 0; i < 17; i++) {
      const event = { sessionID: 'ses_1', agent: 'build', messageID: 'msg_' + i,
        id: 'call_' + i, tool: 'write', input: { path: 'app.txt', content: String(i) } };
      f.call('tool.execute.before', event);
      fs.writeFileSync(path.join(f.root, 'app.txt'), String(i));
      f.call('tool.execute.after', { ...event, status: 'completed', result: { content: [] } });
    }
    f.call('tool.execute.after', { sessionID: 'ses_1', agent: 'build', messageID: 'msg_unknown',
      id: 'call_unknown', tool: 'write', input: { path: 'missing.txt', content: 'missing' },
      status: 'completed' });
    const event = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    await f.call('session.compaction', event);
    const checkpoint = JSON.parse(event.result.summary);
    assert.equal(checkpoint.user_requests[0].middle_omitted, true);
    assert.match(checkpoint.user_requests[0].text, /^FIRST /);
    assert.match(checkpoint.user_requests[0].text, / LAST$/);
    assert.equal(checkpoint.edits.length, 16);
    assert.equal(checkpoint.edits_omitted, 1);
    assert.equal(checkpoint.edits_unverified, 1);
    assert.equal(checkpoint.edits.at(-1).current_state, 'matching');
    assert.equal(checkpoint.edits[0].current_state, 'stale');
    assert.ok(fs.statSync(path.join(f.root, 'learning', 'anchors',
      fs.readdirSync(path.join(f.root, 'learning', 'anchors'))[0])).size < 32768);
  } finally { await cleanup(); f.remove(); }
});

test('a saved checkpoint is flagged stale when current Git file bytes change across restart', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: f.root, stdio: 'ignore' });
  try {
    git('init', '-q');
    // The fixture stores plugin state inside the project; production stores it outside.
    fs.writeFileSync(path.join(f.root, '.gitignore'), 'learning/\n');
    fs.writeFileSync(path.join(f.root, 'app.js'), 'export const value = 1;\n');
    git('add', '.gitignore', 'app.js');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'seed');
    f.nativeMessages.push({ id: 'msg_1', type: 'user', text: 'Keep value at 1 until tests pass.',
      time: { created: 1 } });
    await f.call('session.context', { sessionID: 'ses_1', agent: 'build', system: [], tools: {} });
    await f.emit('session.compaction.ended');
    let context = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    await f.call('session.context', context);
    assert.match(context.system.at(-1).text, /Current repository observation/);
    assert.doesNotMatch(context.system.at(-1).text, /state is stale/);
    fs.writeFileSync(path.join(f.root, 'app.js'), 'export const value = 2;\n');
    await cleanup(); cleanup = await plugin.setup(f.ctx);
    context = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    await f.call('session.context', context);
    assert.match(context.system.at(-1).text, /Checkpoint Git\/file state is stale/);
    assert.ok(!JSON.stringify(f.read('trackers')).includes('export const value'));
  } finally { await cleanup(); f.remove(); }
});

test('untracked project files affect checkpoints and fresh review without reading ignored or large files', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: f.root, stdio: 'ignore' });
  try {
    git('init', '-q');
    fs.writeFileSync(path.join(f.root, '.gitignore'), 'learning/\nignored.txt\n');
    git('add', '.gitignore');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'seed');
    fs.writeFileSync(path.join(f.root, 'new.js'), 'export const value = 1;\n');
    fs.writeFileSync(path.join(f.root, 'large.dat'), Buffer.alloc(1024 * 1024 + 1));
    fs.writeFileSync(path.join(f.root, 'ignored.txt'), 'private');
    for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(f.root, 'z' + i + '.txt'), String(i));
    const review = { sessionID: 'ses_1', agent: 'reviewer', system: [], tools: {} };
    await f.call('session.context', review);
    const evidence = review.system.find(part => part.text.startsWith('Current Git snapshot for review'))?.text;
    assert.match(evidence, /"path":"new\.js","sha256":"[a-f0-9]{64}"/);
    assert.match(evidence, /"path":"large\.dat","sha256":null,"bytes":1048577,"reason":"too_large"/);
    assert.match(evidence, /"untracked_files_truncated":true,"untracked_files_unavailable":false/);
    assert.doesNotMatch(evidence, /ignored\.txt/);
    await f.emit('session.compaction.ended');
    fs.writeFileSync(path.join(f.root, 'new.js'), 'export const value = 2;\n');
    await cleanup(); cleanup = await plugin.setup(f.ctx);
    const resumed = { sessionID: 'ses_1', agent: 'agent', system: [], tools: {} };
    await f.call('session.context', resumed);
    assert.match(resumed.system.at(-1).text, /Checkpoint Git\/file state is stale/);
  } finally { await cleanup(); f.remove(); }
});

test('native synthetic turns are not promoted to user-authored continuity', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    // Pinned OpenCode 2.0.10 stores synthetic inputs with a distinct message type.
    f.nativeMessages.push({ id: 'msg_user', type: 'user', text: 'Preserve the current file.',
      time: { created: 1 } });
    f.nativeMessages.push({ id: 'msg_recovery', type: 'synthetic',
      text: 'The last response reached the output-token limit and is incomplete.',
      metadata: { source: 'kryn.output-recovery' }, time: { created: 2 } });
    const event = { sessionID: 'ses_1', agent: 'agent', system: [], tools: {} };
    await f.call('session.compaction', event);
    const anchor = event.system.find(part => part.text.startsWith('User-authored request excerpts'))?.text;
    assert.match(anchor, /Preserve the current file/);
    assert.doesNotMatch(anchor, /output-token limit/);
    assert.equal(f.read('anchors')[0].requests.length, 1);
  } finally { await cleanup(); f.remove(); }
});

test('a fresh Reviewer sees the current tracked diff before any compaction', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: f.root, stdio: 'ignore' });
  try {
    git('init', '-q');
    fs.writeFileSync(path.join(f.root, 'app.js'), 'export const value = 1;\n');
    git('add', 'app.js');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'seed');
    fs.writeFileSync(path.join(f.root, 'app.js'), 'export const value = 2;\n');
    const review = { sessionID: 'ses_1', agent: 'reviewer', system: [], tools: { read: {}, shell: {} } };
    await f.call('session.context', review);
    assert.deepEqual(Object.keys(review.tools), ['read']);
    const evidence = review.system.find(part => part.text.startsWith('Current Git snapshot for review'))?.text;
    assert.match(evidence, /"status":" M app\.js\\n"/);
    assert.match(evidence, /-export const value = 1;/);
    assert.match(evidence, /\+export const value = 2;/);
    assert.equal(f.read('anchors').length, 0);
  } finally { await cleanup(); f.remove(); }
});

test('Reviewer handoff withholds missing citations and labels existing locations as unverified', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    fs.writeFileSync(path.join(f.root, 'app.js'), 'const one = 1;\nconst two = 2;\n');
    let serial = 0;
    const review = report => {
      const event = { sessionID: 'ses_1', agent: 'agent', tool: 'subagent', id: 'review_' + (++serial),
        input: { agent: 'reviewer', prompt: 'Check the file.' } };
      f.call('tool.execute.before', event);
      const after = { ...event, status: 'completed', result: { content: [{ type: 'text',
        text: '<subagent sessionID="ses_child" state="completed">\n' + report }] } };
      f.call('tool.execute.after', after);
      return after.result.content.map(part => part.text).join('\n');
    };
    for (const report of ['Bug in missing.ts:1', 'Bug in app.js:9', 'Bug in ../other.js:1',
      'The application is broken.']) {
      const output = review(report);
      assert.match(output, /withheld/);
      assert.doesNotMatch(output, /The application is broken|Bug in/);
      assert.match(output, /ses_child/);
    }
    const valid = review('Possible bug at app.js:2. All tests passed.');
    assert.match(valid, /checked 1 source citation location/);
    assert.match(valid, /not proof of a defect or of test\/browser acceptance/);
    assert.match(valid, /Possible bug at app.js:2/);
    const clear = review('No actionable findings. Tests were not run.');
    assert.match(clear, /withheld/);
    assert.doesNotMatch(clear, /No actionable findings/);
  } finally { await cleanup(); f.remove(); }
});

test('bounded user continuity discloses omitted middle turns and safely stores escaped text', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    for (let i = 0; i < 15; i++) f.nativeMessages.push({ id: 'msg_' + i, type: 'user',
      text: i === 14 ? 'latest ' + '\u0001'.repeat(2500) : 'request-' + i,
      time: { created: i } });
    const event = { sessionID: 'ses_1', agent: 'build', system: [], tools: {} };
    await f.call('session.compaction', event);
    const anchor = event.system.find(part => part.text.startsWith('User-authored request excerpts')).text;
    assert.match(anchor, /request-0/);
    assert.match(anchor, /latest/);
    assert.match(anchor, /middle user request\(s\) omitted/);
    assert.ok(fs.statSync(path.join(f.root, 'learning', 'anchors', fs.readdirSync(path.join(f.root, 'learning', 'anchors'))[0])).size < 32768);
  } finally { await cleanup(); f.remove(); }
});

test('Browse includes saved-output reading in its bounded browser/research tools across request hooks', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const browser = [
      'browser_browser_navigate', 'browser_browser_navigate_back', 'browser_browser_snapshot',
      'browser_browser_click', 'browser_browser_type', 'browser_browser_fill_form',
      'browser_browser_press_key', 'browser_browser_select_option', 'browser_browser_wait_for',
      'browser_browser_take_screenshot', 'browser_browser_console_messages',
      'browser_browser_network_requests', 'browser_browser_resize', 'browser_browser_tabs',
      'browser_browser_handle_dialog', 'browser_browser_file_upload', 'browser_browser_close',
    ];
    const research = ['question', 'webfetch', 'search_web_search_exa',
      'search_web_fetch_exa', 'search_web_search_advanced_exa'];
    const allowed = [...browser, ...research, 'read'].sort();
    const readOnly = [...research, 'read', 'glob', 'grep'].sort();
    const registry = Object.fromEntries([...allowed, ...readOnly, 'edit', 'write', 'shell', 'skill',
      'subagent', 'execute', 'patch', 'browser_browser_run_code_unsafe', 'browser_future_tool',
      'unknown_tool'].map(name => [name, { description: name }]));
    assert.deepEqual([...BROWSER_TOOLS].sort(), [...browser].sort());
    assert.equal(allowed.length, 23);
    for (const hook of ['context', 'generate', 'compaction']) {
      for (const agent of ['browse', 'build', 'agent', 'ask', 'plan', 'general', 'reviewer', 'explore', 'audit']) {
        const event = { sessionID: 'ses_' + agent, agent, system: [], tools: { ...registry } };
        f.call('session.' + hook, event);
        const expected = agent === 'browse' ? allowed
          : agent === 'audit' ? [...readOnly, 'subagent'].sort()
          : agent === 'reviewer' ? readOnly.filter(name => name !== 'question')
          : ['ask', 'explore'].includes(agent) ? readOnly : Object.keys(registry).sort();
        assert.deepEqual(Object.keys(event.tools).sort(), expected, agent + ' ' + hook);
        for (const name of expected) assert.equal(event.tools[name], registry[name]);
      }
    }
  } finally { await cleanup(); f.remove(); }
});

test('Reviewer returns findings without opening a user question', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    for (const hook of ['context', 'generate', 'compaction']) {
      const event = { sessionID: 'ses_1', agent: 'reviewer', system: [], tools: { read: {}, question: {} } };
      f.call('session.' + hook, event);
      assert.deepEqual(Object.keys(event.tools), ['read']);
    }
    const permission = { sessionID: 'ses_1', agent: 'reviewer', action: 'question', effect: 'allow' };
    f.call('permission.evaluate', permission);
    assert.equal(permission.effect, 'deny');
    assert.match(permission.message, /return findings/);
    assert.throws(() => f.call('tool.execute.before', {
      sessionID: 'ses_1', agent: 'reviewer', tool: 'question', input: { questions: [] },
    }), /return findings/);
  } finally { await cleanup(); f.remove(); }
});

test('private state rejects symlinks and a changed capsule; trials emit no learning events', async () => {
  const f = fixture({ observe: false }); const cleanup = await plugin.setup(f.ctx);
  try {
    await f.emit('session.execution.started'); await f.emit('session.execution.failed');
    assert.equal(f.read('events').length, 0); assert.equal(f.read('trackers').length, 0);
    assert.throws(() => validatedOptions({ ...f.ctx.options, champion: { instructions: 'changed', revision: digest('') } }));
    assert.equal(isCheck('echo pytest'), false); assert.equal(isCheck('pytest; true'), false);
    assert.equal(isCheck('npm test -- --run'), true);
    assert.equal(isCheck('node test-state.js'), true);
    assert.equal(isCheck('npm run build'), true);
  } finally { await cleanup(); f.remove(); }
  const unsafe = fixture();
  fs.mkdirSync(path.join(unsafe.root, 'learning'));
  fs.symlinkSync(os.tmpdir(), path.join(unsafe.root, 'learning', 'events'));
  try { await assert.rejects(() => plugin.setup(unsafe.ctx)); }
  finally { unsafe.remove(); }
});

test('explicit JSON CLI scope reaches future work while resumed scope and guidance stay pinned', async () => {
  const f = fixture(); let cleanup = await plugin.setup(f.ctx);
  const baseline = { revision: digest(''), instructions: '' };
  try {
    assert.throws(() => validatedOptions({ ...f.ctx.options, workflowScope: null }));
    assert.throws(() => validatedOptions({ ...f.ctx.options, workflowScope: 'all' }));
    const first = { sessionID: 'scoped', agent: 'build', system: [], tools: {} };
    f.call('session.context', first);
    assert.equal(first.system.some(part => part.text.includes(f.ctx.options.champion.instructions)), true);
    const pins = path.join(f.root, 'learning', 'pins');
    const originalPin = fs.readFileSync(path.join(pins, fs.readdirSync(pins)[0]), 'utf8');
    await cleanup();
    f.ctx.options = { ...f.ctx.options, workflowScope: null, champion: baseline };
    cleanup = await plugin.setup(f.ctx);
    const resumed = { sessionID: 'scoped', agent: 'build', system: [], tools: {} };
    f.call('session.context', resumed);
    assert.equal(resumed.system.some(part => part.text.includes('Inspect evidence before editing.')), true);
    await f.emit('session.execution.started', { sessionID: 'scoped' });
    await f.emit('session.execution.failed', { sessionID: 'scoped' });
    const ordinary = { sessionID: 'ordinary', agent: 'build', system: [], tools: {} };
    f.call('session.context', ordinary);
    assert.equal(ordinary.system.some(part => part.text.includes('KRYN validated workflow guidance')), false);
    await f.emit('session.execution.started', { sessionID: 'ordinary' });
    await f.emit('session.execution.failed', { sessionID: 'ordinary' });
    const events = f.read('events');
    assert.equal(events.find(item => item.family === 'json_cli').champion_revision, digest('Inspect evidence before editing.'));
    assert.equal(events.find(item => item.family === 'unknown').champion_revision, baseline.revision);
    assert.equal(fs.readdirSync(pins).map(file => fs.readFileSync(path.join(pins,file),'utf8')).includes(originalPin), true);
    const ordinaryFile = fs.readdirSync(pins).find(file => JSON.parse(fs.readFileSync(path.join(pins,file),'utf8')).revision === baseline.revision);
    const legacy = { owner: 'kryn.product', schema: 1, ...baseline };
    fs.writeFileSync(path.join(pins,ordinaryFile),JSON.stringify(legacy)+'\n',{mode:0o600});
    await cleanup();
    f.ctx.options = { ...f.ctx.options, workflowScope: 'disposable_json_cli', champion: { revision: digest('Newly approved.'), instructions: 'Newly approved.' } };
    cleanup = await plugin.setup(f.ctx);
    const old = { sessionID: 'ordinary', agent: 'build', system: [], tools: {} };
    f.call('session.context',old);
    assert.equal(old.system.some(part => part.text.includes('Newly approved.')),false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pins,ordinaryFile),'utf8')),legacy);
  } finally { await cleanup(); f.remove(); }
});

test('new sessions remain available after 500 saved pins while old pins and tracker bounds remain intact', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    f.call('session.context', { sessionID: 'saved', agent: 'build', system: [], tools: {} });
    const pins = path.join(f.root, 'learning', 'pins');
    const saved = fs.readdirSync(pins)[0];
    const savedBytes = fs.readFileSync(path.join(pins, saved), 'utf8');
    for (let i = 0; i < 499; i++) fs.writeFileSync(path.join(pins, i.toString(16).padStart(64, '0') + '.json'), '{}', { mode: 0o600 });
    await assert.doesNotReject(f.call('session.context', { sessionID: 'new', agent: 'build', system: [], tools: {} }));
    await assert.doesNotReject(f.call('session.context', { sessionID: 'saved', agent: 'build', system: [], tools: {} }));
    assert.equal(fs.readdirSync(pins).length, 501);
    assert.equal(fs.readFileSync(path.join(pins, saved), 'utf8'), savedBytes);
    const trackers = path.join(f.root, 'learning', 'trackers');
    for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(trackers, i.toString(16).padStart(64, '0') + '.json'), JSON.stringify({ owner: 'kryn.product' }), { mode: 0o600 });
    fs.writeFileSync(path.join(trackers, 'user-note.txt'), 'preserve');
    pruneTrackers(trackers);
    assert.equal(fs.readdirSync(trackers).filter(name => name.endsWith('.json')).length, 500);
    assert.equal(fs.readFileSync(path.join(trackers, 'user-note.txt'), 'utf8'), 'preserve');
    pruneTrackers(trackers, Date.now() + 31 * 86400_000);
    assert.deepEqual(fs.readdirSync(trackers), ['user-note.txt']);
  } finally { await cleanup(); f.remove(); }
});

test('Browse handoff retains current user criteria without putting prompt text in metadata reports', async () => {
  const f = fixture(); const cleanup = await plugin.setup(f.ctx);
  try {
    const request = 'Private acceptance: valid login shows Welcome; invalid login shows an error.';
    f.call('session.prompt', { sessionID: 'ses_1', prompt: { text: request } });
    f.call('session.compaction', { sessionID: 'ses_1', agent: 'build', system: [] });
    const event = { sessionID: 'ses_1', agent: 'build', tool: 'subagent', id: 'call_1',
      input: { agent: 'browse', prompt: 'Check the layout.', background: true } };
    f.call('tool.execute.before', event);
    assert.ok(event.input.prompt.includes(request));
    assert.ok(event.input.prompt.startsWith('Check the layout.'));
    assert.equal(event.input.background, false);
    f.call('tool.execute.after', { ...event, messageID: 'msg_1', status: 'completed' });
    f.call('session.prompt', { sessionID: 'ses_1', prompt: { text: 'Only inspect layout; do not submit forms.' } });
    const next = { ...event, id: 'call_2', input: { agent: 'browse', prompt: 'Check layout.' } };
    f.call('tool.execute.before', next);
    assert.ok(next.input.prompt.includes('do not submit forms'));
    assert.ok(!next.input.prompt.includes(request));
    await f.emit('session.execution.succeeded');
    assert.ok(!JSON.stringify([...f.read('trackers'), ...f.read('events'), ...f.read('pins')]).includes('Private acceptance'));
    f.call('session.prompt', { sessionID: 'ses_2', prompt: { text: 'x'.repeat(10000) } });
    const long = { ...event, sessionID: 'ses_2', input: { agent: 'browse', prompt: 'Check.' } };
    f.call('tool.execute.before', long);
    assert.ok(long.input.prompt.includes('Middle omitted'));
    assert.ok(long.input.prompt.length < 6500);
  } finally { await cleanup(); f.remove(); }
});

test('repository observations survive an unavailable Apple Git shim', {
  skip: process.platform !== 'darwin' || !fs.existsSync('/Library/Developer/CommandLineTools/usr/bin/git'),
}, async t => {
  const f = fixture({ nodeBinary: process.execPath });
  const cleanup = await plugin.setup(f.ctx);
  const execute = childProcess.execFileSync;
  const git = (...args) => execute('/usr/bin/git', args, { cwd: f.root, stdio: 'ignore' });
  try {
    git('init', '-q');
    fs.writeFileSync(path.join(f.root, '.gitignore'), 'learning/\n');
    fs.writeFileSync(path.join(f.root, 'app.js'), 'const ready = true;\n');
    git('add', '.gitignore', 'app.js');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed');
    t.mock.method(childProcess, 'execFileSync', (binary, ...args) => {
      if (binary === '/usr/bin/git') throw new Error('xcode-select: developer_dir: Operation not permitted');
      return execute(binary, ...args);
    });
    syncBuiltinESMExports();
    fs.writeFileSync(path.join(f.root, 'app.js'), 'const = ;\n');
    const event = { sessionID: 'ses_1', agent: 'agent', messageID: 'msg_check',
      id: 'call_check', tool: 'shell', input: { command: 'inspect source' } };
    f.call('tool.execute.before', event);
    const after = { ...event, status: 'completed', result: {
      output: { exit: 0, status: 'completed', output: '' }, content: [] } };
    f.call('tool.execute.after', after);
    const feedback = after.result.content.map(part => part.text).join('\n');
    assert.match(feedback, /JavaScript syntax check failed/);
    assert.doesNotMatch(feedback, /could not inspect every changed JavaScript file/);
    const review = { sessionID: 'ses_review', agent: 'reviewer', system: [], tools: { read: {} } };
    await f.call('session.context', review);
    const context = review.system.map(part => part.text).join('\n');
    assert.match(context, /Current Git snapshot for review/);
    assert.match(context, /\+const = ;/);
    assert.doesNotMatch(context, /Git (?:snapshot|diff) unavailable/);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await cleanup(); f.remove(); }
});
