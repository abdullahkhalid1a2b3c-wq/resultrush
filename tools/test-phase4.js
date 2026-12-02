const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ADMIN_KEY = 'rr-admin-dev-secret';
const TENANT = 'bise-demo';

const children = [];

function assert(cond, label, detail = '') {
  if (!cond) {
    console.error(`  [FAIL] ${label} ${detail}`);
    throw new Error(`Assertion failed: ${label}`);
  }
  console.log(`  [PASS] ${label}${detail ? ' -> ' + detail : ''}`);
}

async function waitForHealth(url, name, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch (_) {}
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error(`${name} did not become healthy at ${url}`);
}

async function run() {
  const issuedTickets = [];
  try {
    console.log('Starting waitingroom-service (3004) and lookup-service (3001, PEAK gate ON)...');
    const wrChild = spawn(process.execPath, ['server.js'], {
      cwd: path.join(ROOT, 'services', 'waitingroom-service'),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const lookupChild = spawn(process.execPath, ['server.js'], {
      cwd: path.join(ROOT, 'services', 'lookup-service'),
      env: { ...process.env, REQUIRE_ADMISSION_TOKEN: 'true' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    wrChild.stderr.on('data', (d) => process.stderr.write(`[waitingroom stderr] ${d}`));
    lookupChild.stderr.on('data', (d) => process.stderr.write(`[lookup stderr] ${d}`));
    children.push(wrChild, lookupChild);

    await Promise.all([
      waitForHealth('http://localhost:3004/health', 'waitingroom-service'),
      waitForHealth('http://localhost:3001/health', 'lookup-service')
    ]);
    console.log('Both services healthy.\n');

    // 1. Configure PEAK mode with max_active_slots = 2
    const cfgRes = await fetch(`http://localhost:3004/v1/${TENANT}/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ mode: 'PEAK', max_active_slots: 2, slot_ttl_seconds: 120 })
    });
    const cfgBody = await cfgRes.json();
    assert(cfgRes.status === 200 && cfgBody.mode === 'PEAK' && cfgBody.max_active_slots === 2,
      '1. Admin sets PEAK mode (max_active_slots=2)', `HTTP ${cfgRes.status}`);

    // 2. Direct lookup WITHOUT admission token -> blocked with HTTP 429 (0 RU!)
    const blockedRes = await fetch(`http://localhost:3001/v1/${TENANT}/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roll_no: '100001', factor: '2008-01-01' })
    });
    assert(blockedRes.status === 429, '2. Lookup without admission token blocked at 0 RU', `HTTP ${blockedRes.status}`);

    // 3. Forged token rejected with HTTP 429
    const forgedRes = await fetch(`http://localhost:3001/v1/${TENANT}/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admission-token': 'fake.signature' },
      body: JSON.stringify({ roll_no: '100001', factor: '2008-01-01' })
    });
    assert(forgedRes.status === 429, '3. Forged admission token rejected statelessly', `HTTP ${forgedRes.status}`);

    // 4. Student 1 & Student 2 join -> immediately ADMITTED (200); Student 3 -> QUEUED (202, pos=1)
    const s1 = await (await fetch(`http://localhost:3004/v1/${TENANT}/join`, { method: 'POST' })).json();
    const s2 = await (await fetch(`http://localhost:3004/v1/${TENANT}/join`, { method: 'POST' })).json();
    const s3Res = await fetch(`http://localhost:3004/v1/${TENANT}/join`, { method: 'POST' });
    const s3 = await s3Res.json();
    issuedTickets.push(s1.ticket_id, s2.ticket_id, s3.ticket_id);

    assert(s1.status === 'ADMITTED' && s2.status === 'ADMITTED',
      '4a. Students 1 & 2 fill both active slots', `tickets=${s1.ticket_id.slice(0, 12)}, ${s2.ticket_id.slice(0, 12)}`);
    assert(s3Res.status === 202 && s3.status === 'QUEUED' && s3.position === 1,
      '4b. Student 3 placed in FIFO waiting room', `HTTP ${s3Res.status}, position=${s3.position}`);

    // 5. Student 1 uses HMAC admission token to look up roll 100001 -> HTTP 200
    const okLookupRes = await fetch(`http://localhost:3001/v1/${TENANT}/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admission-token': s1.admission_token },
      body: JSON.stringify({ roll_no: '100001', factor: '2008-01-01' })
    });
    const okLookup = await okLookupRes.json();
    assert(okLookupRes.status === 200 && okLookup.roll_no === '100001',
      '5. Admitted student lookup succeeds with HMAC token', `HTTP ${okLookupRes.status}, ver=${okLookup.version}, total=${okLookup.total}`);

    // 6. Student 1 releases slot -> Student 3 polls ticket -> promoted to ADMITTED -> lookup succeeds
    await fetch(`http://localhost:3004/v1/${TENANT}/release/${s1.ticket_id}`, { method: 'POST' });
    const pollRes = await fetch(`http://localhost:3004/v1/${TENANT}/ticket/${s3.ticket_id}`);
    const pollBody = await pollRes.json();
    assert(pollRes.status === 200 && pollBody.status === 'ADMITTED' && pollBody.admission_token,
      '6a. Releasing slot 1 auto-promotes Student 3 (FIFO)', `HTTP ${pollRes.status}, status=${pollBody.status}`);

    const s3LookupRes = await fetch(`http://localhost:3001/v1/${TENANT}/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admission-token': pollBody.admission_token },
      body: JSON.stringify({ roll_no: '100002', factor: '1001' })
    });
    assert(s3LookupRes.status === 200, '6b. Promoted Student 3 lookup succeeds', `HTTP ${s3LookupRes.status}`);

    // Clean up test slots and restore NORMAL mode
    for (const tid of [s2.ticket_id, s3.ticket_id]) {
      await fetch(`http://localhost:3004/v1/${TENANT}/release/${tid}`, { method: 'POST' });
    }
    await fetch(`http://localhost:3004/v1/${TENANT}/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ mode: 'NORMAL', max_active_slots: 50, slot_ttl_seconds: 300 })
    });

    console.log('\nALL PHASE 4A WAITING ROOM TESTS PASSED!');
  } finally {
    for (const c of children) {
      try { c.kill(); } catch (_) {}
    }
  }
}

run().catch((err) => {
  console.error('\nPhase 4A test failed:', err.message);
  process.exit(1);
});
