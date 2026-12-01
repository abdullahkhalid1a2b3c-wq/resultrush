const crypto = require('crypto');

function sha256(value) {
  return crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex');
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

module.exports = { generateAuditHash };
