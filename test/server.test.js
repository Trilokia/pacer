'use strict';
// Starts Pacer on a spare port with a throwaway data folder. No real agent is
// ever started: Settings point at test/fake-claude.js, which only pretends.
// Ollama is a stand-in too, so no local model is needed.
// These tests run on macOS, Windows and Linux (see .github/workflows).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
// Set in before(): a port the system says is free. A random guess can land in
// a range Windows reserves for itself, where listening is refused (EACCES).
let PORT;
const WIN = process.platform === 'win32';
const FAKE = path.join(__dirname, 'fake-claude.js');
let tmp;
let server;
let pidFile;
let ollama; // a stand-in for Ollama
let ollamaReply; // what it answers: (request body) => [status, object], 'drop' to hang up, or { hang } to never answer
const ollamaAsked = []; // the requests it got
let onPath; // where the server should find claude on PATH

function request(method, pathname, { body, headers = {}, port = PORT } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: pathname,
      headers: { Host: `127.0.0.1:${port}`, ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

before(async () => {
  PORT = await freePort();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pacer-test-'));
  fs.mkdirSync(path.join(tmp, 'WeatherApp'));
  pidFile = path.join(tmp, 'pids.txt');
  // A claude for the server to find on PATH: on Windows the claude.cmd that
  // npm makes (Pacer runs the package's cli.js instead), elsewhere a plain file.
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  if (WIN) {
    fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\n');
    const pkg = path.join(bin, 'node_modules', '@anthropic-ai', 'claude-code');
    fs.mkdirSync(pkg, { recursive: true });
    onPath = path.join(pkg, 'cli.js');
    fs.copyFileSync(FAKE, onPath);
  } else {
    onPath = path.join(bin, 'claude');
    fs.writeFileSync(onPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const PATH = [bin, WIN ? process.env.PATH : '/usr/bin:/bin'].join(path.delimiter);
  ollama = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      ollamaAsked.push({ path: req.url, body });
      const reply = ollamaReply(body);
      if (reply === 'drop') return req.socket.destroy();
      if (reply.hang) return res.on('close', reply.hang);
      const [status, answer] = reply;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
  server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, DASH_PORT: String(PORT), DASH_DATA: path.join(tmp, 'data'), PATH, Path: PATH, PACER_OLLAMA_PORT: String(ollama.address().port), PACER_TEST_PIDS: pidFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`Server did not start:\n${out}`)), 10000);
    server.stdout.on('data', (c) => {
      out += c;
      if (out.includes('is running')) { clearTimeout(timer); resolve(); }
    });
    server.stderr.on('data', (c) => { out += c; });
    server.on('exit', (code) => reject(new Error(`Server exited (${code}):\n${out}`)));
  });
  const r = await request('PATCH', '/api/settings', { body: { claudePath: FAKE, notify: false } });
  assert.equal(r.status, 200, r.text);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what, check, ms = 15000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > until) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(150);
  }
}
const getTask = async (id) => (await request('GET', `/api/tasks/${id}`)).json;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

after(() => {
  if (server) server.kill();
  if (ollama) ollama.close();
  if (tmp) try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Windows may still hold a file */ }
});

test('finds claude on PATH when no path is set', async () => {
  await request('PATCH', '/api/settings', { body: { claudePath: '' } });
  const state = await request('GET', '/api/state');
  assert.equal(state.json.meta.claude, onPath);
  assert.equal(state.json.meta.platform, process.platform);
  await request('PATCH', '/api/settings', { body: { claudePath: FAKE } });
});

test('serves the page', async () => {
  const r = await request('GET', '/');
  assert.equal(r.status, 200);
  assert.match(r.text, /<title>Pacer<\/title>/);
});

test('does not serve files outside public/', async () => {
  const r = await request('GET', '/..%2Fserver.js');
  assert.equal(r.status, 404);
});

