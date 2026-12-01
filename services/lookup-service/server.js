const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { CosmosClient } = require('@azure/cosmos');
require('dotenv').config();

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '16kb' }));

const PORT = process.env.PORT || 3001;
const SERVICE_VERSION = process.env.SERVICE_VERSION || 'v1';

if (!process.env.COSMOS_ENDPOINT || !process.env.COSMOS_KEY) {
  console.error(JSON.stringify({ level: 'error', msg: 'Missing COSMOS_ENDPOINT or COSMOS_KEY' }));
  process.exit(1);
}

const cosmosClient = new CosmosClient({
  endpoint: process.env.COSMOS_ENDPOINT,
  key: process.env.COSMOS_KEY
});
const resultsContainer = cosmosClient
  .database(process.env.COSMOS_DATABASE || 'resultrush')
  .container('results');

function sha256(value) {
  return crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex');
}

function safeHashMatch(incomingHex, storedHex) {
  if (!storedHex || incomingHex.length !== storedHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(incomingHex, 'hex'), Buffer.from(storedHex, 'hex'));
}

function maskRoll(roll) {
  const s = String(roll || '');
  return s.length > 3 ? `${s.slice(0, 3)}***` : '***';
}

function logEvent(payload) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: 'lookup-service', version: SERVICE_VERSION, ...payload }));
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'lookup-service', version: SERVICE_VERSION });
});

// FR-04: POST /v1/:tenant/lookup  { roll_no, factor }
app.post('/v1/:tenant/lookup', async (req, res) => {
  const started = process.hrtime.bigint();
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  const rollNo = String(req.body?.roll_no || '').trim();
  const factor = String(req.body?.factor || '').trim();

  if (!tenant || !rollNo || !factor) {
    return res.status(400).json({
      error: 'roll_no and factor (DOB YYYY-MM-DD or last 4 digits of CNIC) are required.'
    });
  }

  try {
    // 1-RU point read by (id=roll_no, partitionKey=tenant)
    const { resource: record, requestCharge } = await resultsContainer.item(rollNo, tenant).read();
    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;

    if (!record || record.published === false) {
      logEvent({ event: 'lookup_miss', tenant, roll: maskRoll(rollNo), latency_ms: Number(latencyMs.toFixed(2)), ru: requestCharge || 0 });
      return res.status(404).json({ error: 'Result not found or verification factor does not match.' });
    }

    const factorHash = sha256(factor);
    const matched = safeHashMatch(factorHash, record.dob_hash) || safeHashMatch(factorHash, record.cnic_suffix_hash);

    if (!matched) {
      logEvent({ event: 'lookup_factor_mismatch', tenant, roll: maskRoll(rollNo), latency_ms: Number(latencyMs.toFixed(2)), ru: requestCharge || 0 });
      return res.status(404).json({ error: 'Result not found or verification factor does not match.' });
    }

    logEvent({ event: 'lookup_hit', tenant, roll: maskRoll(rollNo), latency_ms: Number(latencyMs.toFixed(2)), ru: requestCharge || 0 });

    return res.json({
      service_version: SERVICE_VERSION,
      tenant_id: record.tenant_id,
      roll_no: record.roll_no,
      name: record.name,
      father_name: record.father_name,
      exam: record.exam,
      subjects: record.subjects,
      total: record.total,
      max_total: record.max_total,
      percentage: record.percentage,
      grade: record.grade,
      status: record.status,
      version: record.version,
      verify_code: record.verify_code,
      hash: record.hash,
      published_at: record.published_at
    });
  } catch (err) {
    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    if (err.code === 404) {
      logEvent({ event: 'lookup_miss', tenant, roll: maskRoll(rollNo), latency_ms: Number(latencyMs.toFixed(2)) });
      return res.status(404).json({ error: 'Result not found or verification factor does not match.' });
    }
    if (err.code === 429) {
      logEvent({ level: 'warn', event: 'cosmos_throttled', tenant, latency_ms: Number(latencyMs.toFixed(2)) });
      return res.status(429).json({ error: 'High demand. Please retry via the waiting room.' });
    }
    logEvent({ level: 'error', event: 'lookup_error', tenant, code: err.code || 'INTERNAL', latency_ms: Number(latencyMs.toFixed(2)) });
    return res.status(500).json({ error: 'Service temporarily unavailable.' });
  }
});

app.listen(PORT, () => {
  logEvent({ event: 'startup', port: Number(PORT) });
});
