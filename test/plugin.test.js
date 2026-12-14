const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const createPlugin = require('../index.js');

const VALUES = { V_in: 12.5, V_supercap: 8.75, I_in: 0.35, T_mcu: 299.1 };
const STATE = { state: 'POWER_ON_5V_ON', '5v_output_enabled': true, watchdog_enabled: false };

function createFakeApp() {
  const app = {
    messages: [],
    statuses: [],
    errors: [],
    handleMessage(id, delta) { app.messages.push(delta); },
    setPluginStatus(msg) { app.statuses.push(msg); },
    setPluginError(msg) { app.errors.push(msg); },
    debug() {},
    error() {},
  };
  return app;
}

function waitFor(predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('timed out waiting for condition'));
      setTimeout(check, 10);
    };
    check();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function valueDeltas(app) {
  return app.messages.filter((m) => m.updates[0].values);
}

let tmpDir;
let socketPath;
let server;
let requestCounts;
let handler;
let plugin;

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      requestCounts[req.url] = (requestCounts[req.url] || 0) + 1;
      handler(req, res);
    });
    server.listen(socketPath, resolve);
  });
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shrpi-test-'));
  socketPath = path.join(tmpDir, 'shrpid.sock');
  requestCounts = {};
  handler = (req, res) => {
    const body = req.url === '/values' ? VALUES : req.url === '/state' ? STATE : null;
    if (!body) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  await startServer();
});

afterEach(async () => {
  if (plugin) plugin.stop();
  plugin = null;
  if (server) {
    server.closeAllConnections && server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('publishes meta without invalid units and values from the daemon', async () => {
  const app = createFakeApp();
  plugin = createPlugin(app);
  plugin.start({ default_socket: socketPath, rate: 60 });

  await waitFor(() => valueDeltas(app).length >= 2 && app.statuses.length === 1);

  const meta = app.messages[0].updates[0].meta;
  const units = Object.fromEntries(meta.map((m) => [m.path, m.value.units]));
  assert.strictEqual(units['environment.sailorhat.mcu.temperature'], 'K');
  assert.strictEqual(units['environment.sailorhat.input.voltage'], 'V');
  assert.strictEqual(units['environment.sailorhat.input.amps'], 'A');
  assert.strictEqual(units['environment.sailorhat.capacitor.voltage'], 'V');
  assert.strictEqual(units['environment.sailorhat.state'], undefined);
  assert.strictEqual(units['environment.sailorhat.5v_output'], undefined);
  assert.strictEqual(units['environment.sailorhat.watchdog_enabled'], undefined);

  const values = {};
  valueDeltas(app).forEach((m) => m.updates[0].values.forEach((v) => { values[v.path] = v.value; }));
  assert.deepStrictEqual(values, {
    'environment.sailorhat.input.voltage': 12.5,
    'environment.sailorhat.capacitor.voltage': 8.75,
    'environment.sailorhat.input.amps': 0.35,
    'environment.sailorhat.mcu.temperature': 299.1,
    'environment.sailorhat.state': 'POWER_ON_5V_ON',
    'environment.sailorhat.5v_output': true,
    'environment.sailorhat.watchdog_enabled': false,
  });
  assert.deepStrictEqual(app.errors, []);
});

test('polls on the configured interval and stop() clears it', async () => {
  const app = createFakeApp();
  plugin = createPlugin(app);
  plugin.start({ default_socket: socketPath, rate: 0.1 });

  await waitFor(() => (requestCounts['/values'] || 0) >= 3);
  plugin.stop();
  await sleep(50); // let any in-flight request settle
  const countAfterStop = requestCounts['/values'];
  await sleep(350);
  assert.strictEqual(requestCounts['/values'], countAfterStop, 'no polling after stop()');
});

test('restarting does not duplicate the poll loop', async () => {
  const app = createFakeApp();
  plugin = createPlugin(app);
  const options = { default_socket: socketPath, rate: 0.2 };
  plugin.start(options);
  plugin.start(options);
  plugin.stop();
  plugin.start(options);

  await sleep(50);
  const base = requestCounts['/values'] || 0;
  await sleep(1000);
  const polls = requestCounts['/values'] - base;
  // A single loop at 200 ms gives ~5 polls per second; duplicated loops would give 10+.
  assert.ok(polls >= 3 && polls <= 6, `expected ~5 polls from one loop, got ${polls}`);
});

test('overlapping polls are skipped while requests are in flight', async () => {
  const app = createFakeApp();
  let skipped = 0;
  app.debug = (msg) => { if (/skipping run/.test(msg)) skipped++; };
  handler = (req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url === '/values' ? VALUES : STATE));
    }, 300);
  };
  plugin = createPlugin(app);
  // Poll every 100 ms while each response takes 300 ms (timeout is 1 s), so most
  // interval ticks land while the previous poll is still waiting.
  plugin.start({ default_socket: socketPath, rate: 0.1 });

  await sleep(1000);
  plugin.stop();
  assert.ok(skipped >= 3, `expected skipped polls, got ${skipped}`);
  // Without the guard this would be ~10 requests; with it, one every ~300 ms.
  assert.ok(requestCounts['/values'] <= 5, `too many requests: ${requestCounts['/values']}`);
});

test('a slow daemon times out and reports a plugin error', async () => {
  const app = createFakeApp();
  handler = () => { /* never respond */ };
  plugin = createPlugin(app);
  plugin.start({ default_socket: socketPath, rate: 0.3 });

  await waitFor(() => app.errors.length >= 1);
  assert.match(app.errors[0], /timed out after 1000 ms/);
  assert.strictEqual(valueDeltas(app).length, 0);
});

test('an unreachable socket reports a plugin error once, then status on recovery', async () => {
  server.closeAllConnections && server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  server = null;

  const app = createFakeApp();
  plugin = createPlugin(app);
  plugin.start({ default_socket: socketPath, rate: 0.1 });

  await waitFor(() => app.errors.length >= 1);
  assert.match(app.errors[0], /Unable to read Sailor Hat data/);
  await sleep(350);
  assert.strictEqual(app.errors.length, 1, 'error is only reported on state change');
  assert.strictEqual(app.statuses.length, 0);

  await startServer();
  await waitFor(() => app.statuses.length >= 1);
  assert.match(app.statuses[0], /Receiving data/);
  await sleep(300);
  assert.strictEqual(app.statuses.length, 1, 'status is only reported on state change');
});

test('invalid JSON reports a plugin error', async () => {
  const app = createFakeApp();
  handler = (req, res) => {
    res.writeHead(200);
    res.end('not json');
  };
  plugin = createPlugin(app);
  plugin.start({ default_socket: socketPath, rate: 60 });

  await waitFor(() => app.errors.length >= 1);
  assert.match(app.errors[0], /invalid JSON/);
});