test('refuses a request from another website', async () => {
  const r = await request('POST', '/api/projects', {
    body: { path: path.join(tmp, 'WeatherApp') },
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(r.status, 403);
});

test('refuses a cross-site request even without an Origin header', async () => {
  const r = await request('GET', '/api/state', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(r.status, 403);
});

test('refuses a wrong Host header (DNS rebinding)', async () => {
  const r = await request('GET', '/api/state', { headers: { Host: `evil.example:${PORT}` } });
  assert.equal(r.status, 403);
});

test('refuses a form post that is not JSON', async () => {
  const r = await request('POST', '/api/projects', { headers: { 'Content-Type': 'text/plain' } });
  assert.equal(r.status, 403);
});

test('links a project and stores a plan-only task', async () => {
  const dir = path.join(tmp, 'WeatherApp');
  const link = await request('POST', '/api/projects', { body: { path: dir } });
  assert.equal(link.status, 200, link.text);
  const project = link.json.added[0];
  assert.equal(project.name, 'WeatherApp');

  const made = await request('POST', '/api/tasks', { body: { projectId: project.id, title: 'Fix the settings crash' } });
  assert.equal(made.status, 200, made.text);
  assert.match(made.json.id, /^T\d+$/);

  const state = await request('GET', '/api/state');
  assert.equal(state.status, 200);
  const task = state.json.tasks.find((t) => t.id === made.json.id);
  assert.ok(task, 'the new task is in the state');
  assert.equal(task.mode, 'plan');
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'db.json')), 'data is saved to disk');
});

test('runs an agent and shows its result for review', async () => {
  const state = await request('GET', '/api/state');
  const project = state.json.projects.find((p) => p.name === 'WeatherApp');
  const made = await request('POST', '/api/tasks', { body: { projectId: project.id, title: 'Quick check' } });
  const run = await request('POST', `/api/tasks/${made.json.id}/run`, { body: {} });
  assert.equal(run.status, 200, run.text);
  const t = await waitFor('the task to finish', async () => {
    const x = await getTask(made.json.id);
    return x && x.status === 'review' && x;
  });
  assert.equal(t.outcome, 'ok', JSON.stringify(t.log || t));
});

const sizes = (tier, why) => () => [200, { message: { content: JSON.stringify({ tier, why }) } }];
// Runs an Auto task to the end and gives it back.
async function runAuto(title) {
  const state = await request('GET', '/api/state');
  const project = state.json.projects.find((p) => p.name === 'WeatherApp');
  const made = await request('POST', '/api/tasks', { body: { projectId: project.id, title, model: 'auto' } });
  await request('POST', `/api/tasks/${made.json.id}/run`, { body: {} });
  return waitFor('the Auto task to finish', async () => {
    const x = await getTask(made.json.id);
    return x && x.status === 'review' && x;
  });
}

test('the local size check is off until you turn it on', async () => {
  ollamaReply = sizes('eco', 'a chore');
  const t = await runAuto('Rename a label');
  assert.equal(ollamaAsked.length, 0);
  assert.equal(t.auto.model, 'sonnet', 'the word rules picked it');
});

test('a local model sizes an Auto task', async () => {
  await request('PATCH', '/api/settings', { body: { localSizing: true, localModel: 'test-model:7b' } });
  ollamaReply = sizes('eco', 'a chore');
  const t = await runAuto('Rename another label');
  assert.equal(t.auto.model, 'haiku');
  assert.match(JSON.stringify(t.log), /Sized by your local model/);
  const asked = ollamaAsked.at(-1);
  assert.equal(asked.path, '/api/chat');
  assert.equal(asked.body.model, 'test-model:7b');
  assert.match(asked.body.messages[1].content, /Rename another label/);
});

test('without a usable local answer the usual check takes over, then rests the local one', async () => {
  for (const reply of [() => [404, { error: 'model not found' }], sizes('enormous', 'not a level')]) {
    await request('PATCH', '/api/settings', { body: { localSizing: true } }); // also ends the rest
    ollamaReply = reply;
    const t = await runAuto('Rename a third label');
    assert.equal(t.outcome, 'ok');
    assert.equal(t.auto.model, 'sonnet');
    assert.match(JSON.stringify(t.log), /local size check did not work/);
  }
  const before = ollamaAsked.length;
  await runAuto('Rename a fourth label');
  assert.equal(ollamaAsked.length, before, 'not asked again right away');
  await request('PATCH', '/api/settings', { body: { localSizing: false } });
});

