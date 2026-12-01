require('dotenv').config({ path: '../.env' });
const { CosmosClient } = require('@azure/cosmos');
const http = require('http');
require('dotenv').config({ path: '../.env' });

const client = new CosmosClient({ endpoint: process.env.COSMOS_ENDPOINT, key: process.env.COSMOS_KEY });
const container = client.database(process.env.COSMOS_DATABASE || 'resultrush').container('results');

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(JSON.parse(data)));
    }).on('error', reject);
  });
}

async function run() {
  const url = 'http://localhost:3002/v1/bise-demo/verify/RR-BISE-DEMO-100003-V1';

  console.log('Step A: Fetching initial valid state...');
  const res1 = await fetchUrl(url);
  console.log('Result 1:', res1.verdict);

  console.log('Step B: Temporarily altering total on roll 100003...');
  const { resource: original } = await container.item('100003', 'bise-demo').read();
  const tampered = { ...original, total: original.total + 10 };
  await container.item('100003', 'bise-demo').replace(tampered);

  console.log('Step C: Verifying tampered record...');
  const res2 = await fetchUrl(url);
  console.log('Result 2:', res2.verdict);

  console.log('Step D: Restoring original total...');
  await container.item('100003', 'bise-demo').replace(original);

  console.log('Step E: Verifying restored record...');
  const res3 = await fetchUrl(url);
  console.log('Result 3:', res3.verdict);
}

run().catch(console.error);
