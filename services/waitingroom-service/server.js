const crypto = require('crypto');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { CosmosClient } = require('@azure/cosmos');
require('dotenv').config({ path: path.resolve(__dirname, '.env') });

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '16kb' }));

const PORT = process.env.PORT || 3004;
const SERVICE_VERSION = process.env.SERVICE_VERSION || 'v1';
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || '';
const WR_SECRET = process.env.WAITING_ROOM_SECRET || 'rr-wr-hmac-dev-secret';
const DEFAULT_MAX_ACTIVE = parseInt(process.env.DEFAULT_MAX_ACTIVE || '50', 10);
const DEFAULT_SLOT_TTL_SEC = parseInt(process.env.DEFAULT_SLOT_TTL_SEC || '300', 10);

if (!process.env.COSMOS_ENDPOINT || !process.env.COSMOS_KEY) {
  console.error(JSON.stringify({ level: 'error', msg: 'Missing COSMOS_ENDPOINT or COSMOS_KEY' }));
  process.exit(1);
}

const cosmosClient = new CosmosClient({
  endpoint: process.env.COSMOS_ENDPOINT,
  key: process.env.COSMOS_KEY
});
const tokensContainer = cosmosClient
  .database(process.env.COSMOS_DATABASE || 'resultrush')
  .container('tokens');

function logEvent(payload) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: 'waitingroom-service', version: SERVICE_VERSION, ...payload }));
}

function mintAdmissionToken(ticketId, tenant, ttlSeconds) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + ttlSeconds;
  const payloadB64 = Buffer.from(JSON.stringify({ tid: ticketId, tenant, iat, exp })).toString('base64url');
  const sigB64 = crypto.createHmac('sha256', WR_SECRET).update(payloadB64).digest('base64url');
  return { token: `${payloadB64}.${sigB64}`, expiresAt: new Date(exp * 1000).toISOString() };
}

function verifyAdmissionToken(token, expectedTenant) {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return { valid: false, error: 'Malformed admission token.' };
  }
  const [payloadB64, sigB64] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', WR_SECRET).update(payloadB64).digest('base64url');
  const a = Buffer.from(sigB64);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, error: 'Invalid admission token signature.' };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (_) {
    return { valid: false, error: 'Corrupt admission token payload.' };
  }
  if (expectedTenant && payload.tenant !== expectedTenant) {
    return { valid: false, error: 'Token tenant mismatch.' };
  }
  if (Math.floor(Date.now() / 1000) > payload.exp) {
    return { valid: false, error: 'Admission token expired.' };
  }
  return { valid: true, ticket_id: payload.tid, tenant: payload.tenant, exp: payload.exp };
}

async function getTenantConfig(tenant) {
  try {
    const { resource } = await tokensContainer.item('wr-config', tenant).read();
    if (resource) {
      return {
        mode: resource.mode || 'NORMAL',
        max_active_slots: resource.max_active_slots || DEFAULT_MAX_ACTIVE,
        slot_ttl_seconds: resource.slot_ttl_seconds || DEFAULT_SLOT_TTL_SEC
      };
    }
  } catch (err) {
    if (err.code !== 404) throw err;
  }
  return { mode: 'NORMAL', max_active_slots: DEFAULT_MAX_ACTIVE, slot_ttl_seconds: DEFAULT_SLOT_TTL_SEC };
}

async function getQueueSnapshot(tenant) {
  const { resources } = await tokensContainer.items
    .query({
      query: 'SELECT c.id, c.status, c.queued_at, c.expires_at FROM c WHERE c.tenant_id = @t AND c.doc_type = @dt',
      parameters: [{ name: '@t', value: tenant }, { name: '@dt', value: 'ticket' }]
    })
    .fetchAll();

  const now = Date.now();
  const active = resources.filter((t) => t.status === 'ADMITTED' && (!t.expires_at || Date.parse(t.expires_at) > now));
  const queued = resources
    .filter((t) => t.status === 'QUEUED')
    .sort((a, b) => Date.parse(a.queued_at) - Date.parse(b.queued_at));

  return { active, queued };
}

function requireAdmin(req, res, next) {
  const apiKey = req.header('x-admin-key') || '';
  if (!ADMIN_API_KEY || apiKey !== ADMIN_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing x-admin-key.' });
  }
  return next();
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'waitingroom-service', version: SERVICE_VERSION });
});

