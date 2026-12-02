const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { CosmosClient } = require('@azure/cosmos');
require('dotenv').config({ path: path.resolve(__dirname, '.env') });

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const PORT = process.env.PORT || 3003;
const SERVICE_VERSION = process.env.SERVICE_VERSION || 'v1';
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || '';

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
const rechecksContainer = db.container('rechecks');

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
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: 'publish-service', version: SERVICE_VERSION, ...payload }));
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
  // Supports env PEMs (Azure Container Apps secrets) or local PEM files ($0 dev substitute for AWS KMS / Azure Key Vault)
  const privPem = process.env.SIGNING_PRIVATE_KEY_PEM
    ? process.env.SIGNING_PRIVATE_KEY_PEM.replace(/\\n/g, '\n')
    : fs.readFileSync(path.resolve(__dirname, process.env.PRIVATE_KEY_PATH || '../../keys/bise-demo-private.pem'), 'utf8');
  const pubPem = process.env.SIGNING_PUBLIC_KEY_PEM
    ? process.env.SIGNING_PUBLIC_KEY_PEM.replace(/\\n/g, '\n')
    : fs.readFileSync(path.resolve(__dirname, process.env.PUBLIC_KEY_PATH || '../../keys/bise-demo-public.pem'), 'utf8');
  return { privPem, pubPem };
}

// Matches tools/audit-verify/audit-lib.js byte-for-byte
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
  const actor = String(req.header('x-actor-id') || '').trim();
  if (!ADMIN_API_KEY || apiKey !== ADMIN_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing x-admin-key.' });
  }
  if (!actor) {
    return res.status(400).json({ error: 'Missing required x-actor-id header.' });
  }
  req.actor = actor;
  return next();
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'publish-service', version: SERVICE_VERSION });
});

