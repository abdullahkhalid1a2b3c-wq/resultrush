const express = require('express');
const { CosmosClient } = require('@azure/cosmos');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
app.use((req, res, next) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); if (req.method === 'OPTIONS') return res.sendStatus(204); next(); });
const PORT = process.env.PORT || 3002;

const client = new CosmosClient({ endpoint: process.env.COSMOS_ENDPOINT, key: process.env.COSMOS_KEY });
const db = client.database(process.env.COSMOS_DATABASE || 'resultrush');
const resultsContainer = db.container('results');
const batchesContainer = db.container('batches');

function sha256(value) { return crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex'); }

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'verify-service', version: 'v1' }));

app.get('/v1/:tenant/public-key', async (req, res) => {
    const { resource: batch } = await batchesContainer.item('batch-ssc-2026-v1', req.params.tenant).read();
    if (!batch) return res.status(404).send('Not found');
    res.send(batch.public_key_pem);
});

app.get('/v1/:tenant/verify/:code', async (req, res) => {
    const { tenant, code } = req.params;
    const { resources: [record] } = await resultsContainer.items
        .query({ query: 'SELECT * FROM c WHERE c.tenant_id = @t AND c.verify_code = @c', parameters: [{name:'@t', value: tenant}, {name:'@c', value: code}] })
        .fetchAll();

    if (!record) return res.status(404).json({ valid: false, verdict: 'NOT_FOUND' });

    // Hash verify
    const hashContent = JSON.stringify({ t: record.tenant_id, roll: record.roll_no, exam: record.exam, status: record.status, total: record.total, ver: record.version });
    if (record.hash !== `sha256:${sha256(hashContent)}`) {
        return res.json({ valid: false, verdict: 'TAMPERED', reason: 'Record hash mismatch' });
    }

    // Signature verify
    const { resource: batch } = await batchesContainer.item(record.batch_id, tenant).read();
    if (!batch) return res.json({ valid: false, verdict: 'TAMPERED', reason: 'Digital signature invalid' });

    const isValid = crypto.verify(null, Buffer.from(record.hash.split(':')[1]), batch.public_key_pem, Buffer.from(record.signature, 'base64'));
    if (!isValid) return res.json({ valid: false, verdict: 'TAMPERED', reason: 'Digital signature invalid' });

    // Latest version check
    const { resource: latest } = await resultsContainer.item(record.roll_no, tenant).read();
    if (latest.version > record.version) {
        return res.json({ valid: false, verdict: 'SUPERSEDED', verified_version: record.version, current_version: latest.version, current_verify_code: latest.verify_code, current_status: latest.status, current_total: latest.total });
    }

    res.json({ valid: true, verdict: 'VALID', tenant_id: record.tenant_id, roll_no: record.roll_no, name: record.name, exam: record.exam, total: record.total, grade: record.grade, status: record.status, version: record.version, verify_code: record.verify_code, hash: record.hash, batch_id: record.batch_id, signature_verified: true, published_at: record.published_at });
});

app.listen(PORT, () => console.log(`Verify service running on ${PORT}`));

