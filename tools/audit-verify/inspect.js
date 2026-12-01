require('dotenv').config({ path: '../.env' });
const { CosmosClient } = require('@azure/cosmos');
const client = new CosmosClient({ endpoint: process.env.COSMOS_ENDPOINT, key: process.env.COSMOS_KEY });
const container = client.database(process.env.COSMOS_DATABASE || 'resultrush').container('audit');

container.items.query({ query: 'SELECT * FROM c WHERE c.tenant_id = @t', parameters: [{ name: '@t', value: 'bise-demo' }] }).fetchAll()
  .then(r => console.log(JSON.stringify(r.resources, null, 2)))
  .catch(e => console.error(e));