// Stage an embargoed batch (published: false so lookup-service returns 404 until approved)
app.post('/v1/:tenant/batches/upload', requireAdmin, async (req, res) => {
  const started = process.hrtime.bigint();
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  const { batch_id, exam, embargo_until = null, candidates } = req.body || {};

  if (!batch_id || !exam || !Array.isArray(candidates) || candidates.length === 0) {
    return res.status(400).json({ error: 'batch_id, exam, and non-empty candidates array are required.' });
  }
  if (/[\/\\?#]/.test(batch_id)) {
    return res.status(400).json({ error: 'batch_id cannot contain /, \\, ?, or #.' });
  }

  try {
    const rollNos = [];
    for (const c of candidates) {
      if (!c.roll_no || !c.name || !c.dob || !c.cnic_suffix || !Array.isArray(c.subjects) || c.subjects.length === 0) {
        return res.status(400).json({ error: `Invalid candidate payload for roll_no=${c.roll_no || 'unknown'}` });
      }
      let total = 0;
      let maxTotal = 0;
      let failedAny = false;
      for (const s of c.subjects) {
        if (typeof s.obtained !== 'number' || typeof s.max !== 'number' || s.obtained < 0 || s.obtained > s.max || s.max <= 0) {
          return res.status(400).json({ error: `Invalid marks for roll ${c.roll_no} subject ${s.subject}` });
        }
        total += s.obtained;
        maxTotal += s.max;
        if (s.obtained / s.max < 0.33) failedAny = true;
      }

      const rollNo = String(c.roll_no).trim();
      const pct = Number(((total / maxTotal) * 100).toFixed(2));
      const status = failedAny ? 'FAIL' : 'PASS';
      const grade = status === 'FAIL' ? 'F' : gradeFor(pct);
      const verifyCode = `RR-${tenant.toUpperCase()}-${rollNo}-V1`;

      const hashContent = JSON.stringify({ t: tenant, roll: rollNo, exam, status, total, ver: 1 });
      const recordHash = `sha256:${sha256(hashContent)}`;

      const doc = {
        id: rollNo,
        tenant_id: tenant,
        roll_no: rollNo,
        name: c.name,
        father_name: c.father_name || '',
        exam,
        subjects: c.subjects,
        total,
        max_total: maxTotal,
        percentage: pct,
        grade,
        status,
        version: 1,
        verify_code: verifyCode,
        hash: recordHash,
        dob_hash: sha256(c.dob),
        cnic_suffix_hash: sha256(c.cnic_suffix),
        batch_id,
        signature: null,
        published: false,
        staged_at: new Date().toISOString()
      };
      await resultsContainer.items.upsert(doc);
      rollNos.push(rollNo);
    }

    const batchDoc = {
      id: batch_id,
      batch_id,
      tenant_id: tenant,
      exam,
      status: 'STAGED',
      uploaded_by: req.actor,
      record_count: rollNos.length,
      roll_nos: rollNos,
      embargo_until,
      staged_at: new Date().toISOString()
    };
    await batchesContainer.items.upsert(batchDoc);
    await appendAudit(tenant, req.actor, 'BATCH_STAGED', batch_id);

    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    logEvent({ event: 'batch_staged', tenant, batch_id, actor: req.actor, record_count: rollNos.length, latency_ms: Number(latencyMs.toFixed(2)) });

    return res.status(201).json({
      batch_id,
      status: 'STAGED',
      record_count: rollNos.length,
      uploaded_by: req.actor
    });
  } catch (err) {
    logEvent({ level: 'error', event: 'batch_stage_error', tenant, batch_id, msg: err.message });
    return res.status(500).json({ error: 'Failed to stage batch.' });
  }
});

// FR-03 Maker-Checker publish + Ed25519 signing
app.post('/v1/:tenant/batches/:batchId/publish', requireAdmin, async (req, res) => {
  const started = process.hrtime.bigint();
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  const batchId = String(req.params.batchId || '').trim();

  try {
    const { resource: batch } = await batchesContainer.item(batchId, tenant).read();
    if (!batch) {
      return res.status(404).json({ error: 'Batch not found.' });
    }
    if (batch.status === 'PUBLISHED') {
      return res.status(409).json({ error: 'Batch is already published.' });
    }
    if (req.actor === batch.uploaded_by) {
      logEvent({ level: 'warn', event: 'maker_checker_blocked', tenant, batch_id: batchId, actor: req.actor });
      return res.status(403).json({ error: 'Maker-Checker violation: approver must differ from uploader.' });
    }

    const { privPem, pubPem } = loadSigningKeys();
    const publishedAt = new Date().toISOString();
    const recordHashes = [];

    for (const rollNo of batch.roll_nos || []) {
      const { resource: record } = await resultsContainer.item(rollNo, tenant).read();
      if (!record) continue;

      // Exact signing format verified by verify-service/server.js
      const hashHex = record.hash.split(':')[1];
      const signature = crypto.sign(null, Buffer.from(hashHex), privPem).toString('base64');

      record.signature = signature;
      record.batch_id = batchId;
      record.published = true;
      record.published_at = publishedAt;
      await resultsContainer.items.upsert(record);
      recordHashes.push(record.hash);
    }

    recordHashes.sort();
    const batchHash = `sha256:${sha256(recordHashes.join('|'))}`;
    const batchSignature = crypto.sign(null, Buffer.from(batchHash.split(':')[1]), privPem).toString('base64');

    batch.status = 'PUBLISHED';
    batch.approved_by = req.actor;
    batch.algorithm = 'Ed25519';
    batch.public_key_pem = pubPem;
    batch.signed_count = recordHashes.length;
    batch.batch_hash = batchHash;
    batch.batch_signature = batchSignature;
    batch.published_at = publishedAt;
    await batchesContainer.items.upsert(batch);

    await appendAudit(tenant, req.actor, 'BATCH_PUBLISHED', batchId);

    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    logEvent({ event: 'batch_published', tenant, batch_id: batchId, actor: req.actor, signed_count: recordHashes.length, latency_ms: Number(latencyMs.toFixed(2)) });

    return res.json({
      batch_id: batchId,
      status: 'PUBLISHED',
      signed_count: recordHashes.length,
      uploaded_by: batch.uploaded_by,
      approved_by: req.actor,
      batch_hash: batchHash,
      published_at: publishedAt
    });
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: 'Batch not found.' });
    logEvent({ level: 'error', event: 'batch_publish_error', tenant, batch_id: batchId, msg: err.message });
    return res.status(500).json({ error: 'Failed to publish batch.' });
  }
});