test('Test local model reports success and failure', async () => {
  ollamaReply = sizes('efficient', 'small');
  const good = await request('POST', '/api/local-check', { body: { model: 'test-model:7b' } });
  assert.equal(good.status, 200, good.text);
  assert.equal(good.json.tier, 'efficient');
  ollamaReply = () => [404, { error: 'model not found' }];
  const bad = await request('POST', '/api/local-check', { body: { model: 'test-model:7b' } });
  assert.equal(bad.status, 502);
  assert.match(bad.json.error, /model not found/);
});

test('refuses Ollama cloud models and odd names for the local check', async () => {
  for (const localModel of ['', 'two words', 'big-model:cloud', 'big-model:480b-cloud']) {
    const r = await request('PATCH', '/api/settings', { body: { localModel } });
    assert.equal(r.status, 400, localModel);
  }
});

// ---- Local tasks

const says = (content, more) => () => [200, { message: { content }, done_reason: 'stop', ...more }];
const promptOf = (asked) => asked.body.messages.map((m) => m.content).join('\n');
const weather = async () => (await request('GET', '/api/state')).json.projects.find((p) => p.name === 'WeatherApp');
async function addLocal(fields) {
  return request('POST', '/api/tasks', { body: { projectId: (await weather()).id, title: 'Local task', model: 'local', ...fields } });
}
const reviewed = (id) => waitFor(`${id} to finish`, async () => {
  const x = await getTask(id);
  return x && x.status === 'review' && x;
});
async function runLocal(fields) {
  const made = await addLocal({ ...fields, run: true });
  assert.equal(made.status, 200, made.text);
  return reviewed(made.json.id);
}
const inProject = (name, content) => {
  const f = path.join(tmp, 'WeatherApp', name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
};

test('a Local task sends its text and file to Ollama and keeps the answer as its report', async () => {
  inProject('docs/notes.md', 'The city list is empty on first start.\n');
  ollamaReply = says('The list starts empty.');
  const before = ollamaAsked.length;
  const t = await runLocal({ title: 'Summarise the notes', description: 'One line only.', file: 'docs/notes.md' });
  assert.equal(t.outcome, 'ok', JSON.stringify(t.log));
  assert.equal(t.report, 'The list starts empty.');
  assert.equal(t.cost, 0);
  assert.equal(t.mode, 'plan');
  assert.equal(ollamaAsked.length, before + 1);
  const asked = ollamaAsked.at(-1);
  for (const part of ['Summarise the notes', 'One line only.', 'The city list is empty on first start.']) assert.ok(promptOf(asked).includes(part), part);
  assert.equal(asked.body.truncate, false, 'Ollama may not drop text');
  assert.equal(asked.body.options.num_ctx, 8192);
  assert.equal(asked.body.tools, undefined, 'the model gets no tools');
  const { usage } = (await request('GET', '/api/state')).json;
  assert.equal(usage.totals.all, 0);

  ollamaReply = says('Empty at first.');
  await request('POST', `/api/tasks/${t.id}/run`, { body: { message: 'Make it shorter' } });
  const again = await waitFor('the follow-up', async () => { const x = await getTask(t.id); return x.runs === 2 && x.status === 'review' && x; });
  assert.equal(again.report, 'Empty at first.');
  for (const part of ['The list starts empty.', 'Make it shorter', 'The city list is empty']) assert.ok(promptOf(ollamaAsked.at(-1)).includes(part), part);
});

test('a Local task may not edit files, and only a task can be Local', async () => {
  const made = await addLocal({ mode: 'edit' });
  assert.equal(made.status, 400);
  const t = (await addLocal({})).json;
  assert.equal((await request('PATCH', `/api/tasks/${t.id}`, { body: { mode: 'edit' } })).status, 400);
  assert.equal((await request('POST', `/api/tasks/${t.id}/run`, { body: { mode: 'edit' } })).status, 400);
  assert.equal((await getTask(t.id)).mode, 'plan');
  const edit = (await request('POST', '/api/tasks', { body: { projectId: t.projectId, title: 'Edit', mode: 'edit' } })).json;
  assert.equal((await request('PATCH', `/api/tasks/${edit.id}`, { body: { model: 'local' } })).status, 400);
  assert.equal((await request('PATCH', `/api/tasks/${edit.id}`, { body: { model: 'local', mode: 'plan' } })).status, 200);
  assert.equal((await request('PATCH', '/api/settings', { body: { defaultModel: 'local' } })).status, 400);
  assert.equal((await request('POST', '/api/suggest', { body: { projectIds: [t.projectId], model: 'local' } })).status, 400);
});

test('Auto never picks Local, even when the size check says so', async () => {
  await request('PATCH', '/api/settings', { body: { localSizing: true } });
  ollamaReply = sizes('local', 'simple text work');
  const t = await runAuto('Summarise a text');
  assert.ok(['haiku', 'sonnet', 'opus', 'fable'].includes(t.auto.model), t.auto.model);
  assert.equal(t.report, 'Done. Nothing needed changing.', 'Claude ran it');
  await request('PATCH', '/api/settings', { body: { localSizing: false } });
});

test('a Local task refuses secrets and files outside the project', async () => {
  fs.writeFileSync(path.join(tmp, 'outside.txt'), 'private');
  fs.mkdirSync(path.join(tmp, 'WeatherApp-other'));
  fs.writeFileSync(path.join(tmp, 'WeatherApp-other', 'a.txt'), 'private');
  for (const f of ['.env', '.env.local', 'config/.env.production', 'prod.env', 'server.pem', 'keys/id_rsa', '.npmrc', '.git/config', 'client_secret.json', 'aws-credentials.txt']) {
    inProject(f, 'X=1\n');
    const r = await addLocal({ file: f });
    assert.equal(r.status, 400, f);
    assert.match(r.json.error, /passwords or keys/, f);
  }
  for (const f of ['../outside.txt', path.join(tmp, 'outside.txt'), '../WeatherApp-other/a.txt', 'docs/../../outside.txt', '.', '..', ...(WIN ? ['docs/notes.md:hidden', '\\\\127.0.0.1\\share\\a.txt'] : [])]) {
    const r = await addLocal({ file: f });
    assert.equal(r.status, 400, f);
    assert.match(r.json.error, /inside the project folder/, f);
  }
  if (WIN) for (const f of ['.env.', '.env::$DATA', '.ENV']) assert.equal((await addLocal({ file: f })).status, 400, f);
  assert.match((await addLocal({ file: 'nope.txt' })).json.error, /not found/);
  // A link inside the project that leads out of it (a junction on Windows, which needs no rights).
  fs.symlinkSync(path.join(tmp, 'WeatherApp-other'), path.join(tmp, 'WeatherApp', 'linked'), 'junction');
  const linked = await addLocal({ file: 'linked/a.txt' });
  assert.equal(linked.status, 400);
  assert.match(linked.json.error, /inside the project folder/);
  inProject('big.txt', 'x'.repeat(401 * 1024));
  assert.match((await addLocal({ file: 'big.txt' })).json.error, /too big/);
});

test('a Local task checks the file again when it runs, and what is in it', async () => {
  ollamaReply = says('should not be asked');
  const before = ollamaAsked.length;
  inProject('settings.txt', `token = ${'ghp_'}${'a1B2'.repeat(9)}\n`);
  inProject('cert.txt', `-----BEGIN RSA ${'PRIVATE KEY'}-----\nabc\n`);
  inProject('picture.txt', Buffer.from([0x89, 0x50, 0x00, 0xff, 0xfe]));
  for (const [file, why] of [['settings.txt', /access token/], ['cert.txt', /private key/], ['picture.txt', /not a text file/]]) {
    const t = await runLocal({ file });
    assert.equal(t.outcome, 'failed', file);
    assert.match(t.log.at(-1).text, why);
  }
  inProject('later.txt', 'fine');
  const t = (await addLocal({ file: 'later.txt' })).json;
  fs.rmSync(path.join(tmp, 'WeatherApp', 'later.txt'));
  await request('POST', `/api/tasks/${t.id}/run`, { body: {} });
  assert.match((await reviewed(t.id)).log.at(-1).text, /not found/);
  assert.equal(ollamaAsked.length, before, 'nothing was sent');
});

const partOf = (asked) => (asked.body.messages[1].content.match(/<file>\n([\s\S]*)\n<\/file>$/) || [])[1];

test('a long file is split, and every character of it is read', async () => {
  // Lines, one line longer than a part, and characters of two to four bytes.
  const long = `${Array.from({ length: 900 }, (_, i) => `Line ${i}: naïve 東京 🌧️ rain`).join('\r\n')}\n${'😀é'.repeat(3000)}\nthe end`;
  inProject('long.txt', long);
  ollamaReply = (body) => says(body.messages[1].content.includes('This is part') ? 'a note' : 'All read.')();
  const before = ollamaAsked.length;
  const t = await runLocal({ file: 'long.txt' });
  assert.equal(t.outcome, 'ok', JSON.stringify(t.log.at(-1)));
  const asked = ollamaAsked.slice(before);
  const parts = asked.map(partOf).filter((x) => x !== undefined);
  assert.ok(parts.length > 3);
  assert.equal(parts.join(''), long);
  for (const a of asked) assert.ok(Buffer.byteLength(promptOf(a)) <= 11000, 'fits the context');
  assert.match(promptOf(asked.at(-1)), /<notes>\na note/);
  assert.match(t.report, new RegExp(`^All read\\.[\\s\\S]*all of it in ${parts.length} parts`));
});

test('a part that does not fit is split smaller, and an answer that was cut off says so', async () => {
  const long = Array.from({ length: 600 }, (_, i) => `row ${i} 0123456789`).join('\n');
  inProject('dense.txt', long);
  const read = [];
  ollamaReply = (body) => {
    const part = partOf({ body });
    if (body.messages[1].content.length > 5000) return [400, { error: 'the prompt is longer than the context length currently available to the model' }];
    if (part !== undefined) read.push(part);
    return says(part === undefined ? 'Half an ans' : 'a note', { done_reason: part === undefined ? 'length' : 'stop' })();
  };
  const t = await runLocal({ file: 'dense.txt' });
  assert.equal(t.outcome, 'ok', JSON.stringify(t.log.at(-1)));
  assert.equal(read.join(''), long);
  assert.match(t.report, /^\*\*This answer is not complete:\*\*[\s\S]*Half an ans/);
});

test('task text that is too long is refused, never cut', async () => {
  const before = ollamaAsked.length;
  assert.match((await addLocal({ description: 'x'.repeat(20001) })).json.error, /at most 20000 characters/);
  const t = await runLocal({ description: 'x'.repeat(15000) });
  assert.equal(t.outcome, 'failed');
  assert.match(t.log.at(-1).text, /too long for the local model/);
  assert.equal(ollamaAsked.length, before);
});

test('when Ollama fails, a Local task fails with the reason and Claude is not used', async () => {
  for (const [reply, why] of [
    [() => [404, { error: "model 'x' not found" }], /model 'x' not found/],
    [says(''), /empty answer/],
    [() => 'drop', /Ollama closed the connection/],
  ]) {
    ollamaReply = reply;
    const t = await runLocal({});
    assert.equal(t.outcome, 'failed');
    assert.match(t.log.at(-1).text, why);
    assert.equal(t.report, '');
    assert.equal(t.sessionId, null);
  }
});

test('Local tasks run one at a time, beside Claude agents, and Stop cancels the request', async () => {
  await request('PATCH', '/api/settings', { body: { maxAgents: 1 } });
  let closed = 0;
  ollamaReply = () => ({ hang: () => { closed++; } });
  const before = ollamaAsked.length;
  const one = (await addLocal({ title: 'First', run: true })).json;
  const two = (await addLocal({ title: 'Second', run: true })).json;
  await waitFor('the request', () => ollamaAsked.length > before);
  const claude = (await request('POST', '/api/tasks', { body: { projectId: one.projectId, title: 'Claude beside it', run: true } })).json;
  assert.equal((await reviewed(claude.id)).outcome, 'ok', 'a Local task takes no agent slot');
  const waiting = await getTask(two.id);
  assert.equal(waiting.status, 'queued');
  assert.match(waiting.waitReason, /one task at a time/);
  assert.equal(ollamaAsked.length, before + 1);

  ollamaReply = says('second answer');
  assert.equal((await request('POST', `/api/tasks/${one.id}/stop`, { body: {} })).status, 200);
  assert.equal((await reviewed(one.id)).outcome, 'stopped');
  await waitFor('the request to close', () => closed === 1);
  const next = await reviewed(two.id);
  assert.equal(next.report, 'second answer', 'the next one starts by itself');
  await request('PATCH', '/api/settings', { body: { maxAgents: 2 } });
});

test('a Local task runs without Claude Code, past a full limit and a used-up budget', async (ctx) => {
  const home = path.join(tmp, 'empty-home');
  const data = path.join(tmp, 'data2');
  fs.mkdirSync(home);
  fs.mkdirSync(data);
  const now = Date.now();
  fs.writeFileSync(path.join(data, 'db.json'), JSON.stringify({
    seq: 1, pseq: 2, settings: { notify: false, dailyBudget: 1 }, tasks: [],
    projects: [{ id: 'P1', name: 'WeatherApp', path: fs.realpathSync.native(path.join(tmp, 'WeatherApp')), status: 'active' }],
    spend: [{ at: now, taskId: 'T0', projectId: 'P1', cost: 5, model: 'opus' }],
    limits: { at: now, windows: { five_hour: { utilization: 1, resetsAt: now + 3600e3 } } },
  }));
  const port = await freePort();
  const other = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, DASH_PORT: String(port), DASH_DATA: data, PATH: home, Path: home, HOME: home, USERPROFILE: home, APPDATA: home, PACER_OLLAMA_PORT: String(ollama.address().port) },
    stdio: 'ignore',
  });
  try {
    const call = (method, where, body) => request(method, where, { body, port });
    const state = await waitFor('the second server', () => call('GET', '/api/state').catch(() => null));
    if (state.json.meta.claude) return ctx.skip('claude is installed for the whole system here');
    ollamaReply = says('No Claude needed.');
    const usual = (await call('POST', '/api/tasks', { projectId: 'P1', title: 'Claude task', run: true })).json;
    const made = (await call('POST', '/api/tasks', { projectId: 'P1', title: 'Local task', model: 'local', run: true })).json;
    const t = await waitFor('the Local task', async () => { const x = (await call('GET', `/api/tasks/${made.id}`)).json; return x.status === 'review' && x; });
    assert.equal(t.outcome, 'ok', JSON.stringify(t.log));
    assert.equal(t.report, 'No Claude needed.');
    const held = (await call('GET', `/api/tasks/${usual.id}`)).json;
    assert.equal(held.status, 'queued');
    assert.match(held.waitReason, /^Paused/);
    const after = (await call('GET', '/api/state')).json;
    assert.equal(after.usage.totals.all, 5, 'the Local run added $0');
    assert.equal(after.usage.byProject.P1.runs, 2);
  } finally { other.kill(); }
});

