const crypto = require('crypto');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const jwt = require('jsonwebtoken');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '16kb' }));

const PORT = process.env.WAITING_PORT || process.env.PORT || 3001;
const SERVICE_VERSION = process.env.SERVICE_VERSION || 'v1';
const ADMISSION_SECRET = process.env.ADMISSION_SECRET || 'resultrush-super-secret-jwt-key-2026';
const ADMISSION_RATE_PER_SEC = parseInt(process.env.ADMISSION_RATE_PER_SEC || '25', 10);
const TICKET_TTL_MS = 10 * 60 * 1000; // 10 minutes

const instance = process.env.HOSTNAME || 'local';

// In-memory queue storage
const queue = new Map(); // ticketId -> { ticketId, rollNo, position, queuedAt }
let servingUpTo = 0;
let totalIssued = 0;
let positionCounter = 0;

function logEvent(payload) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: 'waiting-room-service', version: SERVICE_VERSION, instance, ...payload }));
}

function generateTicketId() {
  return `tk-${crypto.randomUUID()}`;
}

function generateAdmissionPass(ticketId, rollNo) {
  return jwt.sign({ ticketId, rollNo }, ADMISSION_SECRET, { expiresIn: '60s' });
}

// Background ticker - advances servingUpTo every second
setInterval(() => {
  const oldServingUpTo = servingUpTo;
  servingUpTo += ADMISSION_RATE_PER_SEC;
  if (servingUpTo !== oldServingUpTo) {
    logEvent({ event: 'serving_advanced', from: oldServingUpTo, to: servingUpTo, ratePerSec: ADMISSION_RATE_PER_SEC });
  }
}, 1000);

// Cleanup old tickets every 30 seconds
setInterval(() => {
  const now = Date.now();
  let cleaned = 0;
  for (const [ticketId, ticket] of queue.entries()) {
    if (now - ticket.queuedAt > TICKET_TTL_MS) {
      queue.delete(ticketId);
      cleaned++;
    }
  }
  if (cleaned > 0) {
    logEvent({ event: 'cleanup', removed: cleaned, remaining: queue.size });
  }
}, 30000);

app.get('/health', (_req, res) => {
  const activeInQueue = Array.from(queue.values()).filter(t => t.position > servingUpTo).length;
  res.json({
    service: 'waiting-room-service',
    status: 'UP',
    instance,
    totalIssued,
    servingUpTo,
    activeInQueue,
    ratePerSec: ADMISSION_RATE_PER_SEC
  });
});

app.post('/queue/join', (req, res) => {
  const { rollNo } = req.body || {};

  if (!rollNo || typeof rollNo !== 'string' || !rollNo.trim()) {
    return res.status(400).json({ error: 'rollNo is required' });
  }

  positionCounter++;
  const ticketId = generateTicketId();
  const position = positionCounter;

  const ticket = {
    ticketId,
    rollNo: rollNo.trim(),
    position,
    queuedAt: Date.now()
  };

  queue.set(ticketId, ticket);
  totalIssued++;

  const ahead = Math.max(0, position - servingUpTo - 1);
  const estimatedWaitSec = Math.ceil(ahead / ADMISSION_RATE_PER_SEC);

  logEvent({ event: 'queue_join', ticketId, rollNo: ticket.rollNo, position, ahead, estimatedWaitSec });

  return res.status(202).json({
    ticketId,
    position,
    ahead,
    estimatedWaitSec
  });
});

app.get('/queue/status/:ticketId', (req, res) => {
  const { ticketId } = req.params;

  const ticket = queue.get(ticketId);

  if (!ticket) {
    return res.status(404).json({ error: 'Ticket not found or expired' });
  }

  if (ticket.position <= servingUpTo) {
    // Admit the student
    const admissionPass = generateAdmissionPass(ticketId, ticket.rollNo);
    queue.delete(ticketId);

    logEvent({ event: 'admitted', ticketId, rollNo: ticket.rollNo, position: ticket.position });

    return res.json({
      status: 'ADMITTED',
      admissionPass,
      expiresInSec: 60
    });
  }

  const ahead = Math.max(0, ticket.position - servingUpTo - 1);
  const estimatedWaitSec = Math.ceil(ahead / ADMISSION_RATE_PER_SEC);

  return res.json({
    status: 'WAITING',
    position: ticket.position,
    ahead,
    estimatedWaitSec
  });
});

app.listen(PORT, () => {
  logEvent({ event: 'startup', port: Number(PORT) });
});