app.get('/v1/:tenant/batches/:batchId', async (req, res) => {
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  const batchId = String(req.params.batchId || '').trim();
  try {
    const { resource: batch } = await batchesContainer.item(batchId, tenant).read();
    if (!batch) return res.status(404).json({ error: 'Batch not found.' });
    return res.json({
      batch_id: batch.batch_id || batch.id,
      tenant_id: batch.tenant_id,
      exam: batch.exam,
      status: batch.status || 'PUBLISHED',
      uploaded_by: batch.uploaded_by || null,
      approved_by: batch.approved_by || null,
      record_count: batch.record_count || batch.signed_count || 0,
      signed_count: batch.signed_count || 0,
      batch_hash: batch.batch_hash || null,
      staged_at: batch.staged_at || null,
      published_at: batch.published_at || batch.signed_at || null
    });
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: 'Batch not found.' });
    return res.status(500).json({ error: 'Failed to fetch batch.' });
  }
});

// FR-11: Public student recheck request (verifies roll_no + second factor first)
app.post('/v1/:tenant/rechecks', async (req, res) => {
  const started = process.hrtime.bigint();
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  const rollNo = String(req.body?.roll_no || '').trim();
  const factor = String(req.body?.factor || '').trim();
  const subject = String(req.body?.subject || '').trim();
  const reason = String(req.body?.reason || '').trim();

  if (!rollNo || !factor || !subject || !reason) {
    return res.status(400).json({ error: 'roll_no, factor, subject, and reason are required.' });
  }

  try {
    const { resource: record } = await resultsContainer.item(rollNo, tenant).read();
    if (!record || record.published === false) {
      return res.status(404).json({ error: 'Result not found or verification factor does not match.' });
    }

    const factorHash = sha256(factor);
    const matched = safeHashMatch(factorHash, record.dob_hash) || safeHashMatch(factorHash, record.cnic_suffix_hash);
    if (!matched) {
      return res.status(404).json({ error: 'Result not found or verification factor does not match.' });
    }

    const ticketId = `rc-${rollNo}-${Date.now()}`;
    const ticket = {
      id: ticketId,
      ticket_id: ticketId,
      tenant_id: tenant,
      roll_no: rollNo,
      subject,
      reason,
      status: 'OPEN',
      created_at: new Date().toISOString()
    };
    await rechecksContainer.items.create(ticket);
    await appendAudit(tenant, `student:${maskRoll(rollNo)}`, 'RECHECK_REQUESTED', ticketId);

    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    logEvent({ event: 'recheck_requested', tenant, roll: maskRoll(rollNo), ticket_id: ticketId, latency_ms: Number(latencyMs.toFixed(2)) });

    return res.status(201).json({
      ticket_id: ticketId,
      status: 'OPEN',
      roll_no: rollNo,
      subject,
      created_at: ticket.created_at
    });
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: 'Result not found or verification factor does not match.' });
    logEvent({ level: 'error', event: 'recheck_error', tenant, msg: err.message });
    return res.status(500).json({ error: 'Failed to create recheck ticket.' });
  }
});

// Admin list of recheck tickets
app.get('/v1/:tenant/rechecks', requireAdmin, async (req, res) => {
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  try {
    const { resources } = await rechecksContainer.items
      .query({
        query: 'SELECT c.id, c.ticket_id, c.tenant_id, c.roll_no, c.subject, c.reason, c.status, c.created_at FROM c WHERE c.tenant_id = @t ORDER BY c.created_at DESC',
        parameters: [{ name: '@t', value: tenant }]
      })
      .fetchAll();
    return res.json({ tenant_id: tenant, count: resources.length, rechecks: resources });
  } catch (err) {
    logEvent({ level: 'error', event: 'recheck_list_error', tenant, msg: err.message });
    return res.status(500).json({ error: 'Failed to fetch recheck tickets.' });
  }
});

app.listen(PORT, () => {
  logEvent({ event: 'startup', port: Number(PORT) });
});
