// SPDX-License-Identifier: AGPL-3.0-only
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const { readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { version } = require('../package.json');
const project = process.cwd();
const localRequire = createRequire(join(project, 'node_modules/@cloudflare/vitest-plugin/package.json'));
const { build } = localRequire('esbuild');
const { Miniflare, convertV4MiniflareOptions } = localRequire('miniflare');
function availabilityTotals({ history }) {
  return { days: history.days, percentage: history.percentage };
}
(async () => {
  const prepared = process.argv.includes('--prepared');
  if (!prepared) execFileSync('npm', ['run', 'pack:engine'], { stdio: 'inherit' });
  const filename = `irisbeat-${version}.tgz`;
  const artifact = 'dist/' + filename;
  const checksum = createHash('sha256').update(readFileSync(artifact)).digest('hex');
  if (!prepared) execFileSync('npm', ['run', 'pack:engine'], { stdio: 'pipe' });
  assert.equal(createHash('sha256').update(readFileSync(artifact)).digest('hex'), checksum, 'packing the same revision is reproducible');
  if (prepared) {
    const release = JSON.parse(readFileSync('dist/release.json'));
    assert.equal(checksum, release.sha256[filename], 'consume the exact prepared release artifact');
  } else writeFileSync('dist/SHA256SUMS', checksum + '  ' + filename + '\n');
  rmSync('test/consumer/node_modules', { recursive: true, force: true });
  rmSync('test/consumer/package-lock.json', { force: true });
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: join(project, 'test/consumer'), stdio: 'inherit' });
  execFileSync('npm', ['ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: join(project, 'test/consumer'), stdio: 'inherit' });
  execFileSync(join(project, 'node_modules/.bin/tsc'), ['--noEmit', '--resolveJsonModule', 'false', '--project', 'test/consumer/tsconfig.json'], { stdio: 'inherit' });
  const installed = JSON.parse(readFileSync('test/consumer/node_modules/irisbeat/package.json', 'utf8'));
  assert.equal(installed.version, version);
  const lock = JSON.parse(readFileSync('test/consumer/package-lock.json', 'utf8'));
  assert.equal(lock.packages['node_modules/irisbeat'].version, version);
  assert.equal(lock.packages['node_modules/irisbeat'].integrity, 'sha512-' + createHash('sha512').update(readFileSync(artifact)).digest('base64'));
  await require('./notification-delivery.cjs').testInstalledDelivery();
  const script = (await build({ entryPoints: ['test/consumer/worker.ts'], bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['cloudflare:workers'], plugins: [{
    name: 'substitute-external-tcp-target',
    setup(builder) {
      builder.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test-target' }));
      builder.onLoad({ filter: /.*/, namespace: 'test-target' }, () => ({ contents: `export function connect(address) { return {
        opened: fetch('https://tcp-target.example/' + encodeURIComponent(address.hostname) + '/' + address.port).then(response => { if (!response.ok) throw new Error('refused'); }),
        closed: Promise.resolve(), close: async () => {},
      }; }` }));
    },
  }] })).outputFiles[0].text;
  const deliveries = [], queued = [];
  const policyGates = new Map();
  let targetCount = 0;
  let outcome = 503;
  let queueFails = false;
  let releaseQueue, enqueueStarted;
  let holdQueue = false;
  let overlapAction;
  let now = 0;
  const workerOptions = { name: 'consumer', modules: true, script, compatibilityDate: '2026-11-13', bindings: { STATUS_RENDER_INTERVAL_SECONDS: '0' }, durableObjects: { MONITORING: { className: 'MonitoringContext', useSQLite: true } }, outboundService: async request => {
    if (request.url.startsWith('https://policy-gate.example/')) {
      const gate = policyGates.get(new URL(request.url).pathname.slice(1));
      gate.captured(); await gate.released;
      return new Response(null, { status: 204 });
    }
    if (request.url.startsWith('https://delivery.example/')) { deliveries.push(await request.json()); return new Response(null, { status: 204 }); }
    if (request.url === 'https://queue.example/accepted') {
      const jobs = await request.json();
      queued.push(...jobs);
      if (holdQueue && jobs.some(({ event }) => event.kind.startsWith('incident.'))) await new Promise(resolve => { releaseQueue = resolve; enqueueStarted(); });
      return new Response(null, { status: queueFails ? 503 : 204 });
    }
    targetCount++;
    if (overlapAction) await overlapAction();
    return new Response(null, { status: outcome });
  } };
  const withoutQueue = new Miniflare(convertV4MiniflareOptions({
    ...workerOptions,
    durableObjects: { MONITORING: { className: 'MonitoringContextWithoutQueue', useSQLite: true } },
  }));
  try {
    const requestWithoutQueue = (path, method = 'GET', body, at = 0) =>
      withoutQueue.dispatchFetch('https://a.example' + path, {
        method, headers: { authorization: 'Bearer editor', 'content-type': 'application/json', 'x-test-at': String(at) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    assert.equal((await requestWithoutQueue('/api/operator/webhook', 'PUT', { url: 'https://webhook.example/legacy' })).status, 200);
    const created = await requestWithoutQueue('/api/operator/monitors', 'POST', {
      name: 'Unselected without Queue', url: 'https://target.example/', failureThreshold: 1,
    });
    assert.equal(created.status, 201);
    const { monitor } = await created.json();
    assert.deepEqual(monitor.destinationIds, []);
    assert.equal((await requestWithoutQueue('/test-tick?at=60000', 'GET', undefined, 60_000)).status, 200);
    const status = await (await requestWithoutQueue('/api/operator', 'GET', undefined, 60_000)).json();
    const incident = status.incidents.find(incident => incident.monitorId === monitor.id);
    assert.equal(incident?.openedAt, 60_000, 'the unselected Monitor opening commits without a Queue');
    assert.equal(incident.closedAt, null);
    assert.deepEqual(deliveries, [], 'without a Queue, the unchanged override must never send');
    console.log('PASS installed consumer without a Queue: unselected Monitor commits an Incident without invoking the legacy override');
  } finally { await withoutQueue.dispose(); }

  const mf = new Miniflare(convertV4MiniflareOptions(workerOptions));
  let nextPolicyRevision = 0;
  const request = (host, path, method = 'GET', body, token = 'editor') => {
    // This single test driver models the trusted policy source, outside Worker isolate lifetimes.
    if (path.startsWith('/test-pause?') && !path.includes('value=omit') && !path.includes('policyRevision='))
      path += '&policyRevision=' + ++nextPolicyRevision;
    return mf.dispatchFetch('https://' + host + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-test-at': String(now) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };
  const tick = at => { now = at; return request('a.example', '/test-tick?at=' + at); };
  const selectWebhook = async path => {
    const { destinations } = await (await request('a.example', '/api/operator')).json();
    assert.equal(destinations.length, 1);
    assert.equal((await request('a.example', path, 'PATCH', { destinationIds: [destinations[0].id] })).status, 200);
  };
  const queuedLabels = () => queued.map(({ event }) => event.monitorName + ': ' + event.kind);
  const incidentJobs = () => queued.filter(({ event }) => event.kind.startsWith('incident.'));
  const incidentTransitionsFor = monitorId => incidentJobs().filter(job => job.monitorId === monitorId).map(job => job.event.kind);
  try {
    const spec = await request('a.example', '/api/v1/openapi.json');
    assert.equal(spec.status, 200, 'packed Worker serves its v1 spec');
    assert.equal(spec.headers.get('Content-Type'), 'application/json');
    assert.equal(await spec.text(), JSON.stringify(JSON.parse(readFileSync('docs/openapi.json', 'utf8'))));
    const recipientScript = await request('a.example', '/notifications/confirm.js');
    assert.equal(recipientScript.status, 200, 'packed Worker serves its compiled browser asset');
    assert.match(recipientScript.headers.get('Content-Type'), /^text\/javascript/);
    assert.match(await recipientScript.text(), /location\.hash/);
    {
      const response = await mf.dispatchFetch('https://a.example/api/status/events/v2', { headers: { Upgrade: 'websocket', Origin: 'https://a.example', 'x-test-at': String(now) } });
      assert.equal(response.status, 101, 'packed consumer routes public upgrades');
      const socket = response.webSocket;
      socket.accept();
      const messages = [];
      socket.addEventListener('message', event => { messages.push(event.data); });
      const settle = () => new Promise(resolve => setTimeout(resolve, 30));
      await request('b.example', '/api/operator', 'PUT', { pageName: 'Other context' });
      const created = await (await request('a.example', '/api/operator/monitors', 'POST', { name: 'Private socket producer', kind: 'heartbeat', published: false })).json();
      await settle(); assert.deepEqual(messages, [], 'private changes and other contexts remain silent');
      await request('a.example', '/api/operator/monitors/' + created.monitor.id, 'DELETE');
      await request('a.example', '/api/operator', 'PUT', { pageName: 'Public consumer' });
      await settle(); assert.deepEqual(messages.map(JSON.parse), [{ type: 'changed', revision: 1, scopes: ['page'] }], 'only a scoped public hint crosses the consumer boundary');
      assert.equal((await (await request('a.example', '/api/status')).json()).pageName, 'Public consumer');
      const closed = new Promise(resolve => socket.addEventListener('close', resolve, { once: true }));
      socket.close(); await closed;
    }
    {
      // Use wall time for this real socket exchange; deterministic dispatch tests below retain their clock.
      const previousNow = now; now = Date.now();
      const socketResponse = await mf.dispatchFetch('https://a.example/api/operator/events/v2', { headers: { Upgrade: 'websocket', Origin: 'https://a.example', 'x-test-at': String(now) } });
      assert.equal(socketResponse.status, 101);
      const socket = socketResponse.webSocket; socket.accept();
      const messages = []; socket.addEventListener('message', event => { messages.push(event.data); });
      const settle = () => new Promise(resolve => setTimeout(resolve, 30));
      await request('a.example', '/test-operator-permission?value=reader');
      const grant = await request('a.example', '/api/operator/events/ticket', 'POST', undefined, 'reader');
      assert.equal(grant.status, 200, 'hosted readers can obtain operator tickets');
      socket.send(JSON.stringify({ type: 'auth', ticket: (await grant.json()).ticket }));
      await settle(); assert.deepEqual(messages, ['authorized']);
      assert.equal((await request('a.example', '/api/operator/monitors', 'POST', { name: 'Denied', kind: 'heartbeat' }, 'reader')).status, 403);
      assert.equal(Object.hasOwn(await (await request('a.example', '/api/operator', 'GET', undefined, 'reader')).json(), 'webhookUrl'), false);
      await request('a.example', '/test-operator-permission?value=editor');
      await request('b.example', '/api/operator', 'PUT', { pageName: 'Other operator context' });
      await settle(); assert.deepEqual(messages, ['authorized'], 'other contexts cannot reach an operator subscription');
      const created = await (await request('a.example', '/api/operator/monitors', 'POST', { name: 'Private operator producer', kind: 'heartbeat', published: false })).json();
      await settle(); assert.deepEqual(messages.map(message => message === 'authorized' ? message : JSON.parse(message).type), ['authorized', 'changed'], 'reader receives notification only; authorized HTTP owns the projection');
      socket.send('ack'); await settle();
      const renewal = await request('a.example', '/api/operator/events/ticket', 'POST');
      socket.send(JSON.stringify({ type: 'renew', ticket: (await renewal.json()).ticket }));
      await settle(); assert.deepEqual(messages.map(message => message === 'authorized' ? message : JSON.parse(message).type), ['authorized', 'changed', 'authorized'], 'permission promotion renews in place');
      await request('a.example', '/test-operator-permission?value=revoked');
      assert.equal((await request('a.example', '/api/operator/events/ticket', 'POST')).status, 401, 'unchanged bearer cannot renew after hosted revocation');
      assert.equal((await request('a.example', '/api/operator')).status, 401, 'snapshot checks remain independent');
      const closed = new Promise(resolve => socket.addEventListener('close', event => resolve(event.code), { once: true }));
      socket.send(JSON.stringify({ type: 'renew', ticket: 'denied' }));
      assert.equal(await closed, 1008);
      await request('a.example', '/test-operator-permission?value=reset');
      await request('a.example', '/api/operator/monitors/' + created.monitor.id, 'DELETE');
      now = previousNow;
    }
    {
      const evidence = [];
      for (const newerPaused of [true, false]) for (const source of ['request', 'schedule']) {
        // Gate a substituted external dependency after the adapter captured its trusted policy.
        let captured, release;
        const started = new Promise(resolve => { captured = resolve; });
        const released = new Promise(resolve => { release = resolve; });
        policyGates.set(source, { captured, released });
        await request('ordering.example', '/test-pause?value=' + !newerPaused);
        const created = await (await request('ordering.example', '/api/operator/monitors', 'POST', { name: 'Delayed ' + source, url: 'https://target.example/', failureThreshold: 100 })).json();
        if (source === 'schedule') await request('ordering.example', '/test-delay-contexts');
        const delayed = source === 'request'
          ? request('ordering.example', '/api/status?test-delay-resolve=1')
          : tick(now);
        await started;
        await request('ordering.example', '/test-pause?value=' + newerPaused);
        const newer = await (await request('ordering.example', '/api/status')).json();
        assert.equal(newer.paused, newerPaused, 'new trusted policy applied before releasing old snapshot');
        const beforeTargets = targetCount;
        release(); await delayed;
        // Omit further propagation to observe persisted state through requests and a legacy-ID schedule.
        await request('ordering.example', '/test-pause?value=omit');
        await tick(now + 60_000);
        const current = await (await request('ordering.example', '/api/status')).json();
        const observed = { source, newerPaused: newer.paused, finalPaused: current.paused, newlyDispatched: targetCount - beforeTargets };
        console.log('PAUSE ORDERING ' + JSON.stringify(observed));
        evidence.push(observed);
        await request('ordering.example', '/api/operator/monitors/' + created.monitor.id, 'DELETE');
      }
      assert.deepEqual(evidence, [
        { source: 'request', newerPaused: true, finalPaused: true, newlyDispatched: 0 },
        { source: 'schedule', newerPaused: true, finalPaused: true, newlyDispatched: 0 },
        { source: 'request', newerPaused: false, finalPaused: false, newlyDispatched: 1 },
        { source: 'schedule', newerPaused: false, finalPaused: false, newlyDispatched: 2 },
      ], 'older adapter snapshots must not undo a newer pause or dispatch outbound attempts');
      now = 0;
    }
    {
      const host = 'ordering.example';
      const apply = metadata => request(host, '/api/status?test-policy=' + encodeURIComponent(JSON.stringify(metadata)));
      const read = async () => (await request(host, '/api/status')).json();
      const schedule = entries => request(host, '/test-contexts?value=' + encodeURIComponent(JSON.stringify(entries)));
      const rejectedTick = () => request(host, '/test-tick?at=' + now + '&expect-reject=1');
      const revision = nextPolicyRevision + 1000;
      nextPolicyRevision = revision + 100;
      const beforeTargets = targetCount;
      const beforeMalformed = await read();
      for (const metadata of [
        { paused: true }, { policyRevision: revision },
        ...[null, -1, 1.5, '1', 9007199254740992].map(policyRevision => ({ paused: true, policyRevision })),
        { paused: 'false', policyRevision: revision }, { paused: null, policyRevision: revision },
      ]) {
        assert.equal((await apply(metadata)).status, 500, 'malformed request policy rejected');
        await schedule([{ id: host, ...metadata }]);
        assert.equal((await rejectedTick()).status, 409, 'malformed scheduled policy rejected');
        assert.deepEqual(await read(), beforeMalformed, 'malformed policy leaves status and history unchanged');
      }
      assert.equal(targetCount, beforeTargets);
      await request(host, '/test-contexts');
      assert.equal((await apply({ paused: true, policyRevision: revision })).status, 200);
      assert.equal((await apply({ paused: true, policyRevision: revision })).status, 200, 'equal revision and state idempotent');
      assert.equal((await apply({ paused: false, policyRevision: revision })).status, 500, 'equal revision conflicting state rejected');
      assert.equal((await read()).paused, true);
      await schedule([{ id: host, paused: false, policyRevision: revision }]);
      assert.equal((await rejectedTick()).status, 409, 'persisted revision conflict rejects schedules too');
      await request(host, '/test-contexts');
      await mf.setOptions(convertV4MiniflareOptions({ ...workerOptions, script: script + '\n// Restart policy ordering' }));
      assert.equal((await (await apply({ paused: false, policyRevision: revision - 1 })).json()).paused, true, 'older resume ignored after restart');
      assert.equal((await apply({ paused: false, policyRevision: revision })).status, 500, 'equal revision conflict persists after restart');
      assert.equal((await read()).paused, true, 'omission preserves persisted policy');
      assert.equal((await (await apply({ paused: false, policyRevision: revision + 1 })).json()).paused, false, 'newer resume applies');
      const created = await (await request(host, '/api/operator/monitors', 'POST', { name: 'Ordering counts', url: 'https://target.example/' })).json();
      await tick(60_000);
      await apply({ paused: false, policyRevision: revision + 2 });
      await apply({ paused: true, policyRevision: revision + 1 });
      assert.equal((await read()).paused, false, 'higher same-state revision advances ordering');
      await tick(120_000);
      const current = await (await request(host, '/api/operator')).json();
      assert.ok(current.incidents.some(row => row.monitorId === created.monitor.id), 'higher same-state revision preserves consecutive counts');
      await request(host, '/api/operator/monitors/' + created.monitor.id, 'DELETE');
      const duplicate = { id: host, paused: true, policyRevision: revision + 3 };
      await schedule([duplicate, duplicate]);
      assert.equal((await rejectedTick()).status, 200, 'identical scheduled descriptors accepted');
      assert.equal((await read()).paused, true);
      await schedule([duplicate, { ...duplicate, paused: false }]);
      assert.equal((await rejectedTick()).status, 409, 'conflicting duplicates fail closed');
      await schedule([duplicate, { ...duplicate, policyRevision: revision + 4 }]);
      assert.equal((await rejectedTick()).status, 409, 'different-revision duplicates rejected before dispatch');
      await request(host, '/test-contexts');
      await apply({ paused: false, policyRevision: revision + 3 }); // Conflict cannot change the stored true.
      assert.equal((await read()).paused, true);
      const concurrent = await Promise.all([
        apply({ paused: false, policyRevision: revision + 4 }),
        apply({ paused: true, policyRevision: revision + 6 }),
        apply({ paused: false, policyRevision: revision + 5 }),
        apply({ paused: true, policyRevision: revision + 6 }),
      ]);
      assert.deepEqual(concurrent.map(response => response.status), [200, 200, 200, 200]);
      assert.equal((await read()).paused, true, 'concurrent arrivals retain highest trusted revision');
      await apply({ paused: false, policyRevision: revision + 7 });
      now = 0;
      console.log('PASS installed policy revisions: malformed metadata, equal-revision conflicts/idempotence, persisted ordering, omission, higher same-state counts, duplicate descriptors and concurrent arrivals');
    }
    deliveries.length = 0; queued.length = 0;
    const unselected = await (await request('ordering.example', '/api/operator/monitors', 'POST', {
      name: 'Unselected', url: 'https://target.example/', failureThreshold: 1,
    })).json();
    await tick(60_000);
    const unselectedStatus = await (await request('ordering.example', '/api/operator')).json();
    assert.ok(unselectedStatus.incidents.some(incident => incident.monitorId === unselected.monitor.id));
    assert.deepEqual(queued, [], 'zero selections produce no Queue jobs');
    assert.deepEqual(deliveries, [], 'a Queue-enabled context never invokes the legacy override');
    await request('ordering.example', '/api/operator/monitors/' + unselected.monitor.id, 'DELETE');
    now = 0;
    assert.equal((await request('a.example', '/test-unsupported-version')).status, 409);
    new (require('node:vm').Script)(await (await request('a.example', '/operator.js')).text());
    await request('a.example', '/api/operator/monitors', 'POST', { name: 'Private API', url: 'https://target.example/', published: false });
    await request('a.example', '/api/operator/webhook', 'PUT', { url: 'https://webhook.example/private-token' });
    const privateStatus = await (await request('a.example', '/api/operator')).json();
    await selectWebhook('/api/operator/monitors/' + privateStatus.monitor.id);
    await request('b.example', '/api/operator/monitors', 'POST', { name: 'Other API', url: 'https://other.example/', failureThreshold: 100 });
    await tick(60_000); await tick(120_000); await tick(180_000);
    assert.equal(queued.length, 1, 'one committed opening produces one selected job');
    assert.equal(queued[0].event.at, 120_000);
    outcome = 204; await tick(240_000); await tick(300_000);
    assert.equal(queued[1].event.incidentId, queued[0].event.incidentId);
    assert.equal(queued[1].event.at, 300_000);
    assert.deepEqual(queuedLabels(), ['Private API: incident.opened', 'Private API: incident.recovered']);
    assert.deepEqual(deliveries, [], 'selected jobs never invoke the legacy override');
    const a = await (await request('a.example', '/api/operator')).json();
    const b = await (await request('b.example', '/api/operator')).json();
    assert.equal(a.incidents.length, 1); assert.equal(b.incidents.length, 0);
    assert.equal(a.monitor.history.days.length, 90);
    assert.equal(a.monitor.history.percentage, 40);
    assert.equal(a.monitor.history.days.at(-1).state, 'degraded');
    assert.equal((await (await request('a.example', '/api/status')).json()).monitors.length, 0, 'private history never leaks');
    const historyReader = await (await request('a.example', '/api/operator', 'GET', undefined, 'reader')).json();
    assert.deepEqual(historyReader.monitor.history, a.monitor.history, 'reader retains private history');
    assert.equal(JSON.stringify(queued).includes('private-token'), false);
    const created = await request('a.example', '/api/operator/monitors', 'POST', { name: 'Producer', kind: 'heartbeat', silenceSeconds: 60, recoveryThreshold: 1 });
    assert.equal(created.status, 201);
    const heartbeat = (await created.json()).monitors.at(-1);
    await selectWebhook('/api/operator/monitors/' + heartbeat.id);
    const rotationPath = '/api/operator/monitors/' + heartbeat.id + '/heartbeat-secret';
    const { secret } = await (await request('a.example', rotationPath, 'POST')).json();
    assert.equal((await request('b.example', '/heartbeat', 'POST', undefined, secret)).status, 401);
    queueFails = true;
    await tick(360_000); await tick(370_000);
    assert.equal(queued.length, 3, 'failed enqueue never repeats the opening');
    assert.deepEqual(deliveries, [], 'enqueue failure does not fall back to broadcast');
    queueFails = false;
    assert.equal((await (await request('a.example', '/api/operator')).json()).monitors.at(-1).state, 'down');
    now = 375_000;
    assert.equal((await request('a.example', '/heartbeat', 'POST', 'ignored body', secret)).status, 204);
    assert.equal((await (await request('a.example', '/api/operator')).json()).monitors.at(-1).state, 'up');
    const replacement = await (await request('a.example', rotationPath, 'POST')).json();
    assert.equal((await request('a.example', '/heartbeat', 'POST', undefined, secret)).status, 401);
    assert.equal((await request('a.example', '/heartbeat', 'POST', undefined, replacement.secret)).status, 204);
    const reader = await (await request('a.example', '/api/operator', 'GET', undefined, 'reader')).json();
    assert.equal(JSON.stringify(reader).includes('private-token'), false);
    assert.equal((await request('a.example', rotationPath, 'POST', undefined, 'reader')).status, 403);
    assert.deepEqual(queuedLabels().slice(2), ['Producer: incident.opened', 'Producer: incident.recovered']);
    await request('a.example', '/api/operator/monitors/' + heartbeat.id, 'DELETE');
    outcome = 503;
    const tcpResponse = await request('b.example', '/api/operator/monitors', 'POST', { name: 'Private database', kind: 'tcp', hostname: 'db.example', port: 5432, failureThreshold: 1, recoveryThreshold: 1, published: false });
    assert.equal(tcpResponse.status, 201);
    const tcp = (await tcpResponse.json()).monitors.at(-1);
    const tcpDestination = await (await request('b.example', '/api/operator/destinations', 'POST', { url: 'https://webhook.example/tenant-b' })).json();
    assert.equal((await request('b.example', '/api/operator/monitors/' + tcp.id, 'PATCH', { destinationIds: [tcpDestination.destinations[0].id] })).status, 200);
    assert.equal((await request('b.example', '/api/operator/monitors', 'POST', { name: 'Over allowance', kind: 'heartbeat' })).status, 409);
    await tick(420_000);
    outcome = 204; await tick(480_000);
    assert.deepEqual(incidentTransitionsFor(tcp.id), ['incident.opened', 'incident.recovered']);
    assert.notEqual(queued.find(job => job.monitorId === tcp.id).contextId, queued[0].contextId);
    assert.equal((await (await request('b.example', '/api/status')).json()).monitors.some(monitor => monitor.id === tcp.id), false);
    // Verify the Queue path from the installed engine, with no tenant left checking in parallel.
    for (const host of ['a.example', 'b.example']) {
      const current = await (await request(host, '/api/operator')).json();
      for (const monitor of current.monitors) await request(host, '/api/operator/monitors/' + monitor.id, 'DELETE');
    }
    for (const kind of ['http', 'tcp', 'heartbeat']) {
      const base = now + 60_000;
      now = base; outcome = 204;
      const target = kind === 'http' ? { url: 'https://target.example/' } : kind === 'tcp' ? { hostname: 'db.example', port: 5432 } : { silenceSeconds: 60 };
      const added = await (await request('a.example', '/api/operator/monitors', 'POST', { name: 'Maintenance ' + kind, kind, ...target })).json();
      const monitor = added.monitors.at(-1);
      const path = '/api/operator/monitors/' + monitor.id;
      await selectWebhook(path);
      const credential = kind === 'heartbeat' ? (await (await request('a.example', path + '/heartbeat-secret', 'POST')).json()).secret : null;
      const receipt = () => request('a.example', '/heartbeat', 'POST', undefined, credential);
      if (credential) await receipt(); else await tick(base);
      const before = incidentJobs().length;
      assert.equal((await request('a.example', path + '/maintenance', 'PUT', { endsAt: base + 180_000 })).status, 200);
      outcome = 503;
      await tick(base + 60_000); await tick(base + 120_000);
      let state = await (await request('a.example', '/api/operator')).json();
      assert.equal(state.monitor.state, 'maintenance');
      assert.equal(state.monitor.lastResult.outcome, 'maintenance');
      assert.equal(incidentJobs().length, before, kind + ' Maintenance failure suppresses Incident jobs');
      if (credential) { now = base + 130_000; await receipt(); }
      await tick(base + 180_000);
      if (credential) assert.equal((await (await request('a.example', '/api/operator')).json()).monitor.state, 'up', 'fresh receipt survives expiry');
      await tick(base + 240_000);
      assert.equal(incidentJobs().length, before + 1, kind + ' opens only after Maintenance');
      const opening = incidentJobs().at(-1).event;
      assert.equal(opening.kind, 'incident.opened');
      await request('a.example', path + '/maintenance', 'PUT', { endsAt: base + 600_000 });
      outcome = 204;
      for (const at of [base + 300_000, base + 360_000]) { now = at; if (credential) await receipt(); else await tick(at); }
      state = await (await request('a.example', '/api/operator')).json();
      assert.equal(state.incidents.find(incident => incident.id === opening.incidentId).closedAt, null);
      assert.equal(incidentJobs().length, before + 1, kind + ' Maintenance recovery suppresses Incident jobs');
      await request('a.example', path + '/maintenance', 'DELETE');
      now = base + 420_000; if (credential) await receipt(); else await tick(now);
      assert.equal(incidentJobs().length, before + 1, 'first post-window success cannot recover');
      now = base + 480_000; if (credential) await receipt(); else await tick(now);
      assert.equal(incidentJobs().length, before + 2, kind + ' recovers once after Maintenance');
      assert.equal(incidentJobs().at(-1).event.incidentId, opening.incidentId);
      assert.equal(incidentJobs().at(-1).event.kind, 'incident.recovered');
      await request('a.example', path, 'DELETE');
    }
    for (const kind of ['http', 'tcp']) {
      const base = now + 60_000;
      now = base; outcome = 503;
      const target = kind === 'http' ? { url: 'https://target.example/' } : { hostname: 'db.example', port: 5432 };
      const added = await (await request('a.example', '/api/operator/monitors', 'POST', { name: 'Overlap ' + kind, kind, ...target })).json();
      const path = '/api/operator/monitors/' + added.monitors.at(-1).id;
      await selectWebhook(path);
      const before = incidentJobs().length;
      overlapAction = async () => {
        overlapAction = undefined;
        now = base + 1_000;
        await request('a.example', path + '/maintenance', 'PUT', { endsAt: base + 5_000 });
        now = base + 2_000;
        await request('a.example', path + '/maintenance', 'PUT', { endsAt: base + 3_000 });
        now = base + 2_500;
        await request('a.example', path + '/maintenance', 'DELETE');
      };
      await tick(base);
      let current = await (await request('a.example', '/api/operator')).json();
      assert.deepEqual(current.monitor.lastResult, { at: base, outcome: 'maintenance' });
      assert.equal(incidentJobs().length, before, kind + ' completed window overlap suppresses Incident jobs');
      await tick(base + 60_000);
      assert.equal(incidentJobs().length, before, 'overlap does not seed failure counts');
      await tick(base + 120_000);
      const incidentId = incidentJobs().at(-1).event.incidentId;
      assert.equal(incidentJobs().length, before + 1);
      now = base + 179_000;
      await request('a.example', path + '/maintenance', 'PUT', { endsAt: base + 185_000 });
      outcome = 204;
      let expiredWindow = 'not evaluated';
      overlapAction = async () => {
        overlapAction = undefined;
        now = base + 181_000;
        await request('a.example', path + '/maintenance', 'PUT', { endsAt: base + 182_000 });
        now = base + 182_000;
        expiredWindow = (await (await request('a.example', '/api/operator')).json()).monitor.maintenance;
      };
      await tick(base + 180_000);
      assert.equal(expiredWindow, null);
      current = await (await request('a.example', '/api/operator')).json();
      assert.deepEqual(current.monitor.lastResult, { at: base + 180_000, outcome: 'maintenance' });
      assert.equal(current.incidents.find(candidate => candidate.id === incidentId).closedAt, null);
      assert.equal(incidentJobs().length, before + 1, kind + ' overlap after replacement expiry suppresses Incident jobs');
      await tick(base + 240_000);
      assert.equal(incidentJobs().length, before + 1, 'overlap does not seed recovery counts');
      await tick(base + 300_000);
      assert.equal(incidentJobs().length, before + 2);
      assert.equal(incidentJobs().at(-1).event.incidentId, incidentId);
      assert.equal(incidentJobs().at(-1).event.kind, 'incident.recovered');
      await request('a.example', path, 'DELETE');
    }
    // A committed event can wait on Queue acceptance while Maintenance starts.
    now += 60_000; outcome = 503;
    const pending = await (await request('a.example', '/api/operator/monitors', 'POST', { name: 'Committed before window', url: 'https://target.example/', failureThreshold: 1 })).json();
    const pendingId = pending.monitors.at(-1).id;
    await selectWebhook('/api/operator/monitors/' + pendingId);
    holdQueue = true;
    const submitted = new Promise(resolve => { enqueueStarted = resolve; });
    let dispatched = false;
    const dispatch = tick(now).then(() => { dispatched = true; });
    await submitted;
    await request('a.example', '/api/operator/monitors/' + pendingId + '/maintenance', 'PUT', { endsAt: now + 180_000 });
    assert.equal(dispatched, false, 'scheduled dispatch awaits Queue acceptance');
    releaseQueue();
    await dispatch;
    holdQueue = false;
    await request('a.example', '/api/operator/monitors/' + pendingId, 'DELETE');
    // Exercise pause through the actual installed contract, never through DO internals.
    const policy = (value, source) => request('a.example', '/test-pause?value=' + value + (source ? '&source=' + source : ''));
    const read = async (host = 'a.example') => (await request(host, '/api/operator')).json();
    for (const kind of ['http', 'tcp', 'heartbeat']) {
      const base = now + 60_000;
      now = base; outcome = 503;
      const target = kind === 'http' ? { url: 'https://target.example/' } : kind === 'tcp' ? { hostname: 'db.example', port: 5432 } : { silenceSeconds: 60 };
      const added = await (await request('a.example', '/api/operator/monitors', 'POST', { name: 'Pause ' + kind, kind, ...target })).json();
      const path = '/api/operator/monitors/' + added.monitors.at(-1).id;
      await selectWebhook(path);
      const credential = kind === 'heartbeat' ? (await (await request('a.example', path + '/heartbeat-secret', 'POST')).json()).secret : null;
      const receipt = () => request('a.example', '/heartbeat', 'POST', undefined, credential);
      await tick(base + 60_000); await tick(base + 120_000);
      const before = await read();
      const incident = before.incidents.find(row => row.monitorId === before.monitor.id && row.closedAt === null);
      assert.ok(incident, kind + ' existing Incident');
      await request('a.example', path + '/maintenance', 'PUT', { endsAt: base + 600_000 });
      const counts = [targetCount, queued.length];
      await policy('true', 'schedule');
      await tick(base + 180_000);
      assert.equal((await read()).paused, true, 'scheduled descriptor pauses persisted context');
      await policy('omit');
      await mf.setOptions(convertV4MiniflareOptions({ ...workerOptions, script: script + '\n// Restart for pause ' + kind }));
      assert.equal((await read()).paused, true, 'stored pause survives consumer runtime restart');
      now = base + 240_000;
      if (credential) {
        assert.equal((await receipt()).status, 204);
        assert.equal((await request('b.example', '/heartbeat', 'POST', undefined, credential)).status, 401);
      }
      await tick(base + 240_000);
      const paused = await read();
      assert.equal(paused.paused, true, 'omitted request and schedule metadata preserve pause');
      assert.equal(paused.monitor.state, 'paused');
      assert.deepEqual(availabilityTotals(paused.monitor), availabilityTotals(before.monitor), kind + ' pause retains bars/denominator');
      assert.deepEqual(paused.monitor.lastResult, before.monitor.lastResult);
      assert.deepEqual([targetCount, queued.length], counts, kind + ' pause suppresses checking and Queue handoff');
      assert.ok((await (await request('a.example', '/')).text()).includes('Monitoring paused'));
      assert.equal((await read('b.example')).paused, false);
      if (kind === 'tcp') { await policy('false', 'schedule'); await tick(base + 240_000); }
      else { await policy('false', 'request'); await read(); }
      assert.equal((await read()).monitor.state, 'maintenance', 'unexpired Maintenance resumes');
      await request('a.example', path + '/maintenance', 'DELETE');
      outcome = 204;
      now = base + 300_000;
      if (credential) await tick(now); // Fresh receipt does not recover an existing Incident.
      assert.equal((await read()).incidents.find(row => row.id === incident.id).closedAt, null);
      if (credential) await receipt(); else await tick(now);
      assert.equal((await read()).incidents.find(row => row.id === incident.id).closedAt, null, 'one post-resume success is insufficient');
      if (credential) { await policy('false', 'request'); await read(); }
      now = base + 360_000;
      if (credential) await receipt(); else await tick(now);
      assert.equal((await read()).incidents.find(row => row.id === incident.id).closedAt, now, 'repeated explicit resume is idempotent');
      assert.deepEqual(queued.slice(counts[1]).map(job => job.event.kind), ['maintenance.ended', 'incident.recovered']);
      await request('a.example', path, 'DELETE');
      await policy('omit');
    }
    for (const kind of ['http', 'tcp']) {
      now += 60_000; outcome = 503;
      const target = kind === 'http' ? { url: 'https://target.example/' } : { hostname: 'db.example', port: 5432 };
      const created = await (await request('a.example', '/api/operator/monitors', 'POST', { name: 'Pending ' + kind, kind, ...target })).json();
      const path = '/api/operator/monitors/' + created.monitor.id;
      await selectWebhook(path);
      const counts = queued.length;
      overlapAction = async () => {
        overlapAction = undefined;
        await policy('true', 'request'); await read();
        await policy('false', 'request'); await read();
      };
      await tick(now);
      assert.equal((await read()).monitor.lastResult, null, kind + ' pause/resume while pending discards late result');
      assert.equal((await read()).monitor.history.percentage, null);
      await tick(now + 60_000);
      assert.equal(queued.length, counts, 'discarded attempt cannot seed detector counts');
      await tick(now + 60_000);
      assert.equal(queued.length, counts + 1);
      const open = await read();
      const openIncident = open.incidents.find(row => row.monitorId === open.monitor.id && row.closedAt === null);
      outcome = 204;
      overlapAction = async () => {
        overlapAction = undefined;
        await policy('true', 'request'); await read();
        await policy('false', 'request'); await read();
      };
      await tick(now + 60_000);
      assert.deepEqual((await read()).monitor.lastResult, open.monitor.lastResult, 'paused pending recovery leaves prior result intact');
      assert.deepEqual(availabilityTotals((await read()).monitor), availabilityTotals(open.monitor));
      assert.equal((await read()).incidents.find(row => row.id === openIncident.id).closedAt, null);
      await tick(now + 60_000);
      assert.equal(queued.length, counts + 1, 'discarded recovery does not seed counts');
      await tick(now + 60_000);
      assert.equal(queued.length, counts + 2);
      await request('a.example', path, 'DELETE');
      await policy('omit');
    }
    // Fresh and silent producers resume independently; a paused-only UTC day stays empty.
    now = Math.ceil((now + 60_000) / 86_400_000) * 86_400_000;
    const freshResponse = await (await request('a.example', '/api/operator/monitors', 'POST', { name: 'Fresh producer', kind: 'heartbeat', silenceSeconds: 60 })).json();
    const freshPath = '/api/operator/monitors/' + freshResponse.monitor.id;
    const freshSecret = (await (await request('a.example', freshPath + '/heartbeat-secret', 'POST')).json()).secret;
    await request('a.example', '/api/operator/monitors', 'POST', { name: 'Silent producer', kind: 'heartbeat', silenceSeconds: 60 });
    await policy('true', 'request'); await read();
    now += 86_400_000;
    assert.equal((await request('a.example', '/heartbeat', 'POST', undefined, freshSecret)).status, 204);
    await tick(now);
    let producers = await read();
    for (const monitor of producers.monitors) {
      assert.deepEqual(monitor.history.days.at(-1), { date: new Date(now).toISOString().slice(0, 10), state: 'empty', successes: 0, failures: 0, maintenance: 0 });
      assert.equal(monitor.history.percentage, null);
    }
    await policy('false', 'schedule'); await policy('omit', 'request'); await tick(now);
    producers = await read();
    assert.equal(producers.incidents.some(row => row.monitorId === freshResponse.monitor.id), false, 'fresh paused receipt prevents invented outage');
    assert.ok(producers.incidents.some(row => row.monitorId === producers.monitors[1].id && row.closedAt === null), 'stale producer follows normal silence evaluation');
    for (const monitor of producers.monitors) await request('a.example', '/api/operator/monitors/' + monitor.id, 'DELETE');
    await policy('omit');
    for (const kind of ['http', 'tcp']) {
      // Calendar is exercised from the separately installed artifact through trusted hosted boundaries.
      now = Math.ceil((now + 60_000) / 60_000) * 60_000;
      const calendarBase = now;
      outcome = 503;
      const calendarResponse = await request('a.example', '/api/operator/monitors', 'POST', {
        name: 'Hosted Calendar', kind, ...(kind === 'http' ? { url: 'https://target.example/' } : { hostname: 'db.example', port: 5432 }), scheduleMode: 'calendar', cron: '* * * * *', published: false, failureThreshold: 1,
      });
      assert.equal(calendarResponse.status, 201);
      const calendar = (await calendarResponse.json()).monitors.at(-1);
      const calendarPath = '/api/operator/monitors/' + calendar.id;
      await selectWebhook(calendarPath);
      assert.equal(calendar.timezone, 'UTC');
      const previewResponse = await request('a.example', '/api/operator/schedule-preview', 'POST', { cron: '0 9 15 * 1', timezone: 'America/New_York' });
      assert.equal(previewResponse.status, 200);
      assert.equal((await previewResponse.json()).occurrences.length, 3);
      assert.equal((await request('a.example', '/api/operator/schedule-preview', 'POST', { cron: '* * * * *' }, 'reader')).status, 403);
      assert.equal((await request('a.example', calendarPath, 'PATCH', { cron: '0 0 30 2 *' })).status, 400);
      assert.equal((await request('a.example', calendarPath, 'PATCH', { cron: '* * * * *' }, 'reader')).status, 403);
      const calendarCounts = [targetCount, queued.length];
      await tick(calendarBase);
      assert.equal(targetCount, calendarCounts[0], 'Calendar creation begins in the future');
      await tick(calendarBase + 60_000);
      const calendarIncident = (await read()).incidents.find(row => row.monitorId === calendar.id && row.closedAt === null);
      assert.ok(calendarIncident);
      assert.equal(queued.at(-1).event.incidentId, calendarIncident.id);
      assert.equal((await (await request('a.example', '/api/status')).json()).monitors.some(row => row.id === calendar.id), false);
      await policy('true', 'request'); await read();
      const frozen = (await read()).monitor;
      await tick(calendarBase + 180_000);
      await policy('omit');
      await mf.setOptions(convertV4MiniflareOptions({ ...workerOptions, script: script + '\n// Calendar restart' }));
      assert.equal((await read()).paused, true);
      assert.deepEqual(availabilityTotals((await read()).monitor), availabilityTotals(frozen));
      assert.deepEqual([targetCount, queued.length], calendarCounts.map(n => n + 1));
      await policy('false', 'request'); await read();
      await tick(calendarBase + 180_000);
      assert.equal(targetCount, calendarCounts[0] + 1, 'resume skips paused Calendar occurrences without catch-up');
      await request('a.example', calendarPath + '/maintenance', 'PUT', { endsAt: calendarBase + 360_000 });
      outcome = 204;
      await tick(calendarBase + 240_000); await tick(calendarBase + 300_000);
      assert.equal((await read()).monitor.lastResult.outcome, 'maintenance');
      assert.equal((await read()).incidents.find(row => row.id === calendarIncident.id).closedAt, null);
      await tick(calendarBase + 360_000);
      assert.equal((await read()).incidents.find(row => row.id === calendarIncident.id).closedAt, null);
      await tick(calendarBase + 420_000);
      assert.equal((await read()).incidents.find(row => row.id === calendarIncident.id).closedAt, now);
      assert.deepEqual(incidentTransitionsFor(calendar.id), ['incident.opened', 'incident.recovered']);
      const beforePending = (await read()).monitor;
      const pendingCounts = queued.length;
      outcome = 503;
      overlapAction = async () => {
        overlapAction = undefined;
        await policy('true', 'request'); await read();
        await policy('false', 'request'); await read();
      };
      await tick(calendarBase + 480_000);
      assert.deepEqual((await read()).monitor.lastResult, beforePending.lastResult, kind + ' Calendar pause/resume discards pending result');
      assert.deepEqual(availabilityTotals((await read()).monitor), availabilityTotals(beforePending));
      assert.equal(queued.length, pendingCounts);
      await tick(calendarBase + 480_000);
      assert.equal(queued.length, pendingCounts, 'resume starts at a future occurrence');
      await tick(calendarBase + 540_000);
      assert.equal(queued.length, pendingCounts + 1);
      await request('a.example', calendarPath, 'DELETE');
      await policy('omit');
      console.log('PASS packed ' + kind + ' Calendar: preview, permissions, validation, private dispatch, persisted pause, next-future resume, Maintenance, retained Incident and Queue delivery');
    }
    // Calendar Heartbeat retains receipt evidence and credentials through a real isolate restart.
    now = Math.ceil((now + 60_000) / 60_000) * 60_000;
    const heartbeatBase = now;
    const jobResponse = await request('a.example', '/api/operator/monitors', 'POST', {
      name: 'Calendar producer', kind: 'heartbeat', published: false, scheduleMode: 'calendar', cron: '* * * * *',
    });
    assert.equal(jobResponse.status, 201);
    const job = (await jobResponse.json()).monitors.at(-1);
    const jobPath = '/api/operator/monitors/' + job.id;
    assert.equal(job.graceSeconds, 30);
    assert.equal(job.silenceSeconds, undefined);
    assert.equal((await request('a.example', jobPath, 'PATCH', { graceSeconds: 60 })).status, 400);
    assert.equal((await request('a.example', jobPath + '/heartbeat-secret', 'POST', undefined, 'reader')).status, 403);
    await selectWebhook(jobPath);
    const jobSecret = (await (await request('a.example', jobPath + '/heartbeat-secret', 'POST')).json()).secret;
    now = heartbeatBase + 90_001;
    assert.equal((await request('a.example', '/heartbeat', 'POST', undefined, jobSecret)).status, 204);
    await tick(now);
    const jobIncident = (await read()).incidents.find(row => row.monitorId === job.id);
    assert.equal(jobIncident.openedAt, heartbeatBase + 90_000, 'late receipt cannot satisfy a closed window');
    now = heartbeatBase + 120_000;
    assert.equal((await request('a.example', '/heartbeat', 'POST', 'ignored', jobSecret)).status, 204);
    const rotatedJobSecret = (await (await request('a.example', jobPath + '/heartbeat-secret', 'POST')).json()).secret;
    assert.equal((await request('a.example', '/heartbeat', 'POST', undefined, jobSecret)).status, 401);
    assert.equal((await request('b.example', '/heartbeat', 'POST', undefined, rotatedJobSecret)).status, 401);
    assert.equal((await request('a.example', '/heartbeat', 'POST', undefined, 'editor')).status, 401);
    await mf.setOptions(convertV4MiniflareOptions({ ...workerOptions, script: script + '\n// Calendar Heartbeat restart' }));
    await tick(heartbeatBase + 150_001);
    assert.equal((await read()).incidents.find(row => row.id === jobIncident.id).closedAt, null, 'rotation preserves earlier occurrence evidence without advancing recovery');
    now = heartbeatBase + 210_000;
    assert.equal((await request('a.example', '/heartbeat', 'POST', undefined, rotatedJobSecret)).status, 204);
    assert.equal((await request('a.example', '/heartbeat', 'POST', undefined, rotatedJobSecret)).status, 204);
    await tick(now);
    assert.equal((await read()).incidents.find(row => row.id === jobIncident.id).closedAt, null, 'inclusive deadline remains open for receipt ingress');
    await tick(now + 1);
    assert.equal((await read()).incidents.find(row => row.id === jobIncident.id).closedAt, heartbeatBase + 210_000);
    assert.deepEqual(incidentTransitionsFor(job.id), ['incident.opened', 'incident.recovered']);
    assert.equal((await (await request('a.example', '/api/status')).json()).monitors.some(row => row.id === job.id), false);
    const readerJob = await (await request('a.example', '/api/operator', 'GET', undefined, 'reader')).text();
    assert.equal(readerJob.includes(rotatedJobSecret), false);
    await request('a.example', jobPath, 'DELETE');
    assert.equal((await request('a.example', '/heartbeat', 'POST', undefined, rotatedJobSecret)).status, 401);
    now = Math.ceil((now + 60_000) / 60_000) * 60_000;
    const overlapBase = now;
    const overlapJob = (await (await request('a.example', '/api/operator/monitors', 'POST', {
      name: 'Delayed Calendar producer', kind: 'heartbeat', scheduleMode: 'calendar', cron: '* * * * *', recoveryThreshold: 1,
    })).json()).monitors.at(-1);
    const overlapPath = '/api/operator/monitors/' + overlapJob.id;
    await selectWebhook(overlapPath);
    const overlapSecret = (await (await request('a.example', overlapPath + '/heartbeat-secret', 'POST')).json()).secret;
    now = overlapBase + 120_000;
    await request('a.example', '/heartbeat', 'POST', undefined, overlapSecret);
    now = overlapBase + 160_000;
    await request('a.example', overlapPath + '/maintenance', 'PUT', { endsAt: overlapBase + 400_000 });
    await tick(now);
    assert.deepEqual(incidentTransitionsFor(overlapJob.id), ['incident.opened', 'incident.recovered'], 'later Maintenance must not suppress earlier non-overlapping occurrence jobs');
    await request('a.example', overlapPath, 'DELETE');
    assert.deepEqual(deliveries, [], 'the installed legacy override received no Queue-enabled transitions');
    console.log('PASS packed Calendar Heartbeat: occurrence deadlines, durable evidence/restart, credential rotation, ignored bodies, tenant permissions, privacy, recovery and queued transitions');
    console.log(`PASS packed irisbeat@${version}: reproducible artifact, pinned integrity, consumer typecheck, isolated scheduling/Incidents, HTTP/TCP/Heartbeat Queue jobs, exclusive delivery, enqueue failure isolation, rotated tenant credentials and three-kind Maintenance suppression and HTTP/TCP boundary overlap, persisted pause/resume and omission, paused history, Maintenance precedence, in-flight checks and delivery suppression`);
  } finally { await mf.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