// Live waiting room metrics (used by portal banner + admin dashboard)
app.get('/v1/:tenant/status', async (req, res) => {
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  try {
    const [cfg, snap] = await Promise.all([getTenantConfig(tenant), getQueueSnapshot(tenant)]);
    return res.json({
      tenant_id: tenant,
      mode: cfg.mode,
      max_active_slots: cfg.max_active_slots,
      slot_ttl_seconds: cfg.slot_ttl_seconds,
      active_count: snap.active.length,
      queued_count: snap.queued.length,
      estimated_wait_sec: snap.queued.length > 0 ? snap.queued.length * 10 : 0
    });
  } catch (err) {
    logEvent({ level: 'error', event: 'status_error', tenant, msg: err.message });
    return res.status(500).json({ error: 'Failed to load waiting room status.' });
  }
});

// Admin toggle: NORMAL vs PEAK mode and concurrency cap
app.post('/v1/:tenant/config', requireAdmin, async (req, res) => {
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  const mode = String(req.body?.mode || 'PEAK').toUpperCase();
  const maxActive = parseInt(req.body?.max_active_slots ?? DEFAULT_MAX_ACTIVE, 10);
  const slotTtl = parseInt(req.body?.slot_ttl_seconds ?? DEFAULT_SLOT_TTL_SEC, 10);

  if (!['NORMAL', 'PEAK'].includes(mode) || maxActive < 1 || slotTtl < 30) {
    return res.status(400).json({ error: 'Invalid config: mode (NORMAL|PEAK), max_active_slots >= 1, slot_ttl_seconds >= 30.' });
  }

  try {
    const doc = {
      id: 'wr-config',
      tenant_id: tenant,
      doc_type: 'config',
      mode,
      max_active_slots: maxActive,
      slot_ttl_seconds: slotTtl,
      ttl: -1,
      updated_at: new Date().toISOString()
    };
    await tokensContainer.items.upsert(doc);
    logEvent({ event: 'config_updated', tenant, mode, max_active_slots: maxActive, slot_ttl_seconds: slotTtl });
    return res.json({ tenant_id: tenant, mode, max_active_slots: maxActive, slot_ttl_seconds: slotTtl });
  } catch (err) {
    logEvent({ level: 'error', event: 'config_error', tenant, msg: err.message });
    return res.status(500).json({ error: 'Failed to update waiting room config.' });
  }
});

// FR-05: Join waiting room -> immediate ADMITTED (200) or QUEUED (202)
app.post('/v1/:tenant/join', async (req, res) => {
  const started = process.hrtime.bigint();
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  const ticketId = `tok-${crypto.randomUUID()}`;

  try {
    const [cfg, snap] = await Promise.all([getTenantConfig(tenant), getQueueSnapshot(tenant)]);
    const canAdmitNow = cfg.mode === 'NORMAL' || (snap.active.length < cfg.max_active_slots && snap.queued.length === 0);

    if (canAdmitNow) {
      const { token, expiresAt } = mintAdmissionToken(ticketId, tenant, cfg.slot_ttl_seconds);
      await tokensContainer.items.create({
        id: ticketId,
        tenant_id: tenant,
        doc_type: 'ticket',
        status: 'ADMITTED',
        issued_at: new Date().toISOString(),
        expires_at: expiresAt,
        ttl: cfg.slot_ttl_seconds
      });
      const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
      logEvent({ event: 'ticket_admitted', tenant, ticket_id: ticketId, active: snap.active.length + 1, latency_ms: Number(latencyMs.toFixed(2)) });
      return res.status(200).json({
        status: 'ADMITTED',
        ticket_id: ticketId,
        admission_token: token,
        expires_at: expiresAt,
        position: 0,
        estimated_wait_sec: 0
      });
    }

    const position = snap.queued.length + 1;
    await tokensContainer.items.create({
      id: ticketId,
      tenant_id: tenant,
      doc_type: 'ticket',
      status: 'QUEUED',
      queued_at: new Date().toISOString(),
      ttl: 900
    });
    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    logEvent({ event: 'ticket_queued', tenant, ticket_id: ticketId, position, latency_ms: Number(latencyMs.toFixed(2)) });
    return res.status(202).json({
      status: 'QUEUED',
      ticket_id: ticketId,
      position,
      estimated_wait_sec: position * 10,
      poll_after_sec: 3
    });
  } catch (err) {
    logEvent({ level: 'error', event: 'join_error', tenant, msg: err.message });
    return res.status(500).json({ error: 'Waiting room temporarily unavailable.' });
  }
});

