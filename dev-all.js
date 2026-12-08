/**
 * dev-all.js - Root runner for 8GB RAM local optimization
 * Spawns all 3 Node microservices + serves frontend on 3000
 */
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');
const fs = require('fs');

const services = [
  { name: 'waiting-room', dir: 'waiting-room-service', port: 3001 },
  { name: 'lookup-service', dir: 'lookup-service', port: 3002 },
  { name: 'publish-service', dir: 'publish-service', port: 3003 }
];

console.log('🚀 Starting ResultRush Phase 4 Microservices (8GB RAM Optimized)...');

// 1. Spawn Microservices
services.forEach(s => {
  const child = spawn('node', ['server.js'], {
    cwd: path.resolve(__dirname, s.dir),
    stdio: 'inherit',
    env: { ...process.env, PORT: s.port }
  });

  child.on('error', (err) => {
    console.error(`Failed to start ${s.name}:`, err);
  });

  console.log(`✅ Started ${s.name} on port ${s.port}`);
});

// 2. Serve Minimal Frontend (Port 3000)
const frontendFile = path.resolve(__dirname, 'frontend', 'index.html');
const server = http.createServer((req, res) => {
  fs.readFile(frontendFile, (err, content) => {
    if (err) {
      res.writeHead(500);
      res.end('Error loading index.html');
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(content);
    }
  });
});

server.listen(3000, () => {
  console.log('🌍 Frontend UI live at http://localhost:3000');
});

process.on('SIGINT', () => {
  console.log('\n🛑 Shutting down...');
  process.exit();
});
