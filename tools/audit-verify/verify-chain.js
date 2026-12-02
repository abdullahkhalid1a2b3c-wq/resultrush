const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
const { CosmosClient } = require('@azure/cosmos');
const { generateAuditHash } = require('./audit-lib');

const args = process.argv.slice(2);
const TENANT = args.find(a => a.startsWith('--tenant='))?.split('=')[1] || 'bise-demo';
const TAMPER_DEMO = args.includes('--tamper-demo');

async function run() {
  const client = new CosmosClient({
    endpoint: process.env.COSMOS_ENDPOINT,
    key: process.env.COSMOS_KEY
  });
  const container = client.database(process.env.COSMOS_DATABASE || 'resultrush').container('audit');

  const { resources: entries } = await container.items
    .query({
      query: 'SELECT * FROM c WHERE c.tenant_id = @tenant ORDER BY c.seq ASC',
      parameters: [{ name: '@tenant', value: TENANT }]
    })
    .fetchAll();

  console.log('Verifying Audit Chain...');
  let prevHash = 'GENESIS';
  let broken = false;

  for (const entry of entries) {
    const computed = generateAuditHash(entry);
    if (entry.prev_hash !== prevHash || entry.hash !== computed) {
      console.error(`FAILURE at seq ${entry.seq}!`);
      broken = true;
      break;
    }
    prevHash = entry.hash;
  }

  if (!broken) {
    console.log('PASS: Chain is intact.');
  }

  if (TAMPER_DEMO && entries.length > 0) {
    console.log('\n--- Tamper Demo Starting ---');
    const target = entries[0];
    const originalAction = target.action;

    console.log(`Corrupting seq ${target.seq}...`);
    target.action = 'TAMPERED';
    await container.item(target.id, target.tenant_id).replace(target);

    // Verify again
    const { resources: reEntries } = await container.items
      .query({
        query: 'SELECT * FROM c WHERE c.tenant_id = @tenant ORDER BY c.seq ASC',
        parameters: [{ name: '@tenant', value: TENANT }]
      })
      .fetchAll();

    let broken2 = false;
    for (const entry of reEntries) {
        if (entry.hash !== generateAuditHash(entry)) {
            console.log(`Detection Successful! Break at seq ${entry.seq}`);
            broken2 = true;
            break;
        }
    }

    console.log('Restoring...');
    target.action = originalAction;
    await container.item(target.id, target.tenant_id).replace(target);
    console.log('--- Restoration Complete ---');
  }
}

run().catch(console.error);