// Poll ticket status & auto-promote FIFO when a slot opens
app.get('/v1/:tenant/ticket/:ticketId', async (req, res) => {
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  const ticketId = String(req.params.ticketId || '').trim();

  try {
    const { resource: ticket } = await tokensContainer.item(ticketId, tenant).read();
    if (!ticket || ticket.doc_type !== 'ticket') {
      return res.status(404).json({ error: 'Ticket not found or expired.' });
    }

    const cfg = await getTenantConfig(tenant);

    if (ticket.status === 'ADMITTED') {
      if (ticket.expires_at && Date.parse(ticket.expires_at) <= Date.now()) {
        return res.status(410).json({ status: 'EXPIRED', error: 'Admission slot expired. Please rejoin.' });
      }
      const remainingSec = Math.max(15, Math.floor((Date.parse(ticket.expires_at) - Date.now()) / 1000));
      const { token } = mintAdmissionToken(ticketId, tenant, remainingSec);
      return res.json({ status: 'ADMITTED', ticket_id: ticketId, admission_token: token, expires_at: ticket.expires_at, position: 0 });
    }

    if (ticket.status === 'COMPLETED') {
      return res.json({ status: 'COMPLETED', ticket_id: ticketId });
    }

    const snap = await getQueueSnapshot(tenant);
    const idx = snap.queued.findIndex((q) => q.id === ticketId);
    const position = idx === -1 ? 1 : idx + 1;
    const freeSlots = Math.max(0, cfg.max_active_slots - snap.active.length);

    if (cfg.mode === 'NORMAL' || (freeSlots > 0 && position <= freeSlots)) {
      const { token, expiresAt } = mintAdmissionToken(ticketId, tenant, cfg.slot_ttl_seconds);
      ticket.status = 'ADMITTED';
      ticket.admitted_at = new Date().toISOString();
      ticket.expires_at = expiresAt;
      ticket.ttl = cfg.slot_ttl_seconds;
      await tokensContainer.items.upsert(ticket);
      logEvent({ event: 'ticket_promoted', tenant, ticket_id: ticketId });
      return res.status(200).json({
        status: 'ADMITTED',
        ticket_id: ticketId,
        admission_token: token,
        expires_at: expiresAt,
        position: 0,
        estimated_wait_sec: 0
      });
    }

    return res.status(202).json({
      status: 'QUEUED',
      ticket_id: ticketId,
      position,
      estimated_wait_sec: position * 10,
      poll_after_sec: 3
    });
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: 'Ticket not found or expired.' });
    logEvent({ level: 'error', event: 'poll_error', tenant, msg: err.message });
    return res.status(500).json({ error: 'Failed to check ticket status.' });
  }
});

// Release active slot immediately after student finishes viewing result
app.post('/v1/:tenant/release/:ticketId', async (req, res) => {
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  const ticketId = String(req.params.ticketId || '').trim();
  try {
    const { resource: ticket } = await tokensContainer.item(ticketId, tenant).read();
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    ticket.status = 'COMPLETED';
    ticket.completed_at = new Date().toISOString();
    ticket.ttl = 30;
    await tokensContainer.items.upsert(ticket);
    logEvent({ event: 'ticket_released', tenant, ticket_id: ticketId });
    return res.json({ status: 'COMPLETED', ticket_id: ticketId });
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: 'Ticket not found.' });
    return res.status(500).json({ error: 'Failed to release ticket.' });
  }
});

// Stateless 0-RU HMAC validation endpoint
app.post('/v1/:tenant/validate', (req, res) => {
  const tenant = String(req.params.tenant || '').trim().toLowerCase();
  const token = req.body?.admission_token || req.header('x-admission-token') || '';
  const result = verifyAdmissionToken(token, tenant);
  if (!result.valid) return res.status(401).json(result);
  return res.json(result);
});

app.listen(PORT, () => {
  logEvent({ event: 'startup', port: Number(PORT) });
});
