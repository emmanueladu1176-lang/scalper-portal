const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Starter access code (replace with a database in production)
const accessCodes = new Map([
  ['MATRIX-7788', { allowedAccount: null, active: true, expiresAt: Date.now() + 30 * 86400000 }]
]);

// Active MT5 terminals keyed by `${accountNumber}:${server}`
const connectedTerminals = new Map();

// Active user sessions keyed by bearer token
const sessions = new Map();

function getSessionTerminal(req) {
  const token = req.headers.authorization?.replace('Bearer ', '').trim();
  const session = sessions.get(token);
  if (!session) return null;
  const terminal = connectedTerminals.get(session.terminalKey);
  if (!terminal || Date.now() - terminal.lastSeen > 15000) return { offline: true };
  return { terminalKey: session.terminalKey, terminal };
}

// 1. SIGN IN FROM PORTAL
app.post('/api/auth/connect', (req, res) => {
  const { accountNumber, server, accessCode } = req.body;
  if (!accountNumber || !server || !accessCode) {
    return res.status(400).json({ error: 'All fields are required.' });
  }

  const record = accessCodes.get(String(accessCode).trim());
  if (!record || !record.active || Date.now() > record.expiresAt) {
    return res.status(401).json({ error: 'Invalid or expired access code.' });
  }

  if (record.allowedAccount && record.allowedAccount !== String(accountNumber).trim()) {
    return res.status(403).json({ error: 'Access code is not authorized for this account.' });
  }

  const terminalKey = `${String(accountNumber).trim()}:${String(server).trim()}`;
  const terminal = connectedTerminals.get(terminalKey);

  if (!terminal || Date.now() - terminal.lastSeen > 15000) {
    return res.status(503).json({
      error: 'Trading engine is temporarily unavailable. Load failed'
    });
  }

  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { terminalKey, createdAt: Date.now() });

  return res.json({
    token,
    status: 'connected',
    accountNumber: String(accountNumber).trim(),
    server: String(server).trim(),
    telemetry: terminal.telemetry,
    controls: {
      runBot: terminal.desiredState,
      lotSize: terminal.lotSize
    }
  });
});

// 2. MT5 EA HEARTBEAT & COMMAND SYNC
app.post('/api/mt5/heartbeat', (req, res) => {
  const { accountNumber, server, balance, equity, openPositions, botRunning } = req.body;
  if (!accountNumber || !server) {
    return res.status(400).json({ error: 'Missing accountNumber or server' });
  }

  const terminalKey = `${String(accountNumber).trim()}:${String(server).trim()}`;
  const existing = connectedTerminals.get(terminalKey);

  const desiredState = existing ? existing.desiredState : true;
  const lotSize = existing ? existing.lotSize : 0.01;

  connectedTerminals.set(terminalKey, {
    lastSeen: Date.now(),
    desiredState,
    lotSize,
    telemetry: {
      balance: Number(balance ?? 0),
      equity: Number(equity ?? 0),
      openPositions: Number(openPositions ?? 0),
      botRunning: Boolean(botRunning),
      updatedAt: new Date().toISOString()
    }
  });

  return res.json({
    ok: true,
    runBot: desiredState,
    lotSize
  });
});

// 3. LIVE TELEMETRY FOR 02 ANALYZE
app.get('/api/telemetry', (req, res) => {
  const ctx = getSessionTerminal(req);
  if (!ctx) return res.status(401).json({ error: 'Session expired. Please sign in again.' });
  if (ctx.offline) {
    return res.status(503).json({ error: 'Trading engine is temporarily unavailable. Load failed' });
  }

  const [accountNumber, server] = ctx.terminalKey.split(':');
  return res.json({
    online: true,
    accountNumber,
    server,
    telemetry: ctx.terminal.telemetry,
    controls: {
      runBot: ctx.terminal.desiredState,
      lotSize: ctx.terminal.lotSize
    }
  });
});

// 4. TOGGLE BOT ON/OFF FROM 03 EXECUTE
app.post('/api/bot/toggle', (req, res) => {
  const ctx = getSessionTerminal(req);
  if (!ctx) return res.status(401).json({ error: 'Unauthorized' });
  if (ctx.offline) return res.status(503).json({ error: 'Trading engine offline' });

  ctx.terminal.desiredState = Boolean(req.body.runBot);
  return res.json({ ok: true, runBot: ctx.terminal.desiredState });
});

// 5. UPDATE LOT SIZE FROM 03 EXECUTE
app.post('/api/bot/config', (req, res) => {
  const ctx = getSessionTerminal(req);
  if (!ctx) return res.status(401).json({ error: 'Unauthorized' });
  if (ctx.offline) return res.status(503).json({ error: 'Trading engine offline' });

  const lot = Number(req.body.lotSize);
  if (!Number.isFinite(lot) || lot < 0.01 || lot > 50) {
    return res.status(400).json({ error: 'Lot size must be between 0.01 and 50.00' });
  }

  ctx.terminal.lotSize = Number(lot.toFixed(2));
  return res.json({ ok: true, lotSize: ctx.terminal.lotSize });
});

// 6. ADMIN CREATE ACCESS CODE
app.post('/api/admin/create-code', (req, res) => {
  const { adminSecret, allowedAccount = null, daysValid = 30 } = req.body;
  if (adminSecret !== process.env.ADMIN_SECRET && adminSecret !== 'change-me-admin-key') {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const newCode = 'SCALP-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  accessCodes.set(newCode, {
    allowedAccount: allowedAccount ? String(allowedAccount) : null,
    active: true,
    expiresAt: Date.now() + Number(daysValid) * 86400000
  });

  return res.json({ accessCode: newCode, expiresInDays: Number(daysValid) });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Trading portal backend running on port ${PORT}`));
