require('dotenv').config();
const http = require('http');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const { pool, initDB } = require('./db');

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'change_this_secret_in_coolify';
const FRONTEND_URL = process.env.FRONTEND_URL || '*';

const corsOptions = {
  origin: FRONTEND_URL === '*' ? '*' : FRONTEND_URL.split(',').map(u => u.trim()),
  methods: ['GET', 'POST'],
};

app.use(cors(corsOptions));
app.use(express.json());

const io = new Server(server, {
  cors: corsOptions,
});

// Health Check Route
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'UNENDLESS Backend API' });
});

// JWT Middleware
function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Login required' });

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

async function getTop20Leaderboard() {
  const { rows } = await pool.query(`
    SELECT id, name, high_score, high_score_at, last_active_at
    FROM users
    WHERE high_score > 0
    ORDER BY high_score DESC, high_score_at ASC
    LIMIT 20
  `);
  return rows;
}

/* ==================== AUTH ROUTES ==================== */

app.post('/api/register', async (req, res) => {
  try {
    const name = (req.body.name || '').trim();
    const email = (req.body.email || '').trim().toLowerCase();
    const password = req.body.password || '';

    if (name.length < 2 || name.length > 24) {
      return res.status(400).json({ error: 'Name must be 2–24 characters' });
    }
    if (!email.includes('@')) {
      return res.status(400).json({ error: 'Valid email is required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const exists = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (exists.rows.length > 0) {
      return res.status(409).json({ error: 'Email already registered. Please login.' });
    }

    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (name, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, name, email, high_score, high_score_at, last_active_at`,
      [name, email, hash]
    );

    const user = rows[0];
    const token = jwt.sign({ id: user.id, name: user.name, email: user.email }, JWT_SECRET, {
      expiresIn: '14d',
    });

    res.status(201).json({ token, user });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const email = (req.body.email || '').trim().toLowerCase();
    const password = req.body.password || '';

    const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const user = rows[0];
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    await pool.query('UPDATE users SET last_active_at = NOW() WHERE id = $1', [user.id]);

    const token = jwt.sign({ id: user.id, name: user.name, email: user.email }, JWT_SECRET, {
      expiresIn: '14d',
    });

    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        high_score: user.high_score,
        high_score_at: user.high_score_at,
        last_active_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/me', authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE users SET last_active_at = NOW()
       WHERE id = $1
       RETURNING id, name, email, high_score, high_score_at, last_active_at`,
      [req.user.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'User not found' });
    res.json({ user: rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/* ==================== LEADERBOARD & SCORE ROUTES ==================== */

app.get('/api/leaderboard', async (req, res) => {
  try {
    const leaderboard = await getTop20Leaderboard();
    res.json({ leaderboard });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/score', authMiddleware, async (req, res) => {
  try {
    const score = Math.floor(Number(req.body.score));
    if (!Number.isFinite(score) || score < 0 || score > 200000) {
      return res.status(400).json({ error: 'Invalid score' });
    }

    const { rows } = await pool.query(
      `UPDATE users
       SET
         high_score_at = CASE WHEN $1 > high_score THEN NOW() ELSE high_score_at END,
         high_score = GREATEST(high_score, $1),
         last_active_at = NOW()
       WHERE id = $2
       RETURNING id, name, high_score, high_score_at, last_active_at`,
      [score, req.user.id]
    );

    const updatedUser = rows[0];
    const leaderboard = await getTop20Leaderboard();
    io.emit('leaderboard:update', leaderboard);

    res.json({ user: updatedUser, leaderboard });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/* ==================== CHAT ROUTE & SOCKET.IO ==================== */

app.get('/api/chat', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, user_id, user_name, message, created_at
      FROM chat_messages
      ORDER BY created_at DESC
      LIMIT 60
    `);
    res.json({ messages: rows.reverse() });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

let onlineCount = 0;

io.on('connection', (socket) => {
  onlineCount++;
  io.emit('online:count', onlineCount);

  socket.on('chat:send', async ({ token, message }) => {
    try {
      if (!token || !message) return;
      const decoded = jwt.verify(token, JWT_SECRET);
      const cleanMsg = String(message).trim().slice(0, 260);
      if (!cleanMsg) return;

      const { rows } = await pool.query(
        `INSERT INTO chat_messages (user_id, user_name, message)
         VALUES ($1, $2, $3)
         RETURNING id, user_id, user_name, message, created_at`,
        [decoded.id, decoded.name, cleanMsg]
      );

      await pool.query('UPDATE users SET last_active_at = NOW() WHERE id = $1', [decoded.id]);
      io.emit('chat:new', rows[0]);
    } catch {
      socket.emit('chat:error', 'Please login again to chat.');
    }
  });

  socket.on('disconnect', () => {
    onlineCount = Math.max(0, onlineCount - 1);
    io.emit('online:count', onlineCount);
  });
});

initDB()
  .then(() => {
    server.listen(PORT, () => console.log(`🚀 UNENDLESS Backend running on port ${PORT}`));
  })
  .catch((err) => {
    console.error('❌ Database init failed:', err);
    process.exit(1);
  });