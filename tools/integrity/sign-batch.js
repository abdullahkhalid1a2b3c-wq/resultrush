require('dotenv').config({ path: '../.env' });
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CosmosClient } = require('@azure/cosmos');

// ... rest of file (rest of content copied from previous write)
const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
};

const TENANT_ID = getArg('--tenant', 'bise-demo');
const LIMIT = parseInt(getArg('--limit', '50'), 10);
const KEY_DIR = path.join(__dirname, '../../keys');
const PRIVATE_KEY_PATH = path.join(KEY_DIR, 'bise-demo-private.pem');
const PUBLIC_KEY_PATH = path.join(KEY_DIR, 'bise-demo-public.pem');

async function getOrGenerateKeys() {
  if (!fs.existsSync(KEY_DIR)) fs.mkdirSync(KEY_DIR, { recursive: true });
  if (fs.existsSync(PRIVATE_KEY_PATH) && fs.existsSync(PUBLIC_KEY_PATH)) {
    return {
      privateKey: fs.readFileSync(PRIVATE_KEY_PATH, 'utf8'),
      publicKey: fs.readFileSync(PUBLIC_KEY_PATH, 'utf8')
    };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(PRIVATE_KEY_PATH, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  fs.writeFileSync(PUBLIC_KEY_PATH, publicKey.export({ type: 'spki', format: 'pem' }));
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' })
  };
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex');
}

async function run() {
  const client = new CosmosClient({
    endpoint: process.env.COSMOS_ENDPOINT,
    key: process.env.COSMOS_KEY
  });
  const db = client.database(process.env.COSMOS_DATABASE || 'resultrush');
  const resultsContainer = db.container('results');
  const batchesContainer = db.container('batches');
  const auditContainer = db.container('audit');

  const { privateKey, publicKey } = await getOrGenerateKeys();
  const batchId = `batch-ssc-2026-v1`;

  console.log('Fetching records to sign...');
  const { resources: records } = await resultsContainer.items
    .query({
      query: 'SELECT * FROM c WHERE c.tenant_id = @tenant ORDER BY c.roll_no ASC OFFSET 0 LIMIT @limit',
      parameters: [{ name: '@tenant', value: TENANT_ID }, { name: '@limit', value: LIMIT }]
    })
    .fetchAll();

  let batchHashAccumulator = '';
  for (const record of records) {
    const payload = JSON.stringify({
      t: record.tenant_id,
      roll: record.roll_no,
      exam: record.exam,
      status: record.status,
      total: record.total,
      ver: record.version || 1
    });
    const hash = sha256(payload);
    const signature = crypto.sign(null, Buffer.from(hash), privateKey).toString('base64');

    record.batch_id = batchId;
    record.signature = signature;
    await resultsContainer.item(record.id, record.tenant_id).replace(record);
    batchHashAccumulator += hash;
    console.log(`Signed roll ${record.roll_no}`);
  }

  const batchHash = sha256(batchHashAccumulator);
  const batchSignature = crypto.sign(null, Buffer.from(batchHash), privateKey).toString('base64');

  await batchesContainer.items.upsert({
    id: batchId,
    tenant_id: TENANT_ID,
    exam: 'SSC-2026',
    algorithm: 'Ed25519',
    public_key_pem: publicKey,
    signed_count: records.length,
    batch_hash: batchHash,
    batch_signature: batchSignature,
    signed_at: new Date().toISOString()
  });

  const auditEntry = {
    id: `seq-000001`,
    tenant_id: TENANT_ID,
    seq: 1,
    actor: 'system-signer',
    action: 'BATCH_SIGNED',
    object: batchId,
    ts: new Date().toISOString(),
    prev_hash: 'GENESIS'
  };
  auditEntry.hash = 'sha256:' + sha256(JSON.stringify({
      tenant_id: auditEntry.tenant_id, seq: auditEntry.seq, actor: auditEntry.actor,
      action: auditEntry.action, object: auditEntry.object, ts: auditEntry.ts, prev_hash: auditEntry.prev_hash
  }));
  await auditContainer.items.upsert(auditEntry);

  console.log('Batch signing complete.');
}

run().catch(console.error);
