const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { CosmosClient } = require('@azure/cosmos');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const PORT = process.env.PUBLISH_PORT || process.env.PORT || 3003;
const SERVICE_VERSION = process.env.SERVICE_VERSION || 'v1';
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'admin-secret-se315';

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
const db = cosmosClient.database(process.env.COSMOS_DATABASE || 'resultrush');
const resultsContainer = db.container('results');
const batchesContainer = db.container('batches');
const auditContainer = db.container('audit');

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
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: 'publish-service', version: SERVICE_VERSION, instance, ...payload }));
}

function gradeFor(pct) {
  if (pct >= 80) return 'A+';
  if (pct >= 70) return 'A';
  if (pct >= 60) return 'B';
  if (pct >= 50) return 'C';
  if (pct >= 40) return 'D';
  return 'F';
}

function loadSigningKeys() {
  const privPem = process.env.SIGNING_PRIVATE_KEY_PEM
    ? process.env.SIGNING_PRIVATE_KEY_PEM.replace(/\\n/g, '\n')
    : readKeyFile(process.env.PRIVATE_KEY_PATH, 'keys/bise-demo-private.pem', '../keys/bise-demo-private.pem', '/keys/bise-demo-private.pem');

  const pubPem = process.env.SIGNING_PUBLIC_KEY_PEM
    ? process.env.SIGNING_PUBLIC_KEY_PEM.replace(/\\n/g, '\n')
    : readKeyFile(process.env.PUBLIC_KEY_PATH, 'keys/bise-demo-public.pem', '../keys/bise-demo-public.pem', '/keys/bise-demo-public.pem');

  return { privPem, pubPem };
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

function generateAuditHash(entry) {
  const payload = JSON.stringify({
    tenant_id: entry.tenant_id,
    seq: entry.seq,
    actor: entry.actor,
    action: entry.action,
    object: entry.object,
    ts: entry.ts,
    prev_hash: entry.prev_hash
  });
  return 'sha256:' + sha256(payload);
}

async function appendAudit(tenantId, actor, action, objectId) {
  const { resources } = await auditContainer.items
    .query({
      query: 'SELECT TOP 1 * FROM c WHERE c.tenant_id = @t ORDER BY c.seq DESC',
      parameters: [{ name: '@t', value: tenantId }]
    })
    .fetchAll();

  const latest = resources[0];
  const seq = latest ? latest.seq + 1 : 1;
  const prev_hash = latest ? latest.hash : 'GENESIS';
  const entry = {
    id: `seq-${String(seq).padStart(6, '0')}`,
    tenant_id: tenantId,
    seq,
    actor,
    action,
    object: objectId,
    ts: new Date().toISOString(),
    prev_hash
  };
  entry.hash = generateAuditHash(entry);
  await auditContainer.items.create(entry);
  return entry;
}

function requireAdmin(req, res, next) {
  const apiKey = req.header('x-admin-key') || '';
  if (!ADMIN_API_KEY || apiKey !== ADMIN_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing x-admin-key.' });
  }
  return next();
}

app.get('/health', (_req, res) => {
  res.json({ service: 'publish-service', status: 'UP', instance });
});

// POST /api/publish - Publish initial result v1
app.post('/api/publish', requireAdmin, async (req, res) => {
  const started = process.hrtime.bigint();
  const tenant = 'bise'; // Default tenant
  const { rollNo, name, fatherName, exam, subjects, dob, cnicSuffix } = req.body || {};

  if (!rollNo || !name || !exam || !Array.isArray(subjects) || subjects.length === 0 || !dob || !cnicSuffix) {
    return res.status(400).json({ error: 'rollNo, name, exam, subjects[], dob, cnicSuffix are required' });
  }

  try {
    const { privPem, pubPem } = loadSigningKeys();
    const publishedAt = new Date().toISOString();

    let total = 0;
    let maxTotal = 0;
    let failedAny = false;
    for (const s of subjects) {
      if (typeof s.obtained !== 'number' || typeof s.max !== 'number' || s.obtained < 0 || s.obtained > s.max || s.max <= 0) {
        return res.status(400).json({ error: `Invalid marks for subject ${s.subject}` });
      }
      total += s.obtained;
      maxTotal += s.max;
      if (s.obtained / s.max < 0.33) failedAny = true;
    }

    const pct = Number(((total / maxTotal) * 100).toFixed(2));
    const status = failedAny ? 'FAIL' : 'PASS';
    const grade = status === 'FAIL' ? 'F' : gradeFor(pct);
    const verifyCode = `RR-${tenant.toUpperCase()}-${rollNo}-V1`;

    const hashContent = JSON.stringify({ t: tenant, roll: rollNo, exam, status, total, ver: 1 });
    const recordHash = `sha256:${sha256(hashContent)}`;

    const signature = crypto.sign(null, Buffer.from(recordHash.split(':')[1]), privPem).toString('base64');

    const doc = {
      id: rollNo,
      tenant_id: tenant,
      roll_no: rollNo,
      name,
      father_name: fatherName || '',
      exam,
      subjects,
      total,
      max_total: maxTotal,
      percentage: pct,
      grade,
      status,
      version: 1,
      verify_code: verifyCode,
      hash: recordHash,
      dob_hash: sha256(dob),
      cnic_suffix_hash: sha256(cnicSuffix),
      signature,
      published: true,
      published_at: publishedAt
    };

    await resultsContainer.items.upsert(doc);
    await appendAudit(tenant, 'admin', 'PUBLISH_V1', rollNo);

    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    logEvent({ event: 'publish_v1', tenant, rollNo, version: 1, latency_ms: Number(latencyMs.toFixed(2)) });

    return res.status(201).json({
      rollNo,
      version: 1,
      verifyCode,
      hash: recordHash,
      signature,
      publishedAt
    });
  } catch (err) {
    logEvent({ level: 'error', event: 'publish_v1_error', tenant, rollNo, msg: err.message });
    return res.status(500).json({ error: 'Failed to publish result' });
  }
});

// POST /api/recheck - Publish v2 as recheck
app.post('/api/recheck', requireAdmin, async (req, res) => {
  const started = process.hrtime.bigint();
  const tenant = 'bise';
  const { rollNo, subjects } = req.body || {};

  if (!rollNo || !Array.isArray(subjects) || subjects.length === 0) {
    return res.status(400).json({ error: 'rollNo and subjects[] are required' });
  }

  try {
    const { resource: existingRecord } = await resultsContainer.item(rollNo, tenant).read();
    if (!existingRecord || existingRecord.published === false) {
      return res.status(404).json({ error: 'Original result not found' });
    }

    const { privPem, pubPem } = loadSigningKeys();
    const publishedAt = new Date().toISOString();

    let total = 0;
    let maxTotal = 0;
    let failedAny = false;
    for (const s of subjects) {
      if (typeof s.obtained !== 'number' || typeof s.max !== 'number' || s.obtained < 0 || s.obtained > s.max || s.max <= 0) {
        return res.status(400).json({ error: `Invalid marks for subject ${s.subject}` });
      }
      total += s.obtained;
      maxTotal += s.max;
      if (s.obtained / s.max < 0.33) failedAny = true;
    }

    const pct = Number(((total / maxTotal) * 100).toFixed(2));
    const status = failedAny ? 'FAIL' : 'PASS';
    const grade = status === 'FAIL' ? 'F' : gradeFor(pct);
    const newVersion = existingRecord.version + 1;
    const verifyCode = `RR-${tenant.toUpperCase()}-${rollNo}-V${newVersion}`;

    const hashContent = JSON.stringify({ t: tenant, roll: rollNo, exam: existingRecord.exam, status, total, ver: newVersion });
    const recordHash = `sha256:${sha256(hashContent)}`;

    const signature = crypto.sign(null, Buffer.from(recordHash.split(':')[1]), privPem).toString('base64');

    // Mark previous version as superseded by creating a new record
    const newDoc = {
      id: rollNo,
      tenant_id: tenant,
      roll_no: rollNo,
      name: existingRecord.name,
      father_name: existingRecord.father_name,
      exam: existingRecord.exam,
      subjects,
      total,
      max_total: maxTotal,
      percentage: pct,
      grade,
      status,
      version: newVersion,
      verify_code: verifyCode,
      hash: recordHash,
      dob_hash: existingRecord.dob_hash,
      cnic_suffix_hash: existingRecord.cnic_suffix_hash,
      signature,
      published: true,
      published_at: publishedAt
    };

    await resultsContainer.items.upsert(newDoc);
    await appendAudit(tenant, 'admin', 'RECHECK_PUBLISH_V2', rollNo);

    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    logEvent({ event: 'recheck_publish_v2', tenant, rollNo, version: newVersion, latency_ms: Number(latencyMs.toFixed(2)) });

    return res.json({
      rollNo,
      version: newVersion,
      verifyCode,
      hash: recordHash,
      signature,
      publishedAt
    });
  } catch (err) {
    if (err.code === 404) {
      return res.status(404).json({ error: 'Original result not found' });
    }
    logEvent({ level: 'error', event: 'recheck_error', tenant, rollNo, msg: err.message });
    return res.status(500).json({ error: 'Failed to publish recheck' });
  }
});

// GET /api/audit/:rollNo - Return full audit hash-chain
app.get('/api/audit/:rollNo', async (req, res) => {
  const tenant = 'bise';
  const { rollNo } = req.params;

  try {
    // Get all audit entries for this tenant
    const { resources } = await auditContainer.items
      .query({
        query: 'SELECT * FROM c WHERE c.tenant_id = @t ORDER BY c.seq ASC',
        parameters: [{ name: '@t', value: tenant }]
      })
      .fetchAll();

    // Verify chain integrity
    let chainValid = true;
    let prevHash = 'GENESIS';

    for (const entry of resources) {
      const expectedHash = generateAuditHash({
        tenant_id: entry.tenant_id,
        seq: entry.seq,
        actor: entry.actor,
        action: entry.action,
        object: entry.object,
        ts: entry.ts,
        prev_hash: entry.prev_hash
      });

      if (entry.hash !== expectedHash || entry.prev_hash !== prevHash) {
        chainValid = false;
        break;
      }
      prevHash = entry.hash;
    }

    // Filter entries related to this rollNo
    const relevantEntries = resources.filter(e => e.object === rollNo || e.object.includes(rollNo));

    logEvent({ event: 'audit_query', tenant, rollNo, entries: resources.length, relevant: relevantEntries.length, chainValid });

    return res.json({
      rollNo,
      chainIntegrity: chainValid ? 'INTACT' : 'BROKEN',
      totalEntries: resources.length,
      relevantEntries,
      fullChain: resources
    });
  } catch (err) {
    logEvent({ level: 'error', event: 'audit_error', tenant, rollNo, msg: err.message });
    return res.status(500).json({ error: 'Failed to fetch audit chain' });
  }
});

app.listen(PORT, () => {
  logEvent({ event: 'startup', port: Number(PORT) });
});