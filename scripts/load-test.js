/**
 * load-test.js - SE-315 Section 3.3 Workload & Elasticity Experiment
 *
 * Usage: node scripts/load-test.js --scenario low|normal|peak
 *
 * Scenarios:
 *   low:    10 concurrent virtual students,  30 total lookups
 *   normal: 50 concurrent virtual students, 150 total lookups
 *   peak:  150 concurrent virtual students, 450 total lookups
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const yargs = require('yargs');
const { hideBin } = require('yargs/helpers');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const WAITING_URL = (process.env.WAITING_URL || 'http://localhost:3001').replace(/\/+$/, '');
const LOOKUP_URL = (process.env.LOOKUP_URL || 'http://localhost:3002').replace(/\/+$/, '');
const PUBLISH_URL = (process.env.PUBLISH_URL || 'http://localhost:3003').replace(/\/+$/, '');

function makeRequest(baseUrl, method, pathname, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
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
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
        try {
          resolve({
            status: res.statusCode,
            data: data ? JSON.parse(data) : null,
            latencyMs: Number(latencyMs.toFixed(2))
          });
        } catch (_e) {
          resolve({
            status: res.statusCode,
            data,
            latencyMs: Number(latencyMs.toFixed(2))
          });
        }
      });
    });

    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// SE-315 Section 3.3 workload tiers
const SCENARIOS = {
  low: { concurrentUsers: 10, totalLookups: 30 },
  normal: { concurrentUsers: 50, totalLookups: 150 },
  peak: { concurrentUsers: 150, totalLookups: 450 }
};

// Simulate a single student journey: join queue -> wait for admission -> lookup result
async function runStudentJourney(rollNo) {
  const journeyStarted = process.hrtime.bigint();
  const results = {
    queueJoin: null,
    queueStatus: null,
    lookupResult: null,
    endToEndLatencyMs: 0,
    errors: []
  };

  // Step 1: Join queue
  try {
    results.queueJoin = await makeRequest(WAITING_URL, 'POST', '/queue/join', { rollNo });
  } catch (e) {
    results.errors.push({ step: 'queue_join', error: e.message });
  }

  // Step 2: Poll queue status until admitted
  let admitted = false;
  if (results.queueJoin?.status === 202 && results.queueJoin.data?.ticketId) {
    for (let attempts = 0; attempts < 60; attempts++) {
      try {
        results.queueStatus = await makeRequest(
          WAITING_URL,
          'GET',
          `/queue/status/${results.queueJoin.data.ticketId}`
        );
        if (results.queueStatus.status === 200 && results.queueStatus.data?.status === 'ADMITTED') {
          admitted = true;
          break;
        }
      } catch (_e) {
        // ignore transient poll error and retry
      }
      await sleep(1000);
    }
    if (!admitted) {
      results.errors.push({ step: 'queue_poll', error: 'Timed out waiting for admission' });
    }
  } else if (results.errors.length === 0) {
    results.errors.push({ step: 'queue_join', error: `Unexpected status ${results.queueJoin?.status}` });
  }

  // Step 3: Authorized lookup
  const pass = results.queueStatus?.data?.admissionPass;
  if (admitted && pass) {
    try {
      results.lookupResult = await makeRequest(LOOKUP_URL, 'GET', `/api/results/${rollNo}`, null, {
        Authorization: `Bearer ${pass}`
      });
    } catch (e) {
      results.errors.push({ step: 'lookup_authorized', error: e.message });
    }
  }

  results.endToEndLatencyMs = Number((Number(process.hrtime.bigint() - journeyStarted) / 1e6).toFixed(2));
  return results;
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.floor(sortedValues.length * p));
  return sortedValues[idx];
}

async function runLoadTest(scenario) {
  const cfg = SCENARIOS[scenario];
  if (!cfg) {
    console.error(`Unknown scenario: ${scenario}. Choose from: low, normal, peak`);
    process.exit(1);
  }

  const { concurrentUsers, totalLookups } = cfg;
  const testRoll = `LOADTEST-${scenario}-${Date.now()}`;
  const adminKey = process.env.ADMIN_API_KEY || 'admin-secret-se315';

  console.log(`🚀 Starting Load Test: scenario="${scenario}"`);
  console.log(`   Concurrent virtual students: ${concurrentUsers}, Total lookups: ${totalLookups}`);
  console.log(`   Endpoints: waiting=${WAITING_URL}, lookup=${LOOKUP_URL}, publish=${PUBLISH_URL}`);
  console.log(`   Test roll number: ${testRoll}\n`);

  // Phase 1: Publish initial v1 record via admin
  console.log('[1] Publishing v1 record via admin...');
  const publishResp = await makeRequest(PUBLISH_URL, 'POST', '/api/publish', {
    rollNo: testRoll,
    name: 'Load Test Student',
    exam: 'Phase 3.3 Load Test Exam',
    subjects: [{ subject: 'Load Test', obtained: 85, max: 100 }],
    dob: '2000-01-01',
    cnicSuffix: '1234'
  }, { 'x-admin-key': adminKey });

  if (publishResp.status !== 201) {
    console.error(`❌ Publish failed with status ${publishResp.status}`, publishResp.data);
    process.exit(1);
  }
  console.log(`   ✅ Published v1 (version=${publishResp.data.version})\n`);

  // Phase 2: Run concurrent virtual student workers
  console.log(`[2] Running ${concurrentUsers} concurrent virtual students (${totalLookups} total lookups)...`);

  const startTime = Date.now();
  const baseCount = Math.floor(totalLookups / concurrentUsers);
  const remainder = totalLookups % concurrentUsers;

  const workers = Array.from({ length: concurrentUsers }, async (_, userIdx) => {
    const userLookups = baseCount + (userIdx < remainder ? 1 : 0);
    const userResults = [];
    for (let lookupIdx = 0; lookupIdx < userLookups; lookupIdx++) {
      const r = await runStudentJourney(testRoll);
      userResults.push({ userIdx, lookupIdx, ...r });
    }
    return userResults;
  });

  const journeyResults = (await Promise.all(workers)).flat();
  const endTime = Date.now();
  const totalDurationSec = (endTime - startTime) / 1000;

  // Phase 3: Verify direct unauthenticated lookup returns 429
  console.log('[3] Verifying direct lookup without token returns 429...');
  const directLookup = await makeRequest(LOOKUP_URL, 'GET', `/api/results/${testRoll}`);
  const auth429 = directLookup.status === 429 && directLookup.data?.error === 'QUEUE_REQUIRED';
  console.log(`   Direct lookup status: ${directLookup.status}, error: ${directLookup.data?.error || 'none'}`);
  console.log(`   ✅ 429 verified: ${auth429}\n`);

  // Phase 4: Analyze results
  let successfulLookups = 0;
  const endToEndLatencies = [];
  const lookupLatencies = [];
  const servedByInstanceSet = new Set();
  const verdictCounts = {};

  for (const r of journeyResults) {
    if (r.lookupResult?.data?.verdict === 'VALID') {
      successfulLookups++;
      endToEndLatencies.push(r.endToEndLatencyMs);
      if (r.lookupResult.latencyMs !== undefined) {
        lookupLatencies.push(r.lookupResult.latencyMs);
      }
    }
    if (r.lookupResult?.data?.servedByInstance) {
      servedByInstanceSet.add(r.lookupResult.data.servedByInstance);
    }
    if (r.lookupResult?.data?.verdict) {
      const v = r.lookupResult.data.verdict;
      verdictCounts[v] = (verdictCounts[v] || 0) + 1;
    }
  }

  const successRate = totalLookups > 0 ? (successfulLookups / totalLookups) * 100 : 0;
  const avgE2ELatencyMs = endToEndLatencies.length > 0
    ? endToEndLatencies.reduce((a, b) => a + b, 0) / endToEndLatencies.length
    : 0;
  const p95E2ELatencyMs = percentile([...endToEndLatencies].sort((a, b) => a - b), 0.95);

  const avgLookupLatencyMs = lookupLatencies.length > 0
    ? lookupLatencies.reduce((a, b) => a + b, 0) / lookupLatencies.length
    : 0;

  const throughput = totalDurationSec > 0 ? totalLookups / totalDurationSec : 0;

  // Summary table
  console.log(`\n📊 Load Test Results: scenario="${scenario}"`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.table({
    'Scenario': scenario,
    'Concurrent Users': concurrentUsers,
    'Total Requests': totalLookups,
    'Success Rate (%)': Number(successRate.toFixed(2)),
    'Avg End-to-End Latency (ms)': Number(avgE2ELatencyMs.toFixed(2)),
    'P95 End-to-End Latency (ms)': Number(p95E2ELatencyMs.toFixed(2)),
    'Lookup API Latency (ms)': Number(avgLookupLatencyMs.toFixed(2)),
    'Throughput (req/sec)': Number(throughput.toFixed(2)),
    'Unique servedByInstance IDs': [...servedByInstanceSet].join(', ') || 'none'
  });
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  // Save raw JSON evidence
  const evidence = {
    scenario,
    timestamp: new Date().toISOString(),
    config: {
      concurrentUsers,
      totalLookups,
      testRoll,
      durationSec: Number(totalDurationSec.toFixed(2))
    },
    summary: {
      successRate: Number(successRate.toFixed(2)),
      avgEndToEndLatencyMs: Number(avgE2ELatencyMs.toFixed(2)),
      p95EndToEndLatencyMs: Number(p95E2ELatencyMs.toFixed(2)),
      avgLookupLatencyMs: Number(avgLookupLatencyMs.toFixed(2)),
      throughput: Number(throughput.toFixed(2)),
      uniqueServingInstances: [...servedByInstanceSet],
      verdictCounts,
      auth429Verified: auth429
    },
    perJourney: journeyResults.map((r) => ({
      userIdx: r.userIdx,
      lookupIdx: r.lookupIdx,
      endToEndLatencyMs: r.endToEndLatencyMs,
      queueJoinStatus: r.queueJoin?.status || null,
      queuePollStatus: r.queueStatus?.data?.status || null,
      lookupResult: r.lookupResult ? {
        status: r.lookupResult.status,
        verdict: r.lookupResult.data?.verdict || null,
        resultVersion: r.lookupResult.data?.result?.version || null,
        latencyMs: r.lookupResult.latencyMs,
        servedByInstance: r.lookupResult.data?.servedByInstance || null
      } : null,
      errors: r.errors
    }))
  };

  const evidencePath = path.resolve(__dirname, `../docs/evidence/load-test-${scenario}.json`);
  fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
  console.log(`\n💾 Raw JSON saved to: docs/evidence/load-test-${scenario}.json`);

  return evidence;
}

const argv = yargs(hideBin(process.argv))
  .option('scenario', {
    type: 'string',
    demandOption: true,
    choices: ['low', 'normal', 'peak'],
    describe: 'Load test scenario'
  })
  .parse();

runLoadTest(argv.scenario).catch((err) => {
  console.error('❌ Load test failed:', err.message);
  process.exit(1);
});