test('Stop ends the agent and everything it started', async () => {
  const state = await request('GET', '/api/state');
  const project = state.json.projects.find((p) => p.name === 'WeatherApp');
  const made = await request('POST', '/api/tasks', { body: { projectId: project.id, title: 'KEEP RUNNING until stopped' } });
  await request('POST', `/api/tasks/${made.json.id}/run`, { body: {} });
  const pids = await waitFor('the agent to start', () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim().split(' ').map(Number));
  assert.equal(pids.length, 2);
  assert.ok(pids.every(alive), 'the agent and its child are running');
  assert.equal((await getTask(made.json.id)).status, 'running');

  const stop = await request('POST', `/api/tasks/${made.json.id}/stop`, { body: {} });
  assert.equal(stop.status, 200, stop.text);
  const t = await waitFor('the task to stop', async () => {
    const x = await getTask(made.json.id);
    return x && x.status === 'review' && x;
  });
  assert.equal(t.outcome, 'stopped');
  await waitFor('both processes to end', () => !pids.some(alive), 10000);
});

test('a task needs a title and a project', async () => {
  const r = await request('POST', '/api/tasks', { body: { title: 'No project' } });
  assert.equal(r.status, 400);
});

// The guard that stops agents from committing or pushing.
function guard(command) {
  return spawnSync(process.execPath, [path.join(ROOT, 'guard', 'pre-tool.js')], {
    input: JSON.stringify({ tool_input: { command } }),
  }).status;
}

test('guard refuses git commit and push however they are spelled', () => {
  for (const c of [
    'git commit -m x',
    'git -c user.name=x commit -m y',
    'git -C /some/dir push origin main',
    'npm test && git commit -am "done"',
    'echo hi; git push',
  ]) assert.equal(guard(c), 2, c);
});

test('guard allows other git commands', () => {
  for (const c of ['git status', 'git diff', 'git log --oneline', 'echo "git commit later"']) {
    assert.equal(guard(c), 0, c);
  }
});
