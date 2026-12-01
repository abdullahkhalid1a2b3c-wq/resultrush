const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CosmosClient } = require('@azure/cosmos');
require('dotenv').config();

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
};

const COUNT = parseInt(getArg('--count', '2000'), 10);
const TENANT_ID = getArg('--tenant', 'bise-demo');
const EXAM = getArg('--exam', 'SSC-2026');
const CSV_ONLY = args.includes('--csv-only');
const CONCURRENCY = parseInt(getArg('--concurrency', '15'), 10);

const FIRST_NAMES = [
  'Ayesha', 'Muhammad', 'Fatima', 'Ali', 'Zainab', 'Hamza', 'Hira', 'Usman',
  'Bilal', 'Sana', 'Omar', 'Amna', 'Hassan', 'Maryam', 'Saad', 'Noor'
];
const LAST_NAMES = [
  'Khan', 'Ahmed', 'Malik', 'Hussain', 'Raza', 'Tariq', 'Siddiqui', 'Javed',
  'Chaudhry', 'Butt', 'Sheikh', 'Farooq', 'Iqbal', 'Qureshi', 'Aslam', 'Nadeem'
];
const SUBJECTS = [
  { name: 'English', max: 150 },
  { name: 'Urdu', max: 150 },
  { name: 'Mathematics', max: 150 },
  { name: 'Physics', max: 150 },
  { name: 'Chemistry', max: 150 },
  { name: 'Computer Science', max: 150 },
  { name: 'Islamiat & Pak Studies', max: 200 }
];

function sha256(value) {
  return crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex');
}

function deterministicRand(seed) {
  const x = Math.sin(seed + 1) * 10000;
  return x - Math.floor(x);
}

function gradeFor(pct) {
  if (pct >= 80) return 'A+';
  if (pct >= 70) return 'A';
  if (pct >= 60) return 'B';
  if (pct >= 50) return 'C';
  if (pct >= 40) return 'D';
  return 'F';
}

function generateCandidate(index) {
  const rollNo = String(100001 + index);
  const r1 = deterministicRand(index * 7 + 1);
  const r2 = deterministicRand(index * 13 + 3);
  const r3 = deterministicRand(index * 19 + 5);

  const name = `${FIRST_NAMES[Math.floor(r1 * FIRST_NAMES.length)]} ${LAST_NAMES[Math.floor(r2 * LAST_NAMES.length)]}`;
  const fatherName = `${FIRST_NAMES[Math.floor(r3 * FIRST_NAMES.length)]} ${LAST_NAMES[Math.floor(r2 * LAST_NAMES.length)]}`;

  const year = 2008 + (index % 3);
  const month = String(1 + (index % 12)).padStart(2, '0');
  const day = String(1 + (index % 28)).padStart(2, '0');
  const dobPlain = `${year}-${month}-${day}`;
  const cnicSuffixPlain = String(1000 + (index % 9000));

  let total = 0;
  let maxTotal = 0;
  let failedAny = false;

  const subjectMarks = SUBJECTS.map((subj, sIdx) => {
    const scoreRatio = 0.30 + deterministicRand(index * 31 + sIdx * 11) * 0.68;
    const obtained = Math.min(subj.max, Math.round(subj.max * scoreRatio));
    total += obtained;
    maxTotal += subj.max;
    if (obtained / subj.max < 0.33) failedAny = true;
    return { subject: subj.name, obtained, max: subj.max };
  });

  const pct = (total / maxTotal) * 100;
  const status = failedAny ? 'FAIL' : 'PASS';
  const grade = status === 'FAIL' ? 'F' : gradeFor(pct);
  const verifyCode = `RR-${TENANT_ID.toUpperCase()}-${rollNo}-V1`;

  const canonicalPayload = JSON.stringify({
    t: TENANT_ID,
    roll: rollNo,
    exam: EXAM,
    status,
    total,
    ver: 1
  });
  const recordHash = `sha256:${sha256(canonicalPayload)}`;

  return {
    plain: { roll_no: rollNo, dob: dobPlain, cnic_suffix: cnicSuffixPlain },
    doc: {
      id: rollNo,
      tenant_id: TENANT_ID,
      roll_no: rollNo,
      name,
      father_name: fatherName,
      exam: EXAM,
      subjects: subjectMarks,
      total,
      max_total: maxTotal,
      percentage: Number(pct.toFixed(2)),
      grade,
      status,
      version: 1,
      verify_code: verifyCode,
      hash: recordHash,
      dob_hash: sha256(dobPlain),
      cnic_suffix_hash: sha256(cnicSuffixPlain),
      published: true,
      published_at: new Date().toISOString()
    }
  };
}

