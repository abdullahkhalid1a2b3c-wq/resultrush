const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ADMIN_KEY = 'rr-admin-dev-secret';
const TENANT = 'bise-demo';
const BATCH_ID = `batch-hssc-2026-${Date.now().toString().slice(-4)}`;

const services = [
  { name: 'lookup-service', dir: path.join(ROOT, 'services', 'lookup-service'), url: 'http://localhost:3001/health' },
  { name: 'verify-service', dir: path.join(ROOT, 'services', 'verify-service'), url: 'http://localhost:3002/health' },
  { name: 'publish-service', dir: path.join(ROOT, 'services', 'publish-service'), url: 'http://localhost:3003/health' }
];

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
  try {
    console.log('Starting lookup-service (3001), verify-service (3002), publish-service (3003)...');
    for (const svc of services) {
      const child = spawn(process.execPath, ['server.js'], { cwd: svc.dir, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stderr.on('data', (d) => process.stderr.write(`[${svc.name} stderr] ${d}`));
      children.push(child);
    }
    await Promise.all(services.map((s) => waitForHealth(s.url, s.name)));
    console.log('All 3 microservices healthy.\n');

    // 1. Stage embargoed batch as officer_ali
    const stageRes = await fetch(`http://localhost:3003/v1/${TENANT}/batches/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY, 'x-actor-id': 'officer_ali' },
      body: JSON.stringify({
        batch_id: BATCH_ID,
        exam: 'HSSC-2026',
        candidates: [
          {
            roll_no: '200001', name: 'Zainab Tariq', father_name: 'Tariq Mahmood',
            dob: '2008-05-15', cnic_suffix: '4321',
            subjects: [
              { subject: 'English', obtained: 130, max: 150 },
              { subject: 'Physics', obtained: 138, max: 150 },
              { subject: 'Mathematics', obtained: 142, max: 150 }
            ]
          },
          {
            roll_no: '200002', name: 'Hamza Raza', father_name: 'Raza Ahmed',
            dob: '2008-08-20', cnic_suffix: '8765',
            subjects: [
              { subject: 'English', obtained: 110, max: 150 },
              { subject: 'Physics', obtained: 118, max: 150 },
              { subject: 'Mathematics', obtained: 120, max: 150 }
            ]
          },
          {
            roll_no: '200003', name: 'Ayesha Malik', father_name: 'Malik Farooq',
            dob: '2008-11-03', cnic_suffix: '2468',
            subjects: [
              { subject: 'English', obtained: 125, max: 150 },
              { subject: 'Physics', obtained: 129, max: 150 },
              { subject: 'Mathematics', obtained: 135, max: 150 }
            ]
          }
        ]
      })
    });
    const stageBody = await stageRes.json();
    assert(stageRes.status === 201 && stageBody.status === 'STAGED' && stageBody.record_count === 3,
      '1. Stage embargoed batch (officer_ali)', `HTTP ${stageRes.status}, batch=${BATCH_ID}`);

    // 2. Embargo check: lookup-service MUST return 404 before publish
    const embargoRes = await fetch(`http://localhost:3001/v1/${TENANT}/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roll_no: '200001', factor: '2008-05-15' })
    });
    assert(embargoRes.status === 404, '2. Embargo gate blocks pre-release lookup', `HTTP ${embargoRes.status}`);

    // 3. Maker-Checker violation: officer_ali cannot approve own batch
    const selfPubRes = await fetch(`http://localhost:3003/v1/${TENANT}/batches/${BATCH_ID}/publish`, {
      method: 'POST',
      headers: { 'x-admin-key': ADMIN_KEY, 'x-actor-id': 'officer_ali' }
    });
    assert(selfPubRes.status === 403, '3. Maker-Checker blocks same-actor publish', `HTTP ${selfPubRes.status}`);

    // 4. Independent checker (director_sara) approves & signs batch
    const pubRes = await fetch(`http://localhost:3003/v1/${TENANT}/batches/${BATCH_ID}/publish`, {
      method: 'POST',
      headers: { 'x-admin-key': ADMIN_KEY, 'x-actor-id': 'director_sara' }
    });
    const pubBody = await pubRes.json();
    assert(pubRes.status === 200 && pubBody.status === 'PUBLISHED' && pubBody.signed_count === 3,
      '4. Checker approves & Ed25519-signs batch (director_sara)', `HTTP ${pubRes.status}, signed=${pubBody.signed_count}`);

    // 5. Lookup now succeeds and hides PII hashes
    const lookupRes = await fetch(`http://localhost:3001/v1/${TENANT}/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roll_no: '200001', factor: '2008-05-15' })
    });
    const lookupBody = await lookupRes.json();
    assert(lookupRes.status === 200 && lookupBody.roll_no === '200001' && !lookupBody.dob_hash && !lookupBody.cnic_suffix_hash,
      '5. Post-publish lookup succeeds with PII hashes stripped', `HTTP ${lookupRes.status}, total=${lookupBody.total}, grade=${lookupBody.grade}`);

    // 6. Verify-service cryptographically confirms VALID
    const verifyRes = await fetch(`http://localhost:3002/v1/${TENANT}/verify/RR-BISE-DEMO-200001-V1`);
    const verifyBody = await verifyRes.json();
    assert(verifyRes.status === 200 && verifyBody.verdict === 'VALID' && verifyBody.signature_verified === true,
      '6. Verify-service confirms Ed25519 signature + hash', `verdict=${verifyBody.verdict}, batch=${verifyBody.batch_id}`);

    // 7. Student submits recheck ticket + admin lists rechecks
    const rcRes = await fetch(`http://localhost:3003/v1/${TENANT}/rechecks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roll_no: '200001', factor: '4321', subject: 'Physics', reason: 'Request recount of Section B' })
    });
    const rcBody = await rcRes.json();
    assert(rcRes.status === 201 && rcBody.status === 'OPEN',
      '7a. Student recheck ticket created (CNIC factor verified)', `HTTP ${rcRes.status}, ticket=${rcBody.ticket_id}`);

    const rcListRes = await fetch(`http://localhost:3003/v1/${TENANT}/rechecks`, {
      headers: { 'x-admin-key': ADMIN_KEY, 'x-actor-id': 'director_sara' }
    });
    const rcListBody = await rcListRes.json();
    assert(rcListRes.status === 200 && rcListBody.rechecks.some((r) => r.ticket_id === rcBody.ticket_id),
      '7b. Admin recheck list returns live Cosmos ticket', `count=${rcListBody.count}`);

    console.log('\nALL PHASE 3 TESTS PASSED!');
  } finally {
    for (const c of children) {
      try { c.kill(); } catch (_) {}
    }
  }
}

run().catch((err) => {
  console.error('\nPhase 3 test failed:', err.message);
  process.exit(1);
});
