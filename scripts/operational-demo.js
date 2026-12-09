/**
 * operational-demo.js - SE-315 Phase 3.4 Operational Validation & TAMPERED Detection
 */

const http = require('http');
const https = require('https');
const { CosmosClient } = require('@azure/cosmos');
const path = require('path');
const yargs = require('yargs');
const { hideBin } = require('yargs/helpers');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

function makeRequest(baseUrl, method, pathname, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const client = url.protocol === 'https:' ? https : http;
    const payload = body ? JSON.stringify(body) : null;

    const options = {
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    };

    const req = client.request(options, (res) => {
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
    if (payload) req.write(payload);
    req.end();
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const argv = yargs(hideBin(process.argv))
  .option('wr-url', { type: 'string', describe: 'Waiting room service URL' })
  .option('lookup-url', { type: 'string', describe: 'Lookup service URL' })
  .option('pub-url', { type: 'string', describe: 'Publish service URL' })
  .parse();

const wrUrl = (argv['wr-url'] || process.env.WAITING_URL || 'http://localhost:3001').replace(/\/+$/, '');
const lookupUrl = (argv['lookup-url'] || process.env.LOOKUP_URL || 'http://localhost:3002').replace(/\/+$/, '');
const pubUrl = (argv['pub-url'] || process.env.PUBLISH_URL || 'http://localhost:3003').replace(/\/+$/, '');

console.log('🛠️  Operational Demo Configuration');
console.log(`   Waiting Room:    ${wrUrl}`);
console.log(`   Lookup Service:  ${lookupUrl}`);
console.log(`   Publish Service: ${pubUrl}\n`);

async function runScenario1() {
  console.log('─'.repeat(60));
  console.log('SCENARIO 1: Live Rolling Config & Health Verification (v2)');
  console.log('─'.repeat(60));

  const services = [
    { name: 'waiting-room-service', url: wrUrl },
    { name: 'lookup-service', url: lookupUrl },
    { name: 'publish-service', url: pubUrl }
  ];

  for (const svc of services) {
    try {
      const resp = await makeRequest(svc.url, 'GET', '/health');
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
  console.log('SCENARIO 2: Live Cosmos DB TAMPERED Detection Workflow');
  console.log('─'.repeat(60));

  const testRoll = `TAMPERED-${Date.now()}`;
  const adminKey = process.env.ADMIN_API_KEY || 'admin-secret-se315';

  console.log('\n[1] Publishing initial signed v1 record...');
  const publishResp = await makeRequest(pubUrl, 'POST', '/api/publish', {
    rollNo: testRoll,
    name: 'Tamper Test Student',
    exam: 'Phase 3.4 Operational Demo',
    subjects: [{ subject: 'Cloud Computing', obtained: 85, max: 100 }],
    obtainedMarks: 85,
    dob: '2000-01-01',
    cnicSuffix: '5678'
  }, { 'x-admin-key': adminKey });

  if (publishResp.status !== 201) {
    console.error(`❌ Publish failed: ${publishResp.status}`, publishResp.data);
    return;
  }
  console.log(`   ✅ Published v1 (version=${publishResp.data.version}, verifyCode=${publishResp.data.verifyCode})\n`);

  console.log('[2] Student joins virtual waiting room...');
  const joinResp = await makeRequest(wrUrl, 'POST', '/queue/join', { rollNo: testRoll });
  if (joinResp.status !== 202) {
    console.error(`❌ Queue join failed: ${joinResp.status}`, joinResp.data);
    return;
  }
  const ticketId = joinResp.data.ticketId;
  console.log(`   ✅ Joined queue, ticketId=${ticketId}\n`);

  console.log('[3] Polling queue status for admission pass...');
  let statusResp = null;
  for (let attempts = 0; attempts < 30; attempts++) {
    await sleep(500);
    statusResp = await makeRequest(wrUrl, 'GET', `/queue/status/${ticketId}`);
    if (statusResp.status === 200 && statusResp.data.status === 'ADMITTED') {
      break;
    }
  }

  if (!statusResp || statusResp.data.status !== 'ADMITTED') {
    console.error('❌ Student not admitted within timeout');
    return;
  }
  const admissionPass = statusResp.data.admissionPass;
  console.log('   ✅ Student admitted, Ed25519/HMAC pass received\n');

  console.log('[4] Authorized lookup before tampering (expected VALID)...');
  const authorizedLookup = await makeRequest(lookupUrl, 'GET', `/api/results/${testRoll}`, null, {
    Authorization: `Bearer ${admissionPass}`
  });
  console.log(`   Status: ${authorizedLookup.status}, Verdict: ${authorizedLookup.data.verdict}, Version: ${authorizedLookup.data.result?.version}\n`);

  console.log('[5] Simulating unauthorized DB tampering directly in Azure Cosmos DB...');
  const cosmosEndpoint = process.env.COSMOS_ENDPOINT;
  const cosmosKey = process.env.COSMOS_KEY;
  const cosmosDbName = process.env.COSMOS_DATABASE || 'resultrush';

  if (!cosmosEndpoint || !cosmosKey) {
    throw new Error('COSMOS_ENDPOINT or COSMOS_KEY missing in .env');
  }

  const cosmosClient = new CosmosClient({ endpoint: cosmosEndpoint, key: cosmosKey });
  const db = cosmosClient.database(cosmosDbName);
  const { resources: containerList } = await db.containers.readAll().fetchAll();

  let mutatedCount = 0;
  for (const cInfo of containerList) {
    if (cInfo.id.toLowerCase().includes('audit')) continue;

    const container = db.container(cInfo.id);
    const { resource: containerDef } = await container.read();
    const pkPath = containerDef?.partitionKey?.paths?.[0];

    const { resources: matches } = await container.items.query({
      query: 'SELECT * FROM c WHERE CONTAINS(c.id, @rollNo) OR c.rollNo = @rollNo OR c.roll_no = @rollNo',
      parameters: [{ name: '@rollNo', value: testRoll }]
    }).fetchAll();

    for (const currentRecord of matches) {
      const pkValue = pkPath
        ? pkPath.replace(/^\//, '').split('/').reduce((obj, k) => obj?.[k], currentRecord)
        : undefined;

      const tamperedRecord = { ...currentRecord };
      if (Array.isArray(tamperedRecord.subjects)) {
        tamperedRecord.subjects = tamperedRecord.subjects.map(s => ({
          ...s,
          obtained: Math.max(0, (s.obtained ?? 85) - 40),
          ...(typeof s.obtained_marks === 'number' ? { obtained_marks: Math.max(0, s.obtained_marks - 40) } : {})
        }));
      }
      if (typeof tamperedRecord.obtainedMarks === 'number') {
        tamperedRecord.obtainedMarks = Math.max(0, tamperedRecord.obtainedMarks - 40);
      }
      if (typeof tamperedRecord.obtained_marks === 'number') {
        tamperedRecord.obtained_marks = Math.max(0, tamperedRecord.obtained_marks - 40);
      }
      if (typeof tamperedRecord.total === 'number') {
        tamperedRecord.total = Math.max(0, tamperedRecord.total - 40);
      }
      if (typeof tamperedRecord.obtained === 'number') {
        tamperedRecord.obtained = Math.max(0, tamperedRecord.obtained - 40);
      }
      if (typeof tamperedRecord.percentage === 'number') {
        tamperedRecord.percentage = 45;
      }
      if (typeof tamperedRecord.grade === 'string') {
        tamperedRecord.grade = 'D';
      }

      await container.item(currentRecord.id, pkValue).replace(tamperedRecord);
      mutatedCount++;
      console.log(`   ✅ Mutated '${currentRecord.id}' inside container '${cInfo.id}' without re-signing`);
    }
  }

  if (mutatedCount === 0) {
    throw new Error(`Record ${testRoll} not found across Cosmos DB containers (${containerList.map(c => c.id).join(', ')})`);
  }
  console.log();

  console.log('[6] Re-querying lookup-service after DB alteration (expected TAMPERED)...');
  const tamperedLookup = await makeRequest(lookupUrl, 'GET', `/api/results/${testRoll}`, null, {
    Authorization: `Bearer ${admissionPass}`
  });

  console.log(`   Status: ${tamperedLookup.status}`);
  console.log(`   Verdict: ${tamperedLookup.data.verdict}`);
  const tamperDetected = tamperedLookup.data.verdict === 'TAMPERED';
  console.log(`   ${tamperDetected ? '✅' : '❌'} TAMPERED detection ${tamperDetected ? 'CONFIRMED' : 'FAILED'}\n`);

  console.log('─'.repeat(60));
  console.log('SCENARIO 2 SUMMARY');
  console.log('─'.repeat(60));
  console.log(`   Test Roll:               ${testRoll}`);
  console.log(`   Pre-Tamper Verdict:      ${authorizedLookup.data.verdict}`);
  console.log(`   Post-Tamper Verdict:     ${tamperedLookup.data.verdict}`);
  console.log(`   Cryptographic Integrity: ${tamperDetected ? 'PASS (Tamper Caught)' : 'FAIL'}`);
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