async function run() {
  const outDir = path.join(__dirname, 'output');
  fs.mkdirSync(outDir, { recursive: true });

  const sampleCreds = [];
  for (let i = 0; i < Math.min(10, COUNT); i++) {
    const { plain, doc } = generateCandidate(i);
    sampleCreds.push({ ...plain, name: doc.name, total: doc.total, status: doc.status, verify_code: doc.verify_code });
  }
  fs.writeFileSync(path.join(outDir, 'sample-credentials.json'), JSON.stringify(sampleCreds, null, 2));

  if (CSV_ONLY) {
    const csvPath = path.join(outDir, `${TENANT_ID}-${COUNT}.csv`);
    const stream = fs.createWriteStream(csvPath);
    stream.write('roll_no,name,father_name,exam,total,max_total,grade,status,dob_hash,cnic_suffix_hash,hash\n');
    for (let i = 0; i < COUNT; i++) {
      const { doc } = generateCandidate(i);
      stream.write(`${doc.roll_no},"${doc.name}","${doc.father_name}",${doc.exam},${doc.total},${doc.max_total},${doc.grade},${doc.status},${doc.dob_hash},${doc.cnic_suffix_hash},${doc.hash}\n`);
    }
    stream.end();
    console.log(`Generated ${COUNT} synthetic rows locally at ${csvPath}`);
    return;
  }

  if (!process.env.COSMOS_ENDPOINT || !process.env.COSMOS_KEY) {
    throw new Error('Missing COSMOS_ENDPOINT or COSMOS_KEY in tools/seed/.env');
  }

  const client = new CosmosClient({
    endpoint: process.env.COSMOS_ENDPOINT,
    key: process.env.COSMOS_KEY
  });
  const container = client.database(process.env.COSMOS_DATABASE || 'resultrush').container('results');

  console.log(`Seeding ${COUNT} synthetic candidates into tenant="${TENANT_ID}" (concurrency=${CONCURRENCY})...`);
  const start = Date.now();
  let inserted = 0;
  let totalRU = 0;

  async function upsertWithRetry(doc, attempt = 1) {
    try {
      const { requestCharge } = await container.items.upsert(doc);
      totalRU += requestCharge || 0;
    } catch (err) {
      if (err.code === 429 && attempt <= 8) {
        const waitMs = err.retryAfterInMs || (attempt * 250);
        await new Promise((r) => setTimeout(r, waitMs));
        return upsertWithRetry(doc, attempt + 1);
      }
      throw err;
    }
  }

  for (let i = 0; i < COUNT; i += CONCURRENCY) {
    const batch = [];
    for (let j = i; j < Math.min(i + CONCURRENCY, COUNT); j++) {
      batch.push(upsertWithRetry(generateCandidate(j).doc));
    }
    await Promise.all(batch);
    inserted += batch.length;
    if (inserted % 500 === 0 || inserted === COUNT) {
      const elapsed = ((Date.now() - start) / 1000).toFixed(1);
      console.log(`  Progress: ${inserted}/${COUNT} rows (${elapsed}s, ${totalRU.toFixed(0)} RUs)`);
    }
  }

  console.log(`Done! Sample test logins saved to tools/seed/output/sample-credentials.json`);
}

run().catch((err) => {
  console.error('Seed failed:', err.message);
  process.exit(1);
});
