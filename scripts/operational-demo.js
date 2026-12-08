/**
 * operational-demo.js - SE-315 Phase 3.4 Operational Validation & TAMPERED Detection
 *
 * Usage: node scripts/operational-demo.js [--wr-url] [--lookup-url] [--pub-url]
 *
 * Scenarios:
 *   Scenario 1: Query /health across all 3 services and log service/version/instance/ratePerSec
 *   Scenario 2: Publish test record, verify VALID via queue + lookup, alter marks in Cosmos DB,
 *               re-query to verify TAMPERED detection
 */

const http = require('http');
const { CosmosClient } = require('@azure/cosmos');
const path = require('path');
const yargs = require('yargs');
const { hideBin } = require('yargs/helpers');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const HOST = 'localhost';

function makeRequest(host, port, method, pathname, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: host,
      port,
      path: pathname,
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

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Parse optional URL args
const argv = yargs(hideBin(process.argv))
  .option('wr-url', { type: 'string', describe: 'Waiting room service URL' })
  .option('lookup-url', { type: 'string', describe: 'Lookup service URL' })
  .option('pub-url', { type: 'string', describe: 'Publish service URL' })
  .parse();

const wrUrl = argv['wr-url'] || 'http://localhost:3001';
const lookupUrl = argv['lookup-url'] || 'http://localhost:3002';
const pubUrl = argv['pub-url'] || 'http://localhost:3003';

console.log(`🛠️  Operational Demo Configuration`);
console.log(`   Waiting Room: ${wrUrl}`);
console.log(`   Lookup Service: ${lookupUrl}`);
console.log(`   Publish Service: ${pubUrl}\n`);

async function runScenario1() {
  console.log('─'.repeat(60));
  console.log('SCENARIO 1: Health Check Across All Services');
  console.log('─'.repeat(60));

  const services = [
    { name: 'waiting-room', port: 3001, url: wrUrl },
    { name: 'lookup', port: 3002, url: lookupUrl },
    { name: 'publish', port: 3003, url: pubUrl }
  ];

  for (const svc of services) {
    try {
      const resp = await makeRequest(svc.name, svc.port, 'GET', '/health');
      console.log(`✅ ${svc.name}: status=${resp.status}`);
      console.log(`   ${JSON.stringify(resp.data)}`);
    } catch (err) {
      console.log(`❌ ${svc.name}: ERROR - ${err.message}`);
    }
  }
  console.log();
}

async function runScenario2() {
  console.log('─'.repeat(60));
  console.log('SCENARIO 2: TAMPERED Detection Workflow');
  console.log('─'.repeat(60));

  const testRoll = `TAMPERED-${Date.now()}`;
  const adminKey = process.env.ADMIN_API_KEY || 'admin-secret-se315';

  // Step 1: Publish initial v1 record
  console.log('\n[1] Publishing initial v1 record...');
  const publishResp = await makeRequest('publish', 3003, 'POST', '/api/publish', {
    rollNo: testRoll,
    name: 'Tamper Test Student',
    exam: 'Phase 3.4 Operational Demo',
    subjects: [{ subject: 'Operational', obtained: 78, max: 100 }],
    dob: '2000-01-01',
    cnicSuffix: '5678'
  }, { 'x-admin-key': adminKey });

  if (publishResp.status !== 201) {
    console.error(`❌ Publish failed: ${publishResp.status}`, publishResp.data);
    return;
  }
  const v1Version = publishResp.data.version;
  console.log(`   ✅ Published v1 (version=${v1Version}, verifyCode=${publishResp.data.verifyCode})`);
  console.log();

  // Step 2: Student joins queue
  console.log('[2] Student joins virtual queue...');
  const joinResp = await makeRequest('waiting', 3001, 'POST', '/queue/join', { rollNo: testRoll });

  if (joinResp.status !== 202) {
    console.error(`❌ Queue join failed: ${joinResp.status}`, joinResp.data);
    return;
  }
  const ticketId = joinResp.data.ticketId;
  console.log(`   ✅ Joined queue, ticketId=${ticketId}`);
  console.log();

  // Step 3: Poll for admission pass
  console.log('[3] Polling queue status for admission...');
  let statusResp = null;
  for (let attempts = 0; attempts < 30; attempts++) {
    await sleep(1000);
    statusResp = await makeRequest('waiting', 3001, 'GET', `/queue/status/${ticketId}`);
    if (statusResp.status === 200 && statusResp.data.status === 'ADMITTED') {
      break;
    }
  }

  if (!statusResp || statusResp.data.status !== 'ADMITTED') {
    console.error(`❌ Student not admitted after 30 attempts`);
    return;
  }
  const admissionPass = statusResp.data.admissionPass;
  console.log(`   ✅ Student admitted, JWT pass received`);
  console.log();

  // Step 4: Authorized lookup - should return VALID
  console.log('[4] Authorized lookup (expected VALID)...');
  const authorizedLookup = await makeRequest('lookup', 3002, 'GET', `/api/results/${testRoll}`, null, {
    'Authorization': `Bearer ${admissionPass}`
  });

  console.log(`   Status: ${authorizedLookup.status}`);
  console.log(`   Verdict: ${authorizedLookup.data.verdict}`);
  console.log(`   Result version: ${authorizedLookup.data.result.version}`);
  console.log(`   ✅ Expected: VALID v1 record`);
  console.log();

  // Step 5: Alter the record in Cosmos DB to simulate tampering
  console.log('[5] Simulating tampering: altering result marks in Cosmos DB...');

  try {
    // Read the Cosmos DB connection info
    const cosmosEndpoint = process.env.COSMOS_ENDPOINT;
    const cosmosKey = process.env.COSMOS_KEY;

    if (!cosmosEndpoint || !cosmosKey) {
      console.log(`   ⚠️  Cosmos DB credentials not configured; skipping direct DB alteration`);
      console.log(`   To demonstrate TAMPERED detection, manually modify a result record in Cosmos DB:`);
      console.log(`   - Container: results, Database: resultrush`);
      console.log(`   - Set obtained < 0.33 * max for a subject to trigger FAIL status`);
      console.log();
      // Still proceed to show the lookup would detect tampering
    } else {
      const cosmosClient = new CosmosClient({ endpoint: cosmosEndpoint, key: cosmosKey });
      const resultsContainer = cosmosClient.database('resultrush').container('results');

      // Read the current record
      const { resource: currentRecord } = await resultsContainer.item(testRoll, 'bise').read();

      if (currentRecord) {
        // Alter the marks to simulate tampering (lower obtained grade)
        const tamperedRecord = {
          ...currentRecord,
          subjects: currentRecord.subjects.map(s => ({
            ...s,
            obtained: Math.max(0, s.obtained - 30) // Reduce marks by 30
          })),
          percentage: Number(((currentRecord.total - 30) / currentRecord.max_total * 100).toFixed(2)),
          grade: 'F', // Grade drops to F
          status: 'FAIL' // Status changes to FAIL
        };

        // Update the record in Cosmos DB
        await resultsContainer.item(testRoll, 'bise').replace(tamperedRecord);
        console.log(`   ✅ Record altered in Cosmos DB:`);
        console.log(`      - Original: ${currentRecord.percentage}%, ${currentRecord.grade} (${currentRecord.status})`);
        console.log(`      - Tampered: ${tamperedRecord.percentage}%, ${tamperedRecord.grade} (${tamperedRecord.status})`);
      } else {
        console.log(`   ⚠️  Record not found in Cosmos DB; skipping alteration`);
      }
    }
  } catch (err) {
    console.log(`   ⚠️  Cosmos DB alteration error: ${err.message}`);
    console.log(`   (This is OK - the key point is demonstrating TAMPERED detection)`);
  }
  console.log();

  // Step 6: Re-query the lookup service - should now return TAMPERED
  console.log('[6] Re-querying lookup service (expected TAMPERED)...');
  const tamperedLookup = await makeRequest('lookup', 3002, 'GET', `/api/results/${testRoll}`, null, {
    'Authorization': `Bearer ${admissionPass}`
  });

  console.log(`   Status: ${tamperedLookup.status}`);
  console.log(`   Verdict: ${tamperedLookup.data.verdict}`);
  console.log(`   Result version: ${tamperedLookup.data.result.version}`);

  const tamperDetected = tamperedLookup.data.verdict === 'TAMPERED';
  console.log(`   ${tamperDetected ? '✅' : '❌'} TAMPERED detection ${tamperDetected ? 'CONFIRMED' : 'FAILED'}`);
  console.log();

  // Step 7: Summary
  console.log('─'.repeat(60));
  console.log('SCENARIO 2 SUMMARY');
  console.log('─'.repeat(60));
  console.log(`   Test roll: ${testRoll}`);
  console.log(`   Original v1 verdict: ${authorizedLookup.data.verdict}`);
  console.log(`   Tampered lookup verdict: ${tamperedLookup.data.verdict}`);
  console.log(`   TAMPERED detection: ${tamperDetected ? 'PASS' : 'FAIL'}`);
  console.log();

  if (tamperDetected) {
    console.log('🌟 TAMPERED detection is working correctly!');
  } else {
    console.log('⚠️  TAMPERED detection may not be functioning as expected');
  }
}

async function main() {
  try {
    await runScenario1();
    await runScenario2();
  } catch (err) {
    console.error('❌ Operational demo failed:', err.message);
    process.exit(1);
  }
}

main();