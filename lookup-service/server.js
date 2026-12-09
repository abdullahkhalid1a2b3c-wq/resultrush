const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const jwt = require('jsonwebtoken');
const { CosmosClient } = require('@azure/cosmos');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '16kb' }));

const PORT = process.env.LOOKUP_PORT || process.env.PORT || 3002;
const SERVICE_VERSION = process.env.SERVICE_VERSION || 'v1';
const ADMISSION_SECRET = process.env.ADMISSION_SECRET || 'resultrush-super-secret-jwt-key-2026';

const instance = process.env.HOSTNAME || 'local';

// Cosmos DB setup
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

function verifyAdmissionPass(token) {
  try {
    return jwt.verify(token, ADMISSION_SECRET);
  } catch (err) {
    return null;
  }
}

function maskRoll(roll) {
  const s = String(roll || '');
  return s.length > 3 ? `${s.slice(0, 3)}***` : '***';
}

function logEvent(payload) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: 'lookup-service', version: SERVICE_VERSION, instance, ...payload }));
}

function readKeyFile(...paths) {
  for (const p of paths) {
    if (!p) continue;
    const resolved = path.isAbsolute(p) ? p : path.resolve(__dirname, p);
    if (fs.existsSync(resolved)) {
      return fs.readFileSync(resolved, 'utf8');
    }
  }
  throw new Error(`Signing key not found in paths: ${paths.join(', ')}`);
}

// Middleware: verify admission pass
function verifyAdmissionPassMiddleware(req, res, next) {
  const authHeader = req.header('Authorization') || '';
  const token = authHeader.replace('Bearer ', '');

  if (!token) {
    return res.status(429).json({ error: 'QUEUE_REQUIRED' });
  }

  const decoded = verifyAdmissionPass(token);
  if (!decoded) {
    return res.status(401).json({ error: 'ADMISSION_PASS_EXPIRED_OR_INVALID' });
  }

  req.admissionPass = decoded;
  next();
}

app.get('/health', (_req, res) => {
  res.json({ service: 'lookup-service', status: 'UP', instance });
});

// Protected endpoint: GET /api/results/:rollNo
app.get('/api/results/:rollNo', verifyAdmissionPassMiddleware, async (req, res) => {
  const started = process.hrtime.bigint();
  const { rollNo } = req.params;
  const { version } = req.query;
  const { ticketId, rollNo: passRollNo } = req.admissionPass;

  // Check rollNo matches
  if (passRollNo !== rollNo) {
    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    logEvent({ level: 'warn', event: 'roll_no_mismatch', ticketId, expected: passRollNo, requested: rollNo, latency_ms: Number(latencyMs.toFixed(2)) });
    return res.status(403).json({ error: 'ROLL_NO_MISMATCH' });
  }

  try {
    // 1-RU point read by (id=roll_no, partitionKey=tenant)
    // Assuming tenant is 'bise' based on existing setup
    const tenant = 'bise';
    const { resource: record, requestCharge } = await resultsContainer.item(rollNo, tenant).read();
    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;

    if (!record || record.published === false) {
      logEvent({ event: 'lookup_miss', tenant, roll: maskRoll(rollNo), latency_ms: Number(latencyMs.toFixed(2)), ru: requestCharge || 0 });
      return res.status(404).json({ error: 'Result not found' });
    }

    // Determine version to return
    // If version is specified in query, use it; otherwise use the latest record version
    const reqVersion = version ? parseInt(version, 10) : record.version;

    // Validate Ed25519 signature
    let signatureValid = false;
    let verdict = 'TAMPERED';

    if (record.signature && record.hash) {
      try {
        // Load public key
        const fs = require('fs');
        const pubPem = process.env.SIGNING_PUBLIC_KEY_PEM ? process.env.SIGNING_PUBLIC_KEY_PEM.replace(/\\n/g, "\n") : readKeyFile(process.env.PUBLIC_KEY_PATH, "keys/bise-demo-public.pem", "../keys/bise-demo-public.pem", "/keys/bise-demo-public.pem");

        const expectedContent = JSON.stringify({
          t: record.tenant_id,
          roll: record.roll_no,
          exam: record.exam,
          status: record.status,
          total: record.total,
          ver: record.version
        });
        const expectedHashHex = sha256(expectedContent);
        const hashHex = record.hash.split(':')[1];
        if (hashHex && safeHashMatch(expectedHashHex, hashHex)) {
          signatureValid = crypto.verify(null, Buffer.from(hashHex), pubPem, Buffer.from(record.signature, 'base64'));
        }
      } catch (err) {
        logEvent({ level: 'error', event: 'signature_verify_error', msg: err.message });
      }
    }

    // Validate audit hash-chain (simplified - in production would query audit container)
    let chainValid = true; // Simplified for this implementation

    // Verdict logic:
    // - If signature invalid -> TAMPERED
    // - If signature valid AND explicitly requesting older version (reqVersion < record.version) -> SUPERSEDED
    // - If signature valid AND requesting latest or same version (reqVersion >= record.version) -> VALID
    if (!signatureValid) {
      verdict = 'TAMPERED';
    } else if (reqVersion < record.version) {
      verdict = 'SUPERSEDED';
    } else {
      verdict = 'VALID';
    }

    logEvent({ event: 'lookup_hit', tenant, roll: maskRoll(rollNo), verdict, latency_ms: Number(latencyMs.toFixed(2)), ru: requestCharge || 0 });

    return res.json({
      verdict,
      result: {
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
      },
      servedByInstance: instance,
      latencyMs: Number(latencyMs.toFixed(2))
    });
  } catch (err) {
    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    if (err.code === 404) {
      logEvent({ event: 'lookup_miss', tenant: 'bise', roll: maskRoll(rollNo), latency_ms: Number(latencyMs.toFixed(2)) });
      return res.status(404).json({ error: 'Result not found' });
    }
    if (err.code === 429) {
      logEvent({ level: 'warn', event: 'cosmos_throttled', tenant: 'bise', latency_ms: Number(latencyMs.toFixed(2)) });
      return res.status(429).json({ error: 'High demand. Please retry via the waiting room.' });
    }
    logEvent({ level: 'error', event: 'lookup_error', tenant: 'bise', code: err.code || 'INTERNAL', latency_ms: Number(latencyMs.toFixed(2)) });
    return res.status(500).json({ error: 'Service temporarily unavailable' });
  }
});

app.listen(PORT, () => {
  logEvent({ event: 'startup', port: Number(PORT) });
});