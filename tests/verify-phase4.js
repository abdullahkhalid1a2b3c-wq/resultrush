/**
 * verify-phase4.js - Automated End-to-End Verification
 */
const http = require('http');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const HOST = 'localhost';
const PORT_WAITING = 3001;
const PORT_LOOKUP = 3002;
const PORT_PUBLISH = 3003;
const ADMIN_KEY = process.env.ADMIN_API_KEY || 'admin-secret-se315';

function request(port, method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: HOST,
      port,
      path,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      }
    };
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: data ? JSON.parse(data) : null });
        } catch (e) {
          resolve({ status: res.statusCode, data });
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function runTests() {
  console.log('🧪 Starting Phase 4 Automated Verification...');
  let passed = 0;
  let total = 0;

  const assert = (condition, msg) => {
    total++;
    if (condition) {
      passed++;
      console.log(`✅ ${msg}`);
    } else {
      console.error(`❌ ${msg}`);
    }
  };

  try {
    const testRoll = `TEST-${Date.now()}`;

    // 1. Test: Direct lookup without token -> 429 QUEUE_REQUIRED
    console.log('\n[1] Testing Security: Queue Bypass');
    const bypass = await request(PORT_LOOKUP, 'GET', `/api/results/${testRoll}`);
    assert(bypass.status === 429 && bypass.data.error === 'QUEUE_REQUIRED', 'Direct lookup without token returns 429 QUEUE_REQUIRED');

    // 2. Test: Publish v1
    console.log('\n[2] Testing Admin: Publish v1');
    const publishV1 = await request(PORT_PUBLISH, 'POST', '/api/publish', {
      rollNo: testRoll,
      name: 'Test Student',
      exam: 'Phase 4 Verification Exam',
      subjects: [{ subject: 'Verification', obtained: 95, max: 100 }],
      dob: '2000-01-01',
      cnicSuffix: '1234'
    }, { 'x-admin-key': ADMIN_KEY });
    assert(publishV1.status === 201 && publishV1.data.version === 1, 'Admin can publish v1 record');

    // 3. Test: Join Queue
    console.log('\n[3] Testing Queue: Join');
    const join = await request(PORT_WAITING, 'POST', '/queue/join', { rollNo: testRoll });
    assert(join.status === 202 && join.data.ticketId, 'Student can join virtual queue');
    const ticketId = join.data.ticketId;

    // 4. Test: Poll Status & Get Pass
    console.log('\n[4] Testing Queue: Status/Admission');
    // We might need to wait if position > servingUpTo, but our dev-all.js starts with rate 25
    const status = await request(PORT_WAITING, 'GET', `/queue/status/${ticketId}`);
    assert(status.status === 200 && status.data.status === 'ADMITTED' && status.data.admissionPass, 'Student is admitted and receives JWT pass');
    const pass = status.data.admissionPass;

    // 5. Test: Authorized Lookup
    console.log('\n[5] Testing Lookup: Authorized');
    const lookup = await request(PORT_LOOKUP, 'GET', `/api/results/${testRoll}`, null, { 'Authorization': `Bearer ${pass}` });
    assert(lookup.status === 200 && lookup.data.verdict === 'VALID' && lookup.data.result.roll_no === testRoll, 'Authorized lookup returns VALID v1 result');

    // 6. Test: Publish v2 (Recheck)
    console.log('\n[6] Testing Admin: Recheck v2');
    const recheck = await request(PORT_PUBLISH, 'POST', '/api/recheck', {
      rollNo: testRoll,
      subjects: [{ subject: 'Verification', obtained: 98, max: 100 }]
    }, { 'x-admin-key': ADMIN_KEY });
    assert(recheck.status === 200 && recheck.data.version === 2, 'Admin can publish recheck v2 record');

    // 7. Test: Lookup Latest (v2)
    console.log('\n[7] Testing Lookup: Latest (v2)');
    // Join queue again for fresh pass (or use same if within 60s)
    const lookup2 = await request(PORT_LOOKUP, 'GET', `/api/results/${testRoll}`, null, { 'Authorization': `Bearer ${pass}` });
    assert(lookup2.status === 200 && lookup2.data.verdict === 'VALID' && lookup2.data.result.version === 2, 'Latest lookup after recheck returns VALID v2 result');

    // 7.1 Test: Lookup Superseded (v1)
    console.log('\n[7.1] Testing Lookup: Superseded (v1)');
    const lookupSuperseded = await request(PORT_LOOKUP, 'GET', `/api/results/${testRoll}?version=1`, null, { 'Authorization': `Bearer ${pass}` });
    assert(lookupSuperseded.status === 200 && lookupSuperseded.data.verdict === 'SUPERSEDED', 'Querying ?version=1 returns SUPERSEDED verdict');

    // 8. Test: Audit Chain
    console.log('\n[8] Testing Audit: Hash-Chain Integrity');
    const audit = await request(PORT_PUBLISH, 'GET', `/api/audit/${testRoll}`);
    assert(audit.status === 200 && audit.data.chainIntegrity === 'INTACT', 'Audit hash-chain integrity is INTACT');

    console.log(`\n✨ Verification Summary: ${passed}/${total} assertions passed.`);

    if (passed === total) {
      console.log('🚀 PHASE 4 VERIFIED SUCCESSFULLY!');
    } else {
      console.error('❌ SOME ASSERTIONS FAILED. CHECK LOGS ABOVE.');
    }

  } catch (err) {
    console.error('🔥 CRITICAL ERROR DURING VERIFICATION:', err.message);
  }
}

runTests();
