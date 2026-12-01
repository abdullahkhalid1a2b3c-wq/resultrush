const crypto = require('crypto');
const { CosmosClient } = require('@azure/cosmos');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: '../.env' });

const args = process.argv.slice(2);
const getArg = (flag) => {
  const idx = args.indexOf(flag);
  return idx !== -1 ? args[idx + 1] : null;
};

const TENANT = getArg('--tenant');
const ROLL = getArg('--roll');
const SUBJECT = getArg('--subject');
const MARKS = parseInt(getArg('--marks'), 10);
const MAKER = getArg('--maker');
const CHECKER = getArg('--checker');

if (MAKER === CHECKER) {
    console.error('Error: Maker and checker cannot be the same.');
    process.exit(1);
}

async function run() {
  const client = new CosmosClient({
    endpoint: process.env.COSMOS_ENDPOINT,
    key: process.env.COSMOS_KEY
  });
  const db = client.database(process.env.COSMOS_DATABASE || 'resultrush');
  const results = db.container('results');
  const audit = db.container('audit');

  // Read v1
  const { resource: v1 } = await results.item(ROLL, TENANT).read();
  if (!v1) { console.error('Record not found.'); process.exit(1); }

  // Archive v1
  v1.id = `${ROLL}-v1`;
  v1.doc_type = 'version_archive';
  v1.superseded_by = 2;
  await results.items.upsert(v1);

  // Update record (v2)
  const v2 = { ...v1, id: ROLL, version: 2 };
  v2.subjects = v2.subjects.map(s => s.subject === SUBJECT ? { ...s, obtained: MARKS } : s);
  v2.total = v2.subjects.reduce((sum, s) => sum + s.obtained, 0);
  v2.percentage = Number((v2.total / v2.max_total) * 100).toFixed(2);
  v2.verify_code = `RR-${TENANT.toUpperCase()}-${ROLL}-V2`;

  // Canonical hash
  const payload = JSON.stringify({
    t: v2.tenant_id,
    roll: v2.roll_no,
    exam: v2.exam,
    status: v2.status,
    total: v2.total,
    ver: 2
  });
  v2.hash = `sha256:${crypto.createHash('sha256').update(String(payload).trim().toLowerCase()).digest('hex')}`;

  // Re-sign (simulated using file read for simplicity, normally should call a key service)
  const privKey = fs.readFileSync(path.join(__dirname, '../../keys/bise-demo-private.pem'), 'utf8');
  v2.signature = crypto.sign(null, Buffer.from(v2.hash.split(':')[1]), privKey).toString('base64');

  await results.item(ROLL, TENANT).replace(v2);

  // Audit
  const { resources: lastAudit } = await audit.items.query({
      query: 'SELECT TOP 1 * FROM c WHERE c.tenant_id = @tenant ORDER BY c.seq DESC',
      parameters: [{ name: '@tenant', value: TENANT }]
  }).fetchAll();

  const seq = (lastAudit[0]?.seq || 0) + 1;
  const auditEntry = {
      id: `seq-${String(seq).padStart(6, '0')}`,
      tenant_id: TENANT,
      seq,
      actor: MAKER,
      action: 'RESULT_CORRECTED',
      object: ROLL,
      ts: new Date().toISOString(),
      prev_hash: lastAudit[0]?.hash || 'GENESIS'
  };
  auditEntry.hash = 'sha256:' + crypto.createHash('sha256').update(JSON.stringify({
      tenant_id: auditEntry.tenant_id, seq: auditEntry.seq, actor: auditEntry.actor,
      action: auditEntry.action, object: auditEntry.object, ts: auditEntry.ts, prev_hash: auditEntry.prev_hash
  })).digest('hex');
  await audit.items.upsert(auditEntry);

  console.log('Correction complete. Version: 2');
}
run().catch(console.error);
