require('dotenv').config({ path: '../.env' });
const crypto = require('crypto');
const { CosmosClient } = require('@azure/cosmos');
const client = new CosmosClient({ endpoint: process.env.COSMOS_ENDPOINT, key: process.env.COSMOS_KEY });
const container = client.database(process.env.COSMOS_DATABASE || 'resultrush').container('audit');

function sha256(value) { return crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex'); }

container.items.query({ query: 'SELECT * FROM c WHERE c.tenant_id = @t AND c.seq = 2', parameters: [{ name: '@t', value: 'bise-demo' }] }).fetchAll()
  .then(r => {
    const entry = r.resources[0];
    const payload = JSON.stringify({ tenant_id: entry.tenant_id, seq: entry.seq, actor: entry.actor, action: entry.action, object: entry.object, ts: entry.ts, prev_hash: entry.prev_hash });
    entry.hash = 'sha256:' + sha256(payload);
    return container.item(entry.id, entry.tenant_id).replace(entry);
  })
  .then(() => console.log('Fixed seq 2 hash'))
  .catch(e => console.error(e));
