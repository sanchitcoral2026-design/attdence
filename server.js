require('dotenv').config({ path: require('path').join(__dirname, '.env') });

// Manual .env loader in case dotenv doesn't work
const fs = require('fs');
const path = require('path');
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf8');
  envContent.split('\n').forEach(line => {
    const [key, ...valueParts] = line.split('=');
    const value = valueParts.join('=').trim();
    if (key && key.trim() && !key.startsWith('#')) {
      process.env[key.trim()] = value;
    }
  });
}

console.log('EMAIL_MODE =', process.env.EMAIL_MODE || 'not configured');
console.log('SMTP configuration =', process.env.SMTP_USER && process.env.SMTP_PASS ? 'Loaded' : 'Missing');
const express = require('express');
const cors = require('cors');
const initSqlJs = require('sql.js');
const crypto = require('crypto');
const nodemailer = require('nodemailer');

const app = express();
const dbFilePath = path.join(__dirname, 'coral_marine.db');
let SQLNativeDB = null;
let db = null;
const currentYear = new Date().getFullYear();

const PROBATION_MONTHS = Number(process.env.PROBATION_MONTHS || 6);

function addMonthsISO(dateStr, months) {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return null;
  const out = new Date(d);
  out.setMonth(out.getMonth() + months);
  return out.toISOString().slice(0, 10);
}

function getLeaveEligibility(emp, onDateStr = new Date().toISOString().slice(0, 10)) {
  const joinDate = emp?.join_date || emp?.joinDate || emp?.joining_date || null;
  const eligibleFrom = addMonthsISO(joinDate, PROBATION_MONTHS);
  if (!joinDate || !eligibleFrom) {
    return { probation_months: PROBATION_MONTHS, employment_stage: 'Active', leave_eligible: 1, leave_eligible_from: null, probation_days_remaining: 0 };
  }
  const onDate = new Date(onDateStr);
  const eligibilityDate = new Date(eligibleFrom);
  const diffDays = Math.max(0, Math.ceil((eligibilityDate - onDate) / (1000 * 60 * 60 * 24)));
  return {
    probation_months: PROBATION_MONTHS,
    employment_stage: diffDays > 0 ? 'Probation' : 'Active',
    leave_eligible: diffDays > 0 ? 0 : 1,
    leave_eligible_from: eligibleFrom,
    probation_days_remaining: diffDays
  };
}

function decorateEmployee(emp) {
  if (!emp) return emp;
  return { ...emp, ...getLeaveEligibility(emp) };
}


// ═══════════════════════════════════════════════════════════════════════════
// DAILY DATABASE BACKUP - FREE OFFICE/LAN DEPLOYMENT
// Creates one SQLite backup per day in BACKUP_DIR (default: ./backups).
// The backup is automatic on server start and then checked every hour.
// ═══════════════════════════════════════════════════════════════════════════
const backupDir = process.env.BACKUP_DIR
  ? path.resolve(process.env.BACKUP_DIR)
  : path.join(__dirname, 'backups');

function getBackupStamp(date = new Date()) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function ensureBackupDirectory() {
  fs.mkdirSync(backupDir, { recursive: true });
}

function createDailyBackup(reason = 'manual') {
  ensureBackupDirectory();
  if (!fs.existsSync(dbFilePath)) {
    throw new Error('Database file not found. Backup skipped.');
  }
  const stamp = getBackupStamp();
  const target = path.join(backupDir, `coral_marine_${stamp}.db`);
  if (!fs.existsSync(target)) {
    fs.copyFileSync(dbFilePath, target);
  }
  return { file: target, fileName: path.basename(target), reason, created: true, backupDir };
}

function startDailyBackupScheduler() {
  const run = () => {
    try {
      const result = createDailyBackup('scheduled');
      console.log(`Daily backup ready: ${result.file}`);
    } catch (err) {
      console.error('Daily backup failed:', err.message);
    }
  };
  run();
  // Check hourly. One backup file is created per date, so repeated checks are safe.
  setInterval(run, 60 * 60 * 1000);
}


// Google Form response Sheet used for leave request sync.
// Sheet URL: https://docs.google.com/spreadsheets/d/1RjJERcFkDZAlMWzmvJ9vmOH1qtYfXaVwqfbGfirlqXY/edit?gid=886953498
const GOOGLE_LEAVE_SHEET_ID = process.env.GOOGLE_LEAVE_SHEET_ID || '1RjJERcFkDZAlMWzmvJ9vmOH1qtYfXaVwqfbGfirlqXY';
const GOOGLE_LEAVE_SHEET_GID = process.env.GOOGLE_LEAVE_SHEET_GID || '886953498';

async function fetchText(url) {
  if (typeof fetch === 'function') {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`Google Sheet fetch failed (${res.status}). Make sure the sheet is shared as: Anyone with the link → Viewer.`);
    return await res.text();
  }
  throw new Error('This Node.js version does not include fetch. Please use Node 18+ for Google Sheet sync.');
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (quoted) {
      if (ch === '"' && next === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else {
      if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (ch !== '\r') cell += ch;
    }
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}

function normalKey(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findField(obj, keys) {
  const target = keys.map(normalKey);
  for (const [k, v] of Object.entries(obj)) {
    if (target.includes(normalKey(k))) return String(v || '').trim();
  }
  return '';
}

function parseGoogleDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  // Handles Google Sheet CSV dates such as 6/27/2026, 27/6/2026, or 2026-06-27.
  const first = raw.split(/\s+/)[0];
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(first)) {
    const [y, m, d] = first.split('-').map(Number);
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  const m = first.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (!m) return '';
  let a = Number(m[1]), b = Number(m[2]), y = Number(m[3]);
  if (y < 100) y += 2000;
  let month, day;
  if (a > 12) { day = a; month = b; } else { month = a; day = b; }
  return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function normalizeGoogleLeaveType(value) {
  const v = String(value || '').toLowerCase().replace(/[^a-z]/g, '');
  if (v.includes('emergency') || v === 'el') return 'Emergency Leave';
  if (v.includes('casual') || v === 'cl') return 'Casual Leave';
  if (v.includes('additional')) return 'Additional Leave';
  if (v.includes('comp') || v === 'co') return 'Comp Off';
  if (v.includes('loss') || v.includes('lop') || v.includes('unpaid')) return 'Loss of Pay';
  return 'Casual Leave';
}

function ensureEmployeeFromGoogle(empId, empName, mobile, email) {
  let emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(empId);
  if (emp) {
    // Keep Google Form contact details updated when employees submit later forms.
    try {
      db.prepare(`UPDATE employees SET name = COALESCE(NULLIF(?, ''), name), phone = COALESCE(NULLIF(?, ''), phone), email = COALESCE(NULLIF(?, ''), email), updated_at = datetime('now') WHERE id = ?`)
        .run(empName || '', mobile || '', email || '', empId);
      emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(empId);
    } catch (e) {}
    return { emp, created: false };
  }
  const dept = db.prepare("SELECT id FROM departments WHERE name = 'Operations'").get() || db.prepare('SELECT id FROM departments ORDER BY id LIMIT 1').get();
  const desig = db.prepare("SELECT id FROM designations WHERE title = 'Executive'").get() || db.prepare('SELECT id FROM designations ORDER BY id LIMIT 1').get();
  if (!dept || !desig) throw new Error('Departments/designations are not initialized.');
  db.prepare(`
    INSERT INTO employees (id, name, department_id, designation_id, status, join_date, phone, email, work_schedule)
    VALUES (?, ?, ?, ?, 'Active', NULL, ?, ?, '6day')
  `).run(empId, empName || empId, dept.id, desig.id, mobile || null, email || null);
  db.prepare(`INSERT OR IGNORE INTO leave_balances (emp_id, leave_type, year, allocated, used, available) VALUES (?, 'Casual Leave', ?, 12, 0, 12)`).run(empId, currentYear);
  db.prepare(`INSERT OR IGNORE INTO leave_balances (emp_id, leave_type, year, allocated, used, available) VALUES (?, 'Emergency Leave', ?, 6, 0, 6)`).run(empId, currentYear);
  emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(empId);
  return { emp, created: true };
}

function createDbWrapper(SQLDB) {
  const getLastInsertRowId = () => {
    const result = SQLDB.exec('SELECT last_insert_rowid() AS id');
    if (Array.isArray(result) && result.length && result[0].values && result[0].values.length) {
      return result[0].values[0][0];
    }
    return null;
  };

  const bindParams = (stmt, params) => {
    if (params.length === 1 && Array.isArray(params[0])) params = params[0];
    if (params.length) stmt.bind(params);
  };

  const saveIfModified = () => {
    if (SQLDB.getRowsModified && SQLDB.getRowsModified() > 0) {
      const data = SQLDB.export();
      fs.writeFileSync(dbFilePath, Buffer.from(data));
    }
  };

  return {
    prepare(sql) {
      return {
        run(...params) {
          const stmt = SQLDB.prepare(sql);
          bindParams(stmt, params);
          stmt.step();
          stmt.free();
          const lastInsertRowid = getLastInsertRowId();
          saveIfModified();
          return {
            changes: SQLDB.getRowsModified ? SQLDB.getRowsModified() : 0,
            lastInsertRowid,
          };
        },
        get(...params) {
          const stmt = SQLDB.prepare(sql);
          bindParams(stmt, params);
          const row = stmt.step() ? stmt.getAsObject() : null;
          stmt.free();
          return row;
        },
        all(...params) {
          const stmt = SQLDB.prepare(sql);
          bindParams(stmt, params);
          const rows = [];
          while (stmt.step()) {
            rows.push(stmt.getAsObject());
          }
          stmt.free();
          return rows;
        },
        each(...params) {
          return this.all(...params);
        },
      };
    },
    exec(sql) {
      const result = SQLDB.exec(sql);
      const data = SQLDB.export();
      fs.writeFileSync(dbFilePath, Buffer.from(data));
      return result;
    },
    transaction(fn) {
      const result = fn();
      saveIfModified();
      return result;
    },
  };
}

async function initializeDatabase() {
  const SQL = await initSqlJs({
    locateFile: file => path.join(__dirname, 'node_modules', 'sql.js', 'dist', file),
  });

  const initialBytes = fs.existsSync(dbFilePath)
    ? new Uint8Array(fs.readFileSync(dbFilePath))
    : undefined;

  SQLNativeDB = initialBytes ? new SQL.Database(initialBytes) : new SQL.Database();
  SQLNativeDB.exec('PRAGMA foreign_keys = ON;');
  try {
    SQLNativeDB.exec('PRAGMA journal_mode = WAL;');
  } catch (e) {
    // Some sql.js builds may not support WAL mode in the same way as native SQLite.
  }

  db = createDbWrapper(SQLNativeDB);
}

async function sendLeaveEmail({ to, subject, body, attachments }) {
  if (!to) {
    return { ok: false, message: "Employee email not available" };
  }

  try {
    const smtpUser = String(process.env.SMTP_USER || '').trim();
    const smtpPass = String(process.env.SMTP_PASS || '').trim();
    const smtpHost = String(process.env.SMTP_HOST || 'smtp.gmail.com').trim();
    const smtpPort = Number(process.env.SMTP_PORT || 587);
    const smtpSecure = process.env.SMTP_SECURE ? String(process.env.SMTP_SECURE).toLowerCase() === 'true' : smtpPort === 465;
    const emailMode = String(process.env.EMAIL_MODE || '').toLowerCase();

    if (!smtpUser || !smtpPass) {
      console.error('Email failed: SMTP_USER or SMTP_PASS is missing');
      return { ok: false, message: 'SMTP credentials are not configured' };
    }

    console.log('Email config: user=', smtpUser ? 'set' : 'missing', ', pass=', smtpPass ? 'set' : 'missing', ', host=', smtpHost, ', port=', smtpPort, ', secure=', smtpSecure, ', mode=', emailMode);

    const transportOptions = {
      auth: {
        user: smtpUser,
        pass: smtpPass,
      },
      secure: smtpSecure,
      requireTLS: smtpPort === 587,
      tls: {
        rejectUnauthorized: false,
      },
    };

    if (emailMode === 'gmail' || smtpHost.includes('gmail.com')) {
      transportOptions.service = 'gmail';
    } else {
      transportOptions.host = smtpHost;
      transportOptions.port = smtpPort;
    }

    const transporter = nodemailer.createTransport(transportOptions);
    await transporter.verify();

    await transporter.sendMail({
      from: process.env.SMTP_FROM || smtpUser,
      to,
      subject,
      text: body,
      attachments: attachments || [],
    });

    return { ok: true, message: "Email sent" };
  } catch (err) {
    console.error("Email failed:", err);
    return { ok: false, message: err && err.message ? err.message : "Email failed" };
  }
}

app.use(cors());
// Increase JSON and URL-encoded payload limits to allow large bulk attendance saves.
// Default limit can be small and cause `request entity too large` (HTTP 413).
app.use(express.json({ limit: process.env.EXPRESS_JSON_LIMIT || '10mb' }));
app.use(express.urlencoded({ extended: true, limit: process.env.EXPRESS_URLENCODED_LIMIT || '10mb' }));

// Friendly handler for payload-too-large errors from body parsers
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || /payload too large/i.test(String(err.message || '')))) {
    console.warn('Request rejected: payload too large for', req.path);
    return res.status(413).json({ success: false, error: 'Request entity too large. Try reducing the payload size or increase server JSON limit.' });
  }
  return next(err);
});

// Serve local Excel library from node_modules after npm install.
// This fixes import/export when /vendor/xlsx.full.min.js is not present in frontend.
app.get('/vendor/xlsx.full.min.js', (req, res) => {
  const xlsxPath = path.join(__dirname, 'node_modules', 'xlsx', 'dist', 'xlsx.full.min.js');
  if (fs.existsSync(xlsxPath)) return res.sendFile(xlsxPath);
  return res.status(404).type('text/plain').send('xlsx library not installed. Run npm install.');
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'frontend', 'legacy.html'));
});

app.use(express.static(path.join(__dirname, 'frontend')));

// Simple in-memory session store (keep minimal for now)
const sessions = new Map();
function parseCookies(req) {
  const header = req.headers && req.headers.cookie;
  if (!header) return {};
  return header.split(';').map(p => p.trim()).reduce((acc, pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return acc;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    acc[key] = decodeURIComponent(val);
    return acc;
  }, {});
}

function createSession(user) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { user, created: Date.now() });
  return token;
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password || '')).digest('hex');
}

function normalizeLoginUsername(username) {
  return String(username || '').trim().toLowerCase();
}

function destroySession(token) {
  sessions.delete(token);
}

function getSession(req) {
  const cookies = parseCookies(req);
  const sid = cookies.sid;
  if (!sid) return null;
  return sessions.get(sid) || null;
}

// Authentication routes
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const inputUser = normalizeLoginUsername(username);
  const inputPass = String(password || '');

  // Credentials are read from .env. Do not hardcode or share passwords in the project ZIP.
  const allowedUsers = String(process.env.ADMIN_USERNAME || 'admin')
    .split(',')
    .map(u => u.trim().toLowerCase())
    .filter(Boolean);
  const adminPassword = String(process.env.ADMIN_PASSWORD || '');

  if (!adminPassword) {
    return res.status(500).json({
      success: false,
      error: 'Admin password is not configured. Please set ADMIN_PASSWORD in .env.'
    });
  }

  if (allowedUsers.includes(inputUser) && inputPass === adminPassword) {
    const token = createSession({ username: inputUser, role: 'admin', name: 'Administrator' });
    res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; SameSite=Lax`);
    return res.json({ success: true, data: { username: inputUser, role: 'admin', name: 'Administrator' } });
  }

  if (inputUser) {
    const employee = db.prepare('SELECT * FROM employees WHERE LOWER(login_username) = ?').get(inputUser);
    if (employee && employee.login_password && employee.login_password === hashPassword(inputPass)) {
      const role = employee.user_role === 'admin' ? 'admin' : 'employee';
      const token = createSession({ username: inputUser, role, employeeId: employee.id, name: employee.name });
      res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; SameSite=Lax`);
      return res.json({ success: true, data: { username: inputUser, role, employeeId: employee.id, name: employee.name } });
    }
  }

  return res.status(401).json({ success: false, error: 'Invalid credentials' });
});

app.post('/api/logout', (req, res) => {
  const cookies = parseCookies(req);
  const sid = cookies.sid;
  if (sid) destroySession(sid);
  // Expire cookie
  res.setHeader('Set-Cookie', `sid=deleted; HttpOnly; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);
  return res.json({ success: true });
});

// Protect API routes by default, allow unauthenticated access only to /api/login and /api/settings
app.use('/api', (req, res, next) => {
  const openPaths = ['/login', '/settings'];
  if (openPaths.includes(req.path)) return next();
  const session = getSession(req);
  if (!session) return res.status(401).json({ success: false, error: 'Unauthorized' });
  req.user = session.user;
  next();
});

app.get('/api/auth/status', (req, res) => {
  return res.json({ success: true, data: {
    username: req.user?.username || null,
    role: req.user?.role || 'employee',
    employeeId: req.user?.employeeId || null,
    name: req.user?.name || null,
  } });
});

const initPromise = initializeDatabase()
  .then(performStartupTasks)
  .catch(err => {
    console.error('Database initialization failed', err);
    process.exit(1);
  });

function performStartupTasks() {
  // ═══════════════════════════════════════════════════════════════════════════
  // STARTUP TASKS
  // ═══════════════════════════════════════════════════════════════════════════

  // Task 1: Create all tables if they do not exist
db.exec(`
  CREATE TABLE IF NOT EXISTS departments (
    id         INTEGER  PRIMARY KEY AUTOINCREMENT,
    name       TEXT     NOT NULL UNIQUE,
    created_at DATETIME NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS designations (
    id         INTEGER  PRIMARY KEY AUTOINCREMENT,
    title      TEXT     NOT NULL UNIQUE,
    created_at DATETIME NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS employees (
    id              TEXT     PRIMARY KEY,
    name            TEXT     NOT NULL,
    department_id   INTEGER  NOT NULL REFERENCES departments(id),
    designation_id  INTEGER  NOT NULL REFERENCES designations(id),
    status          TEXT     NOT NULL DEFAULT 'Active'
                             CHECK(status IN ('Active','Inactive')),
    join_date       DATE,
    phone           TEXT,
    email           TEXT,
    work_schedule   TEXT     NOT NULL DEFAULT '6day',
    created_at      DATETIME NOT NULL DEFAULT (datetime('now')),
    updated_at      DATETIME NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS attendance (
    rec_id     INTEGER  PRIMARY KEY AUTOINCREMENT,
    emp_id     TEXT     NOT NULL REFERENCES employees(id),
    att_date   DATE     NOT NULL,
    check_in   TEXT,
    check_out  TEXT,
    status     TEXT     NOT NULL
                        CHECK(status IN (
                          'Present','Absent','Late','Half Day',
                          'Casual Leave','Emergency Leave',
                          'Paid Leave','Unpaid Leave',
                          'WFH','Comp Off','Additional Leave','Festival Leave','Week Off','Loss of Pay'
                        )),
    reason     TEXT,
    source     TEXT     NOT NULL DEFAULT 'Manual',
    created_at DATETIME NOT NULL DEFAULT (datetime('now')),
    updated_at DATETIME NOT NULL DEFAULT (datetime('now')),
    UNIQUE(emp_id, att_date)
  );

  CREATE TABLE IF NOT EXISTS leave_balances (
    id          INTEGER  PRIMARY KEY AUTOINCREMENT,
    emp_id      TEXT     NOT NULL REFERENCES employees(id),
    leave_type  TEXT     NOT NULL
                         CHECK(leave_type IN ('Casual Leave','Emergency Leave')),
    year        INTEGER  NOT NULL,
    allocated   REAL     NOT NULL DEFAULT 0,
    used        REAL     NOT NULL DEFAULT 0,
    available   REAL     NOT NULL DEFAULT 0,
    updated_at  DATETIME NOT NULL DEFAULT (datetime('now')),
    UNIQUE(emp_id, leave_type, year)
  );

  CREATE TABLE IF NOT EXISTS leave_requests (
    id             TEXT     PRIMARY KEY,
    emp_id         TEXT     NOT NULL REFERENCES employees(id),
    emp_name       TEXT     NOT NULL,
    leave_type     TEXT     NOT NULL
                            CHECK(leave_type IN ('Casual Leave','Emergency Leave','Additional Leave','Comp Off','Loss of Pay')),
    start_date     DATE     NOT NULL,
    end_date       DATE     NOT NULL,
    half_day       INTEGER  NOT NULL DEFAULT 0,
    days_requested REAL     NOT NULL,
    reason         TEXT,
    status         TEXT     NOT NULL DEFAULT 'Pending'
                            CHECK(status IN ('Pending','Approved','Rejected')),
    reject_reason  TEXT,
    submitted      DATE,
    processed_by   TEXT,
    processed_at   DATETIME,
    adjustment_required INTEGER NOT NULL DEFAULT 0,
    adjustment_sunday_date DATE,
    created_at     DATETIME NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS approvals (
    id            TEXT     PRIMARY KEY,
    emp_id        TEXT     NOT NULL REFERENCES employees(id),
    emp_name      TEXT     NOT NULL,
    type          TEXT     NOT NULL,
    leave_type    TEXT,
    start_date    DATE,
    end_date      DATE,
    half_day      INTEGER  NOT NULL DEFAULT 0,
    leave_days    REAL,
    request_date  DATE,
    from_val      TEXT,
    to_val        TEXT,
    reason        TEXT,
    status        TEXT     NOT NULL DEFAULT 'Pending'
                           CHECK(status IN ('Pending','Approved','Rejected')),
    reject_reason TEXT,
    submitted     DATE,
    processed_by  TEXT,
    processed_at  DATETIME,
    created_at    DATETIME NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id         INTEGER  PRIMARY KEY AUTOINCREMENT,
    actor      TEXT     NOT NULL,
    action     TEXT     NOT NULL,
    type       TEXT     NOT NULL,
    target     TEXT,
    old_val    TEXT,
    new_val    TEXT,
    ip_address TEXT,
    logged_at  DATETIME NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS settings (
    setting_key   TEXT     PRIMARY KEY,
    setting_value TEXT     NOT NULL,
    updated_by    TEXT,
    updated_at    DATETIME NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS import_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_name TEXT NOT NULL,
    import_key TEXT NOT NULL UNIQUE,
    employee_count INTEGER NOT NULL DEFAULT 0,
    attendance_count INTEGER NOT NULL DEFAULT 0,
    leave_count INTEGER NOT NULL DEFAULT 0,
    employee_ids TEXT,
    imported_at DATETIME NOT NULL DEFAULT (datetime('now'))
  );

  -- Comp Off earnings (one row per sunday worked) and adjustments for leave
  CREATE TABLE IF NOT EXISTS comp_off_earnings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    emp_id TEXT NOT NULL,
    work_date DATE NOT NULL,
    year INTEGER NOT NULL,
    credit REAL DEFAULT 1,
    source TEXT DEFAULT 'Sunday Work',
    used_for_adjustment INTEGER DEFAULT 0,
    linked_leave_request TEXT,
    created_at DATETIME DEFAULT (datetime('now')),
    UNIQUE(emp_id, work_date)
  );

  CREATE TABLE IF NOT EXISTS sunday_leave_adjustments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    emp_id TEXT NOT NULL REFERENCES employees(id),
    leave_request_id TEXT NOT NULL REFERENCES leave_requests(id),
    leave_type TEXT NOT NULL CHECK(leave_type IN ('Casual Leave','Emergency Leave')),
    adjustment_sunday_date DATE NOT NULL,
    adjustment_status TEXT NOT NULL DEFAULT 'Pending' CHECK(adjustment_status IN ('Pending','Adjusted','Failed','Cancelled')),
    created_at DATETIME NOT NULL DEFAULT (datetime('now'))
  );
`);

// Task 2: Add columns to existing tables if they do not exist (safe)
const safeAlter = (sql) => { try { db.prepare(sql).run(); } catch(e) {} };

safeAlter("ALTER TABLE attendance ADD COLUMN reason TEXT");
safeAlter("ALTER TABLE attendance ADD COLUMN updated_at DATETIME NOT NULL DEFAULT (datetime('now'))");
safeAlter("ALTER TABLE employees  ADD COLUMN work_schedule TEXT NOT NULL DEFAULT '6day'");
  safeAlter("ALTER TABLE employees  ADD COLUMN login_username TEXT");
  safeAlter("ALTER TABLE employees  ADD COLUMN login_password TEXT");
  safeAlter("ALTER TABLE employees  ADD COLUMN user_role TEXT NOT NULL DEFAULT 'employee'");
  try { db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_login_username ON employees(login_username)").run(); } catch (e) {}
// Performance indexes for monthly grids, employee popup, imports, and leave approvals.
try {
  db.prepare('CREATE INDEX IF NOT EXISTS idx_attendance_emp_date ON attendance(emp_id, att_date)').run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(att_date)').run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_leave_requests_emp_status_dates ON leave_requests(emp_id, status, start_date, end_date)').run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_employees_name ON employees(name)').run();
} catch (e) { console.warn('Performance index creation skipped:', e.message); }

// Safe migration: allow newer attendance statuses in older tables with CHECK constraints.
try {
  const attInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='attendance'").get();
  if (attInfo && attInfo.sql && (!attInfo.sql.includes('Additional Leave') || !attInfo.sql.includes('Festival Leave') || !attInfo.sql.includes('Week Off') || !attInfo.sql.includes('Loss of Pay'))) {
    db.exec(`
      PRAGMA foreign_keys=off;
      DROP VIEW IF EXISTS v_today_attendance;
      DROP VIEW IF EXISTS v_employees;
      DROP VIEW IF EXISTS v_pending_approvals;
      DROP VIEW IF EXISTS v_leave_requests;
      DROP VIEW IF EXISTS v_employee_leave_balances;
      ALTER TABLE attendance RENAME TO attendance_old;
      CREATE TABLE attendance (
        rec_id     INTEGER  PRIMARY KEY AUTOINCREMENT,
        emp_id     TEXT     NOT NULL REFERENCES employees(id),
        att_date   DATE     NOT NULL,
        check_in   TEXT,
        check_out  TEXT,
        status     TEXT     NOT NULL CHECK(status IN (
          'Present','Absent','Late','Half Day',
          'Casual Leave','Emergency Leave',
          'Paid Leave','Unpaid Leave',
          'WFH','Comp Off','Additional Leave','Festival Leave','Week Off','Loss of Pay'
        )),
        reason     TEXT,
        source     TEXT     NOT NULL DEFAULT 'Manual',
        created_at DATETIME NOT NULL DEFAULT (datetime('now')),
        updated_at DATETIME NOT NULL DEFAULT (datetime('now')),
        UNIQUE(emp_id, att_date)
      );
      INSERT OR IGNORE INTO attendance (rec_id, emp_id, att_date, check_in, check_out, status, reason, source, created_at, updated_at)
      SELECT rec_id, emp_id, att_date, check_in, check_out,
        CASE WHEN status = 'Loss of Pay' THEN 'Loss of Pay' ELSE status END,
        reason, source, COALESCE(created_at, datetime('now')), COALESCE(updated_at, datetime('now'))
      FROM attendance_old;
      DROP TABLE attendance_old;
      PRAGMA foreign_keys=on;
    `);
  }
} catch (e) { console.warn('attendance Additional Leave migration skipped:', e.message); }


// Safe migration: allow Loss of Pay leave requests in older SQLite DBs with CHECK constraints.
try {
  const lrInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='leave_requests'").get();
  if (lrInfo && lrInfo.sql && (!lrInfo.sql.includes('Loss of Pay') || !lrInfo.sql.includes('Additional Leave'))) {
    db.exec(`
      PRAGMA foreign_keys=off;
      ALTER TABLE leave_requests RENAME TO leave_requests_old;
      CREATE TABLE leave_requests (
        id             TEXT     PRIMARY KEY,
        emp_id         TEXT     NOT NULL REFERENCES employees(id),
        emp_name       TEXT     NOT NULL,
        leave_type     TEXT     NOT NULL CHECK(leave_type IN ('Casual Leave','Emergency Leave','Additional Leave','Comp Off','Loss of Pay')),
        start_date     DATE     NOT NULL,
        end_date       DATE     NOT NULL,
        half_day       INTEGER  NOT NULL DEFAULT 0,
        days_requested REAL     NOT NULL,
        reason         TEXT,
        status         TEXT     NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Approved','Rejected')),
        reject_reason  TEXT,
        submitted      DATE,
        processed_by   TEXT,
        processed_at   DATETIME,
        adjustment_required INTEGER NOT NULL DEFAULT 0,
        adjustment_sunday_date DATE,
        created_at     DATETIME NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO leave_requests (
        id, emp_id, emp_name, leave_type, start_date, end_date, half_day, days_requested, reason, status,
        reject_reason, submitted, processed_by, processed_at, adjustment_required, adjustment_sunday_date, created_at
      ) SELECT
        id, emp_id, emp_name,
        CASE WHEN leave_type IN ('Casual Leave','Emergency Leave','Additional Leave','Comp Off') THEN leave_type ELSE 'Loss of Pay' END,
        start_date, end_date, half_day, days_requested, reason, status,
        reject_reason, submitted, processed_by, processed_at,
        COALESCE(adjustment_required,0), adjustment_sunday_date, COALESCE(created_at, datetime('now'))
      FROM leave_requests_old;
      DROP TABLE leave_requests_old;
      PRAGMA foreign_keys=on;
    `);
  }
} catch (e) { console.warn('leave_requests LOP migration skipped:', e.message); }


// Task 3: Seed default settings only
const seedSetting = db.prepare(`
  INSERT OR IGNORE INTO settings (setting_key, setting_value, updated_by)
  VALUES (?, ?, 'System')
`);

const defaults = [
  ['company_name',          'Coral Marine Services'],
  ['work_week',             'mon-sat'],
  ['work_start',            '09:00'],
  ['work_end',              '18:00'],
  ['late_threshold',        '15'],
  ['half_day_hours',        '4'],
  ['timezone',              'Asia/Kolkata'],
  ['date_format',           'DD-MMM-YYYY'],
  ['casual_leave_days',     '18'],
  ['emergency_leave_days',  '8'],
];

db.transaction(() => {
  defaults.forEach(([k, v]) => seedSetting.run(k, v));
});

// Seed sample data for demonstration when the database is empty
// Demo/sample data. When performing a fresh start (set env var FRESH_START=1),
// we skip inserting demo employees/attendance/audit logs and will optionally
// clear employee-related tables below.
const sampleDepartments = ['Quality','Maintenance','HR','Finance','IT','Operations','PMS PROJECT AND DATABASE BUILDING UNIT','FLEET ANALYTICS AND DATA VALIDATION DEPARTMENT','Quality Control (QC) & Process Optimization'];
const sampleDesignations = ['Executive','Senior Executive','Coordinator','Manager','Data Analyst','Data Entry Operator','PMS Engineer','ADMIN','ACCOUNTANT'];
const sampleEmployees = [
  // kept empty by default for safety; seeding happens only when not FRESH_START
];
const sampleAttendance = [];
const sampleAuditLogs = [];

const departmentCount = db.prepare('SELECT COUNT(*) AS c FROM departments').get().c;
const designationCount = db.prepare('SELECT COUNT(*) AS c FROM designations').get().c;
if (departmentCount === 0 && designationCount === 0) {
  const deptStmt = db.prepare('INSERT INTO departments (name) VALUES (?)');
  sampleDepartments.forEach(name => deptStmt.run(name));
  const desigStmt = db.prepare('INSERT INTO designations (title) VALUES (?)');
  sampleDesignations.forEach(title => desigStmt.run(title));
}

// Only seed demo employees/attendance/audit logs when not performing a fresh start.
if (!process.env.FRESH_START) {
  const employeeCount = db.prepare('SELECT COUNT(*) AS c FROM employees').get().c;
  if (employeeCount === 0 && sampleEmployees.length) {
    const deptMap = {};
    const desigMap = {};
    db.prepare('SELECT id,name FROM departments').all().forEach(r => { deptMap[r.name] = r.id; });
    db.prepare('SELECT id,title FROM designations').all().forEach(r => { desigMap[r.title] = r.id; });
    const empStmt = db.prepare(`
      INSERT OR IGNORE INTO employees (id, name, department_id, designation_id, status, join_date, phone, email, work_schedule)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '6day')
    `);
    sampleEmployees.forEach(emp => {
      empStmt.run(
        emp.id,
        emp.name,
        deptMap[emp.department] || deptMap['Production'],
        desigMap[emp.designation] || desigMap['Executive'],
        emp.status || 'Active',
        emp.joinDate || null,
        emp.phone || null,
        emp.email || null
      );
    });
  }

  const attendanceCount = db.prepare('SELECT COUNT(*) AS c FROM attendance').get().c;
  if (attendanceCount === 0 && sampleAttendance.length) {
    const attStmt = db.prepare(`
      INSERT OR IGNORE INTO attendance (emp_id, att_date, check_in, check_out, status, reason, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `);
    sampleAttendance.forEach(row => {
      attStmt.run(row.emp_id, row.date, row.check_in || null, row.check_out || null, row.status, row.reason || null, row.source || 'Manual');
    });
  }

  const auditCount = db.prepare('SELECT COUNT(*) AS c FROM audit_logs').get().c;
  if (auditCount === 0 && sampleAuditLogs.length) {
    const auditStmt = db.prepare(`
      INSERT INTO audit_logs (actor, action, type, target, old_val, new_val, ip_address)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    sampleAuditLogs.forEach(row => {
      auditStmt.run(row.actor, row.action, row.type, row.target, row.old_val, row.new_val, row.ip_address);
    });
  }
}

// If a fresh start is requested, clear employee-related tables to give a clean slate.
if (process.env.FRESH_START) {
  try {
    db.exec(`
      DELETE FROM attendance;
      DELETE FROM leave_balances;
      DELETE FROM leave_requests;
      DELETE FROM approvals;
      DELETE FROM comp_off_earnings;
      DELETE FROM sunday_leave_adjustments;
      DELETE FROM audit_logs;
      DELETE FROM employees;
    `);
    console.log('FRESH_START: cleared employees and related tables');
  } catch (e) {
    console.error('FRESH_START: failed to clear tables', e.message);
  }
}

// Task 4: Seed leave balances for current year for all existing active employees
const activeEmps  = db.prepare("SELECT id FROM employees WHERE status='Active'").all();

const seedLeave = db.prepare(`
  INSERT OR IGNORE INTO leave_balances
    (emp_id, leave_type, year, allocated, used, available)
  VALUES (?, ?, ?, ?, 0, ?)
`);

db.transaction(() => {
  for (const emp of activeEmps) {
    seedLeave.run(emp.id, 'Casual Leave',    currentYear, 12, 12);
    seedLeave.run(emp.id, 'Emergency Leave', currentYear,  6,  6);
  }
  // Apply latest company policy to existing SQLite rows without deleting usage history.
  db.prepare(`UPDATE leave_balances SET allocated = 12, available = CASE WHEN 12 - used < 0 THEN 0 ELSE 12 - used END WHERE leave_type = 'Casual Leave' AND year = ?`).run(currentYear);
  db.prepare(`UPDATE leave_balances SET allocated = 6, available = CASE WHEN 6 - used < 0 THEN 0 ELSE 6 - used END WHERE leave_type = 'Emergency Leave' AND year = ?`).run(currentYear);
});


// Remove discontinued Monthly Holiday rows from existing SQLite databases.
try {
  db.prepare("DELETE FROM leave_balances WHERE leave_type = 'Monthly Holiday'").run();
} catch (e) {
  console.warn('Monthly Holiday cleanup skipped:', e.message);
}

// Task 5: Print startup summary
const counts = {
  departments:  db.prepare('SELECT COUNT(*) AS c FROM departments').get().c,
  designations: db.prepare('SELECT COUNT(*) AS c FROM designations').get().c,
  employees:    db.prepare('SELECT COUNT(*) AS c FROM employees').get().c,
  attendance:   db.prepare('SELECT COUNT(*) AS c FROM attendance').get().c,
};
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('  Coral Marine — Database Status');
console.log(`  Departments  : ${counts.departments}`);
console.log(`  Designations : ${counts.designations}`);
console.log(`  Employees    : ${counts.employees}`);
console.log(`  Attendance   : ${counts.attendance}`);
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
}

// ═══════════════════════════════════════════════════════════════════════════
// HELPER FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════

// Counts Mon–Sat working days between two YYYY-MM-DD strings
function countWorkingDays(startStr, endStr) {
  let count   = 0;
  let current = new Date(startStr);
  const end   = new Date(endStr);
  while (current <= end) {
    if (current.getDay() !== 0) count++;
    current.setDate(current.getDate() + 1);
  }
  return count;
}

// Auto-generate next employee ID in format EMP001, EMP002 ...
function generateEmpId() {
  const last = db.prepare(
    "SELECT id FROM employees ORDER BY id DESC LIMIT 1"
  ).get();
  if (!last) return 'EMP001';
  const num = parseInt(last.id.replace('EMP', '')) + 1;
  return 'EMP' + String(num).padStart(3, '0');
}

// Write to audit log
function auditLog(actor, action, type, target, oldVal = '', newVal = '') {
  db.prepare(`
    INSERT INTO audit_logs (actor, action, type, target, old_val, new_val)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(actor, action, type, target, oldVal, newVal);
}

// Returns true if given YYYY-MM-DD date is a Sunday
function isSunday(dateStr) {
  try {
    const d = new Date(dateStr);
    return d.getDay() === 0;
  } catch (e) { return false; }
}

// Consume comp-off credits for a given leave request (FIFO)
function consumeCompOffForLeave(emp_id, daysRequested, leave_request_id) {
  let remaining = Number(daysRequested) || 0;
  const year = new Date().getFullYear();
  if (remaining <= 0) return true;
  const rows = db.prepare(`SELECT * FROM comp_off_earnings WHERE emp_id = ? AND year = ? AND used_for_adjustment = 0 ORDER BY created_at`).all(emp_id, year);
  for (const r of rows) {
    if (remaining <= 0) break;
    // mark used
    db.prepare('UPDATE comp_off_earnings SET used_for_adjustment = 1, linked_leave_request = ? WHERE id = ?').run(leave_request_id, r.id);
    remaining -= Number(r.credit || 1);
  }
  return remaining <= 0;
}

// Process any pending sunday adjustment for emp on given date
function processSundayAdjustment(emp_id, att_date) {
  const adj = db.prepare(`SELECT * FROM sunday_leave_adjustments WHERE emp_id = ? AND adjustment_sunday_date = ? AND adjustment_status = 'Pending'`).get(emp_id, att_date);
  if (!adj) return false;
  const sundayRec = db.prepare(`SELECT * FROM attendance WHERE emp_id = ? AND att_date = ?`).get(emp_id, att_date);
  if (!sundayRec || sundayRec.status !== 'Present') {
    return false;
  }

  const year = parseInt(att_date.slice(0,4), 10) || new Date().getFullYear();
  db.prepare(`INSERT OR IGNORE INTO comp_off_earnings (emp_id, work_date, year, credit, source, used_for_adjustment, linked_leave_request) VALUES (?, ?, ?, 1, 'Sunday Work', 1, ?)`)
    .run(emp_id, att_date, year, adj.leave_request_id);
  db.prepare(`UPDATE sunday_leave_adjustments SET adjustment_status = 'Adjusted' WHERE id = ?`).run(adj.id);

  const lr = db.prepare(`SELECT * FROM leave_requests WHERE id = ?`).get(adj.leave_request_id);
  if (lr) {
    db.prepare(`UPDATE leave_requests SET status = 'Approved', processed_by = 'System', processed_at = datetime('now') WHERE id = ?`).run(lr.id);
    let current = new Date(lr.start_date);
    const end = new Date(lr.end_date);
    while (current <= end) {
      if (current.getDay() !== 0) {
        const dateStr = current.toISOString().slice(0, 10);
        db.prepare(`INSERT OR REPLACE INTO attendance (emp_id, att_date, status, reason, source, updated_at) VALUES (?, ?, ?, ?, 'Approved Leave', datetime('now'))`).run(emp_id, dateStr, lr.leave_type, lr.reason || null);
      }
      current.setDate(current.getDate() + 1);
    }
  }

  auditLog('System', `Sunday adjustment applied for ${emp_id} on ${att_date}`, 'update', emp_id);
  return true;
}

// Sync comp-off credits based on attendance change for a single record
function syncCompOffForAttendance(emp_id, att_date, status) {
  if (!isSunday(att_date)) return;
  const year = parseInt(att_date.slice(0,4), 10) || new Date().getFullYear();

  if (status === 'Present') {
    const adj = db.prepare(`SELECT * FROM sunday_leave_adjustments WHERE emp_id = ? AND adjustment_sunday_date = ? AND adjustment_status = 'Pending'`).get(emp_id, att_date);
    if (adj) {
      const lr = db.prepare(`SELECT * FROM leave_requests WHERE id = ?`).get(adj.leave_request_id);
      if (lr) {
        db.prepare(`INSERT OR IGNORE INTO comp_off_earnings (emp_id, work_date, year, credit, source, used_for_adjustment, linked_leave_request) VALUES (?, ?, ?, 1, 'Sunday Work', 1, ?)`).run(emp_id, att_date, year, lr.id);
        db.prepare(`UPDATE sunday_leave_adjustments SET adjustment_status = 'Adjusted' WHERE id = ?`).run(adj.id);
        db.prepare(`UPDATE leave_requests SET status = 'Approved', processed_by = 'System', processed_at = datetime('now') WHERE id = ?`).run(lr.id);
        let current = new Date(lr.start_date);
        const end = new Date(lr.end_date);
        while (current <= end) {
          if (current.getDay() !== 0) {
            const dateStr = current.toISOString().slice(0, 10);
            db.prepare(`INSERT OR REPLACE INTO attendance (emp_id, att_date, status, reason, source, updated_at) VALUES (?, ?, ?, ?, 'Approved Leave', datetime('now'))`).run(emp_id, dateStr, lr.leave_type, lr.reason || null);
          }
          current.setDate(current.getDate() + 1);
        }
      } else {
        db.prepare(`INSERT OR IGNORE INTO comp_off_earnings (emp_id, work_date, year, credit, source) VALUES (?, ?, ?, 1, 'Sunday Work')`).run(emp_id, att_date, year);
      }
      auditLog('System', `Applied Sunday adjustment for ${emp_id} on ${att_date}`, 'update', emp_id);
      return;
    }

    db.prepare(`INSERT OR IGNORE INTO comp_off_earnings (emp_id, work_date, year, credit, source) VALUES (?, ?, ?, 1, 'Sunday Work')`).run(emp_id, att_date, year);
    auditLog('System', `Credited Comp Off for ${emp_id} on ${att_date}`, 'create', emp_id);
    return;
  }

  const ce = db.prepare(`SELECT * FROM comp_off_earnings WHERE emp_id = ? AND work_date = ?`).get(emp_id, att_date);
  if (!ce) return;

  if (ce.used_for_adjustment === 1 && ce.linked_leave_request) {
    const adj = db.prepare(`SELECT * FROM sunday_leave_adjustments WHERE leave_request_id = ?`).get(ce.linked_leave_request);
    if (adj) {
      db.prepare(`UPDATE sunday_leave_adjustments SET adjustment_status = 'Failed' WHERE id = ?`).run(adj.id);
      auditLog('System', `Failed Sunday adjustment for ${emp_id} on ${att_date}`, 'update', emp_id);
    }
    db.prepare('DELETE FROM comp_off_earnings WHERE id = ?').run(ce.id);
    auditLog('System', `Removed comp-off credit used for adjustment for ${emp_id} on ${att_date}`, 'update', emp_id);
  } else {
    db.prepare('DELETE FROM comp_off_earnings WHERE id = ?').run(ce.id);
    auditLog('System', `Removed comp-off credit for ${emp_id} on ${att_date}`, 'update', emp_id);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// FLEXIBLE IMPORT HELPERS — Name-to-ID Resolution and Dynamic Parsing
// ═══════════════════════════════════════════════════════════════════════════

// Resolve employee name to ID; create if not found and allowCreate=true
function resolveEmployeeId(name, allowCreate = false) {
  if (!name) return null;
  const nameStr = String(name).trim();
  const lowerName = nameStr.toLowerCase();
  const rows = db.prepare('SELECT id FROM employees WHERE LOWER(name) = ?').all(lowerName);
  if (rows.length === 1) return rows[0].id;
  if (rows.length > 1) {
    // Ambiguous name match: multiple employees share the same name.
    // Do not resolve by name if IDs differ, to prevent assigning one employee's records to another.
    return null;
  }
  
  if (allowCreate) {
    const empId = generateEmpId();
    // Create minimal employee record with defaults
    db.prepare(`
      INSERT INTO employees (id, name, department_id, designation_id, status, work_schedule)
      VALUES (?, ?, 1, 1, 'Active', '6day')
    `).run(empId, nameStr);
    
    // Seed leave balances
    db.prepare(`INSERT OR IGNORE INTO leave_balances (emp_id, leave_type, year, allocated, used, available)
      VALUES (?, 'Casual Leave', ?, 12, 0, 12)`).run(empId, currentYear);
    db.prepare(`INSERT OR IGNORE INTO leave_balances (emp_id, leave_type, year, allocated, used, available)
      VALUES (?, 'Emergency Leave', ?, 6, 0, 6)`).run(empId, currentYear);
    
    return empId;
  }
  return null;
}

// Detect column headers from first row and map to standard fields
function detectColumns(headerRow) {
  const map = {};
  const lowerHeaders = headerRow.map(h => String(h).toLowerCase().trim());
  
  // Mapping patterns
  const patterns = {
    empId: ['emp id', 'employee id', 'id', 'empid', 'employee_id'],
    empName: ['emp name', 'employee name', 'name', 'empname', 'employee_name'],
    department: ['department', 'dept', 'dept name'],
    designation: ['designation', 'title', 'role', 'position'],
    attDate: ['date', 'att_date', 'attendance date', 'attdate', 'attendance_date'],
    status: ['status', 'att_status', 'attendance status'],
    checkIn: ['check in', 'checkin', 'check_in', 'check-in', 'in time'],
    checkOut: ['check out', 'checkout', 'check_out', 'check-out', 'out time'],
    reason: ['reason', 'remarks', 'notes', 'comment'],
    leaveType: ['leave type', 'leavetype', 'leave_type', 'type'],
  };
  
  Object.keys(patterns).forEach(field => {
    for (let i = 0; i < lowerHeaders.length; i++) {
      if (patterns[field].includes(lowerHeaders[i])) {
        map[field] = i;
        break;
      }
    }
  });
  
  return map;
}

// ═══════════════════════════════════════════════════════════════════════════
// GROUP 1 — DEPARTMENTS
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/departments', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT id, name, created_at FROM departments ORDER BY name
    `).all();
    res.json({ success: true, data: rows.map(decorateEmployee) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/departments', (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Department name is required' });
    }
    const stmt = db.prepare('INSERT INTO departments (name) VALUES (?)');
    const result = stmt.run(name.trim());
    const dept = db.prepare('SELECT * FROM departments WHERE id = ?').get(result.lastInsertRowid);
    auditLog('Admin', 'Added department ' + name, 'create', name);
    res.status(201).json({ success: true, data: dept });
  } catch (err) {
    if (err.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ success: false, error: 'Department name already exists' });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/departments/:id', (req, res) => {
  try {
    const { id } = req.params;
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Department name is required' });
    }
    db.prepare('UPDATE departments SET name = ? WHERE id = ?').run(name.trim(), id);
    const dept = db.prepare('SELECT * FROM departments WHERE id = ?').get(id);
    res.json({ success: true, data: dept });
  } catch (err) {
    if (err.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ success: false, error: 'Department name already exists' });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/departments/:id', (req, res) => {
  try {
    const { id } = req.params;
    const count = db.prepare('SELECT COUNT(*) AS c FROM employees WHERE department_id = ?').get(id).c;
    if (count > 0) {
      return res.status(400).json({ success: false, error: `Cannot delete — ${count} employee(s) are assigned to this department` });
    }
    db.prepare('DELETE FROM departments WHERE id = ?').run(id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GROUP 2 — DESIGNATIONS
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/designations', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT id, title, created_at FROM designations ORDER BY title
    `).all();
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/designations', (req, res) => {
  try {
    const { title } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, error: 'Designation title is required' });
    }
    const stmt = db.prepare('INSERT INTO designations (title) VALUES (?)');
    const result = stmt.run(title.trim());
    const desig = db.prepare('SELECT * FROM designations WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json({ success: true, data: desig });
  } catch (err) {
    if (err.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ success: false, error: 'Designation title already exists' });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/designations/:id', (req, res) => {
  try {
    const { id } = req.params;
    const { title } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, error: 'Designation title is required' });
    }
    db.prepare('UPDATE designations SET title = ? WHERE id = ?').run(title.trim(), id);
    const desig = db.prepare('SELECT * FROM designations WHERE id = ?').get(id);
    res.json({ success: true, data: desig });
  } catch (err) {
    if (err.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ success: false, error: 'Designation title already exists' });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/designations/:id', (req, res) => {
  try {
    const { id } = req.params;
    const count = db.prepare('SELECT COUNT(*) AS c FROM employees WHERE designation_id = ?').get(id).c;
    if (count > 0) {
      return res.status(400).json({ success: false, error: `Cannot delete — ${count} employee(s) are assigned to this designation` });
    }
    db.prepare('DELETE FROM designations WHERE id = ?').run(id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GROUP 3 — EMPLOYEES
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/employees', (req, res) => {
  try {
    const { status } = req.query;
    let sql = `
      SELECT e.*, d.name AS department, g.title AS designation
      FROM employees   e
      JOIN departments  d ON d.id = e.department_id
      JOIN designations g ON g.id = e.designation_id
    `;
    const params = [];
    if (req.user.role === 'employee') {
      sql += ' WHERE e.id = ?';
      params.push(req.user.employeeId);
    } else {
      // Default to returning only active employees unless explicitly asked for a different status
      if (status && status !== 'All') {
        sql += ' WHERE e.status = ?';
        params.push(status);
      } else if (!status) {
        sql += ' WHERE e.status = ?';
        params.push('Active');
      }
    }
    // Remove DB-side name ordering so we can apply numeric ID ordering in JS
    const rows = db.prepare(sql).all(...params);
    // Sort employees by numeric part of `id` when possible (EMP012 -> 12), fallback to string compare
    const extractNum = s => {
      const m = String(s || '').match(/(\d+)/);
      return m ? Number(m[0]) : null;
    };
    rows.sort((a, b) => {
      const nA = extractNum(a.id);
      const nB = extractNum(b.id);
      if (nA !== null && nB !== null) return nA - nB;
      if (a.id && b.id) return String(a.id).localeCompare(String(b.id));
      return 0;
    });
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/employees/:id', (req, res) => {
  try {
    const { id } = req.params;
    if (req.user.role === 'employee' && id !== req.user.employeeId) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    const emp = db.prepare(`
      SELECT e.*, d.name AS department, g.title AS designation
      FROM employees   e
      JOIN departments  d ON d.id = e.department_id
      JOIN designations g ON g.id = e.designation_id
      WHERE e.id = ?
    `).get(id);
    if (!emp) {
      return res.status(404).json({ success: false, error: 'Employee not found' });
    }
    const year = new Date().getFullYear();
    const balances = db.prepare(`
      SELECT leave_type, allocated, used, available FROM leave_balances
      WHERE emp_id = ? AND year = ?
    `).all(id, year);
    emp.leaveBalances = balances;
    res.json({ success: true, data: decorateEmployee(emp) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/employees', (req, res) => {
  try {
    const { name, department_id, designation_id, status, join_date, phone, email } = req.body;
    if (!name || !department_id || !designation_id) {
      return res.status(400).json({ success: false, error: 'Name, department_id, and designation_id are required' });
    }
    const empId = generateEmpId();
    const stmt = db.prepare(`
      INSERT INTO employees (id, name, department_id, designation_id, status, join_date, phone, email, work_schedule)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '6day')
    `);
    stmt.run(empId, name, department_id, designation_id, status || 'Active', join_date || null, phone || null, email || null);
    
    // Seed leave balances for current year
    db.prepare(`
      INSERT OR IGNORE INTO leave_balances (emp_id, leave_type, year, allocated, used, available)
      VALUES (?, ?, ?, 18, 0, 18)
    `).run(empId, 'Casual Leave', currentYear);
    db.prepare(`
      INSERT OR IGNORE INTO leave_balances (emp_id, leave_type, year, allocated, used, available)
      VALUES (?, ?, ?, 8, 0, 8)
    `).run(empId, 'Emergency Leave', currentYear);
    
    auditLog('Admin', `Added employee ${name}`, 'create', empId);
    const emp = db.prepare(`
      SELECT e.*, d.name AS department, g.title AS designation
      FROM employees   e
      JOIN departments  d ON d.id = e.department_id
      JOIN designations g ON g.id = e.designation_id
      WHERE e.id = ?
    `).get(empId);
    res.status(201).json({ success: true, data: decorateEmployee(emp) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/employees/bulk', (req, res) => {
  try {
    const { records } = req.body;
    if (!Array.isArray(records) || !records.length) {
      return res.status(400).json({ success: false, error: 'records must be a non-empty array' });
    }

    const getDepartment = db.prepare('SELECT id FROM departments WHERE name = ?');
    const getDesignation = db.prepare('SELECT id FROM designations WHERE title = ?');
    const insertDepartment = db.prepare('INSERT INTO departments (name) VALUES (?)');
    const insertDesignation = db.prepare('INSERT INTO designations (title) VALUES (?)');
    const selectEmp = db.prepare('SELECT id FROM employees WHERE id = ?');
    const insertEmployee = db.prepare(`
      INSERT INTO employees (id, name, department_id, designation_id, status, join_date, phone, email, work_schedule)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '6day')
    `);
    const updateEmployee = db.prepare(`
      UPDATE employees SET id = ?, name = ?, department_id = ?, designation_id = ?, status = ?, join_date = ?, phone = ?, email = ?, updated_at = datetime('now')
      WHERE id = ?
    `);
    const seedLeave = db.prepare(`
      INSERT OR IGNORE INTO leave_balances (emp_id, leave_type, year, allocated, used, available)
      VALUES (?, ?, ?, ?, 0, ?)
    `);

    const saved = [];

    db.transaction(() => {
      for (const record of records) {
        const name = record.name ? String(record.name).trim() : '';
        const departmentName = record.department ? String(record.department).trim() : 'General';
        const designationTitle = record.designation ? String(record.designation).trim() : 'Employee';
        const status = record.status ? String(record.status).trim() : 'Active';
        const joinDateRaw = record.join_date || record.joinDate || record.joining_date || record.joiningDate || null;
        const joinDate = joinDateRaw ? String(joinDateRaw).trim() : null;
        const phone = record.phone ? String(record.phone).trim() : null;
        const email = record.email ? String(record.email).trim() : null;
        const empId = record.id && String(record.id).trim() ? String(record.id).trim() : generateEmpId();

        if (!name) {
          continue;
        }

        let department = getDepartment.get(departmentName);
        if (!department) {
          insertDepartment.run(departmentName);
          department = getDepartment.get(departmentName);
        }

        let designation = getDesignation.get(designationTitle);
        if (!designation) {
          insertDesignation.run(designationTitle);
          designation = getDesignation.get(designationTitle);
        }

        const existing = selectEmp.get(record.original_id || empId);
        if (existing) {
          const targetId = record.id && String(record.id).trim() ? String(record.id).trim() : record.original_id;
          updateEmployee.run(targetId, name, department.id, designation.id, status, joinDate, phone, email, record.original_id || empId);
          if (record.original_id && record.original_id !== targetId) {
            const oldId = record.original_id;
            const newId = targetId;
            db.prepare('UPDATE attendance SET emp_id = ? WHERE emp_id = ?').run(newId, oldId);
            db.prepare('UPDATE leave_balances SET emp_id = ? WHERE emp_id = ?').run(newId, oldId);
            db.prepare('UPDATE leave_requests SET emp_id = ? WHERE emp_id = ?').run(newId, oldId);
            db.prepare('UPDATE approvals SET emp_id = ? WHERE emp_id = ?').run(newId, oldId);
            db.prepare('UPDATE comp_off_earnings SET emp_id = ? WHERE emp_id = ?').run(newId, oldId);
            db.prepare('UPDATE sunday_leave_adjustments SET emp_id = ? WHERE emp_id = ?').run(newId, oldId);
          }
        } else {
          insertEmployee.run(empId, name, department.id, designation.id, status, joinDate, phone, email);
        }

        seedLeave.run(empId, 'Casual Leave', currentYear, 12, 12);
        seedLeave.run(empId, 'Emergency Leave', currentYear, 6, 6);
        saved.push(empId);
      }
    });

    res.json({ success: true, data: { saved: saved.length, ids: saved } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/employees/:id', (req, res) => {
  try {
    const { id } = req.params;
    const { name, department_id, designation_id, status, join_date, phone, email } = req.body;
    const updates = [];
    const params = [];
    if (name !== undefined) { updates.push('name = ?'); params.push(name); }
    if (department_id !== undefined) { updates.push('department_id = ?'); params.push(department_id); }
    if (designation_id !== undefined) { updates.push('designation_id = ?'); params.push(designation_id); }
    if (status !== undefined) { updates.push('status = ?'); params.push(status); }
    if (join_date !== undefined) { updates.push('join_date = ?'); params.push(join_date); }
    if (phone !== undefined) { updates.push('phone = ?'); params.push(phone); }
    if (email !== undefined) { updates.push('email = ?'); params.push(email); }
    
    if (updates.length === 0) {
      return res.status(400).json({ success: false, error: 'No fields to update' });
    }
    
    updates.push('updated_at = datetime("now")');
    params.push(id);
    const sql = `UPDATE employees SET ${updates.join(', ')} WHERE id = ?`;
    db.prepare(sql).run(...params);
    
    auditLog('Admin', `Updated employee ${id}`, 'update', id);
    const emp = db.prepare(`
      SELECT e.*, d.name AS department, g.title AS designation
      FROM employees   e
      JOIN departments  d ON d.id = e.department_id
      JOIN designations g ON g.id = e.designation_id
      WHERE e.id = ?
    `).get(id);
    res.json({ success: true, data: decorateEmployee(emp) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/employees/:id', (req, res) => {
  try {
    const { id } = req.params;
    const existing = db.prepare('SELECT id, name FROM employees WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Employee not found in SQLite' });
    }

    // Hard delete from SQLite. Remove child records first because foreign keys are enabled.
    // This ensures the employee is not only hidden as Inactive, but actually removed
    // from coral_marine.db after Delete is clicked on the web page.
    db.prepare('DELETE FROM sunday_leave_adjustments WHERE emp_id = ?').run(id);
    db.prepare('DELETE FROM comp_off_earnings WHERE emp_id = ?').run(id);
    db.prepare('DELETE FROM approvals WHERE emp_id = ?').run(id);
    db.prepare('DELETE FROM leave_requests WHERE emp_id = ?').run(id);
    db.prepare('DELETE FROM leave_balances WHERE emp_id = ?').run(id);
    db.prepare('DELETE FROM attendance WHERE emp_id = ?').run(id);
    const result = db.prepare('DELETE FROM employees WHERE id = ?').run(id);

    auditLog('Admin', `Deleted employee ${id} from SQLite`, 'delete', id);
    res.json({
      success: true,
      deleted: result.changes > 0,
      id,
      name: existing.name,
      message: 'Employee permanently deleted from SQLite'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GROUP 4 — ATTENDANCE
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/attendance', (req, res) => {
  try {
    const { year, month, emp_id } = req.query;
    if (!year || !month) {
      return res.status(400).json({ success: false, error: 'year and month query parameters are required' });
    }
    let sql = `
      SELECT a.*, a.emp_id AS id, a.att_date AS date, e.name AS emp_name, d.name AS department
      FROM attendance a
      JOIN employees e ON e.id = a.emp_id
      JOIN departments d ON d.id = e.department_id
      WHERE strftime('%Y', a.att_date) = ? AND strftime('%m', a.att_date) = ?
    `;
    const params = [year, month.padStart(2, '0')];
    if (req.user.role === 'employee') {
      sql += ' AND a.emp_id = ?';
      params.push(req.user.employeeId);
    } else if (emp_id) {
      sql += ' AND a.emp_id = ?';
      params.push(emp_id);
    }
    sql += ' ORDER BY a.att_date DESC, e.name';
    const rows = db.prepare(sql).all(...params);
    
    const summary = {
      total: rows.length,
      present: rows.filter(r => r.status === 'Present').length,
      absent: rows.filter(r => r.status === 'Absent').length,
      late: rows.filter(r => r.status === 'Late').length,
      halfday: rows.filter(r => r.status === 'Half Day').length,
      onLeave: rows.filter(r => /Leave|WFH|Comp Off/.test(r.status)).length,
    };
    
    res.json({ success: true, data: rows, summary });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/attendance/today', (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const rows = db.prepare(`
      SELECT a.*, a.emp_id AS id, a.att_date AS date, e.name AS emp_name, d.name AS department
      FROM attendance a
      JOIN employees e ON e.id = a.emp_id
      JOIN departments d ON d.id = e.department_id
      WHERE a.att_date = ? AND e.status = 'Active'
      ORDER BY e.name
    `).all(today);
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/attendance/:empId', (req, res) => {
  try {
    const { empId } = req.params;
    const { year, month } = req.query;
    if (req.user.role === 'employee' && empId !== req.user.employeeId) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    if (!year || !month) {
      return res.status(400).json({ success: false, error: 'year and month query parameters are required' });
    }
    const rows = db.prepare(`
      SELECT *, emp_id AS id, att_date AS date FROM attendance
      WHERE emp_id = ? AND strftime('%Y', att_date) = ? AND strftime('%m', att_date) = ?
      ORDER BY att_date DESC
    `).all(empId, year, month.padStart(2, '0'));
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/attendance', (req, res) => {
  try {
    const { emp_id, att_date, status, check_in, check_out, source, reason } = req.body;
    if (!emp_id || !att_date) {
      return res.status(400).json({ success: false, error: 'emp_id and att_date are required' });
    }
    // Blank status means clear/delete this attendance cell. This keeps manual blank cells blank
    // after refresh/restart instead of restoring the previous saved value.
    if (status === undefined || status === null || String(status).trim() === '') {
      db.prepare('DELETE FROM attendance WHERE emp_id = ? AND att_date = ?').run(emp_id, att_date);
      auditLog('Admin', `Cleared attendance for ${emp_id} on ${att_date}`, 'delete', emp_id);
      return res.json({ success: true, data: { emp_id, att_date, id: emp_id, date: att_date, status: '' }, message: 'Attendance cleared' });
    }
    const validStatuses = ['Present', 'Absent', 'Late', 'Half Day', 'Casual Leave', 'Emergency Leave', 'Paid Leave', 'Unpaid Leave', 'Loss of Pay', 'Loss Of Pay', 'WFH', 'Comp Off', 'Additional Leave', 'Festival Leave', 'Week Off'];
    const statusNormalized = status === 'Loss Of Pay' ? 'Loss of Pay' : status;
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
    }
    db.prepare(`
      INSERT OR REPLACE INTO attendance (emp_id, att_date, check_in, check_out, status, reason, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(emp_id, att_date, check_in || null, check_out || null, statusNormalized, reason || null, source || 'Manual');
    
    auditLog('Admin', `Marked attendance for ${emp_id} on ${att_date}`, 'create', emp_id);
    // After saving attendance, synchronize comp-off credits / adjustments for Sundays
    try { syncCompOffForAttendance(emp_id, att_date, status); } catch (e) { console.error('syncCompOffForAttendance failed', e.message); }

    const record = db.prepare('SELECT *, emp_id AS id, att_date AS date FROM attendance WHERE emp_id = ? AND att_date = ?').get(emp_id, att_date);
    res.status(201).json({ success: true, data: record });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/attendance/:empId/:date/reason', (req, res) => {
  try {
    const { empId, date } = req.params;
    const { reason } = req.body;
    db.prepare('UPDATE attendance SET reason = ? WHERE emp_id = ? AND att_date = ?').run(reason || null, empId, date);
    res.json({ success: true, data: { emp_id: empId, att_date: date, reason } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/attendance/bulk', (req, res) => {
  try {
    const { records } = req.body;
    if (!Array.isArray(records)) {
      return res.status(400).json({ success: false, error: 'records must be an array' });
    }
    
    const saved = [];
    
    db.transaction(() => {
      const stmt = db.prepare(`
        INSERT OR REPLACE INTO attendance (emp_id, att_date, check_in, check_out, status, reason, source, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `);
      
      for (const rec of records) {
        let emp_id = rec.emp_id || rec.empId;
        const emp_name = rec.emp_name || rec.empName || rec.name;
        
        // Resolve by name if no ID provided
        if (!emp_id && emp_name) {
          emp_id = resolveEmployeeId(emp_name, false);
        }
        
        if (!emp_id) {
          console.warn(`Skipping attendance record: no employee ID or name found`);
          continue;
        }
        
        const att_date = rec.att_date || rec.date;
        const status = rec.status || 'Present';
        if (String(status).trim() === '') {
          db.prepare('DELETE FROM attendance WHERE emp_id = ? AND att_date = ?').run(emp_id, att_date);
          saved.push(emp_id);
          continue;
        }
        const check_in = rec.check_in || rec.checkIn || null;
        const check_out = rec.check_out || rec.checkOut || null;
        const reason = rec.reason || rec.remarks || null;
        const source = rec.source || 'Excel Import';
        
        if (!att_date) {
          console.warn(`Skipping attendance record for ${emp_id}: no date provided`);
          continue;
        }
        
        stmt.run(emp_id, att_date, check_in, check_out, status, reason, source);
        saved.push(emp_id);
      }
    });
    
    // After bulk insert, synchronize comp-off per record (outside transaction)
    for (const rec of records) {
      let emp_id = rec.emp_id || rec.empId;
      if (!emp_id && (rec.emp_name || rec.empName || rec.name)) {
        emp_id = db.prepare('SELECT id FROM employees WHERE LOWER(name) = LOWER(?)').get(String(rec.emp_name || rec.empName || rec.name).trim())?.id;
      }
      if (emp_id) {
        const att_date = rec.att_date || rec.date;
        const status = rec.status || 'Present';
        try { syncCompOffForAttendance(emp_id, att_date, status); } catch(e){ console.error('syncCompOffForAttendance failed', e.message); }
      }
    }
    
    res.json({ success: true, data: { saved: saved.length, records: saved } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GROUP 5 — LEAVE BALANCES
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/leave/balances', (req, res) => {
  try {
    const year = req.query.year ? parseInt(req.query.year) : currentYear;
    const employees = req.user.role === 'employee'
      ? db.prepare('SELECT * FROM employees WHERE id = ?').all(req.user.employeeId)
      : db.prepare('SELECT * FROM employees WHERE status = "Active"').all();
    // Keep backend list consistent: sort by numeric part of `id` when available
    employees.sort((a, b) => {
      const extractNum = s => { const m = String(s||'').match(/(\d+)/); return m ? Number(m[0]) : null; };
      const nA = extractNum(a.id); const nB = extractNum(b.id);
      if (nA !== null && nB !== null) return nA - nB;
      if (a.id && b.id) return String(a.id).localeCompare(String(b.id));
      return 0;
    });
    
    const result = employees.map(emp => {
      let casual = db.prepare(`
        SELECT * FROM leave_balances WHERE emp_id = ? AND leave_type = ? AND year = ?
      `).get(emp.id, 'Casual Leave', year);
      if (!casual) {
        db.prepare(`
          INSERT INTO leave_balances (emp_id, leave_type, year, allocated, used, available)
          VALUES (?, ?, ?, 12, 0, 12)
        `).run(emp.id, 'Casual Leave', year);
        casual = db.prepare(`
          SELECT * FROM leave_balances WHERE emp_id = ? AND leave_type = ? AND year = ?
        `).get(emp.id, 'Casual Leave', year);
      }
      
      let emergency = db.prepare(`
        SELECT * FROM leave_balances WHERE emp_id = ? AND leave_type = ? AND year = ?
      `).get(emp.id, 'Emergency Leave', year);
      if (!emergency) {
        db.prepare(`
          INSERT INTO leave_balances (emp_id, leave_type, year, allocated, used, available)
          VALUES (?, ?, ?, 6, 0, 6)
        `).run(emp.id, 'Emergency Leave', year);
        emergency = db.prepare(`
          SELECT * FROM leave_balances WHERE emp_id = ? AND leave_type = ? AND year = ?
        `).get(emp.id, 'Emergency Leave', year);
      }
      
      const dept = db.prepare('SELECT name FROM departments WHERE id = ?').get(emp.department_id);
      // Calculate Sundays worked and comp-off credits for the year
      const sundaysWorked = db.prepare(`
        SELECT COUNT(*) AS c FROM attendance
        WHERE emp_id = ? AND status = 'Present' AND strftime('%w', att_date) = '0' AND strftime('%Y', att_date) = ?
      `).get(emp.id, year).c;

      const compCredits = db.prepare(`SELECT IFNULL(SUM(credit),0) AS s FROM comp_off_earnings WHERE emp_id = ? AND year = ? AND used_for_adjustment = 0`).get(emp.id, year).s || 0;
      const compUsed = db.prepare(`SELECT IFNULL(SUM(credit),0) AS s FROM comp_off_earnings WHERE emp_id = ? AND year = ? AND used_for_adjustment = 1`).get(emp.id, year).s || 0;

      return {
        emp_id: emp.id,
        emp_name: emp.name,
        department: dept.name,
        casual: { allocated: casual.allocated, used: casual.used, available: casual.available },
        emergency: { allocated: emergency.allocated, used: emergency.used, available: emergency.available },
        sundaysWorked,
        compOff: { earned: compCredits + compUsed, available: compCredits, used: compUsed }
      };
    });
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/leave/balances/:empId', (req, res) => {
  try {
    const { empId } = req.params;
    if (req.user.role === 'employee' && empId !== req.user.employeeId) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    const balances = db.prepare(`
      SELECT * FROM leave_balances WHERE emp_id = ? AND year = ? ORDER BY leave_type
    `).all(empId, currentYear);
    
    const requests = db.prepare(`
      SELECT * FROM leave_requests WHERE emp_id = ? ORDER BY created_at DESC
    `).all(empId);
    
    res.json({ success: true, data: { balances, requests } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// GOOGLE FORM LEAVE REQUEST SYNC
// ═══════════════════════════════════════════════════════════════════════════
app.post('/api/google-form/sync-leaves', async (req, res) => {
  try {
    const csvUrl = `https://docs.google.com/spreadsheets/d/${GOOGLE_LEAVE_SHEET_ID}/export?format=csv&gid=${GOOGLE_LEAVE_SHEET_GID}`;
    const csvText = await fetchText(csvUrl);
    const rows = parseCsv(csvText);
    if (rows.length < 2) return res.json({ success: true, data: { imported: 0, skipped: 0, employeesCreated: 0, errors: ['No response rows found in Google Sheet.'] } });
    const headers = rows[0].map(h => String(h || '').trim());
    let imported = 0, skipped = 0, employeesCreated = 0;
    const errors = [];

    rows.slice(1).forEach((r, idx) => {
      try {
        const rec = {};
        headers.forEach((h, i) => { rec[h] = r[i] || ''; });
        const timestamp = findField(rec, ['Timestamp']);
        const empIdRaw = findField(rec, ['Employee Id', 'Employee ID', 'Emp Id', 'Emp ID']);
        const empId = empIdRaw.toUpperCase().replace(/\s+/g, '');
        const empName = findField(rec, ['Employee Full Name', 'Employee Name', 'Full Name', 'Name']) || empId;
        const leaveType = normalizeGoogleLeaveType(findField(rec, ['Leave Type', 'Type']));
        const fromDate = parseGoogleDate(findField(rec, ['From Date', 'Start Date', 'From']));
        const toDate = parseGoogleDate(findField(rec, ['To Date', 'End Date', 'To'])) || fromDate;
        const reason = findField(rec, ['Reason For Leave', 'Reason', 'Leave Reason']);
        const mobile = findField(rec, ['Mobile Number', 'Mobile', 'Phone Number', 'Phone']);
        const employeeEmail = findField(rec, ['Employee Email', 'Email', 'Email Address', 'Employee Mail']);

        if (!/^EMP\d{3,}$/i.test(empId)) { skipped++; errors.push(`Row ${idx + 2}: invalid Employee Id (${empIdRaw})`); return; }
        if (!fromDate || !toDate) { skipped++; errors.push(`Row ${idx + 2}: invalid From/To Date`); return; }
        const daysRequested = countWorkingDays(fromDate, toDate);
        if (daysRequested <= 0) { skipped++; errors.push(`Row ${idx + 2}: leave range has no working days`); return; }

        const ensured = ensureEmployeeFromGoogle(empId, empName, mobile, employeeEmail);
        if (ensured.created) employeesCreated++;

        const sourceKey = [timestamp, empId, leaveType, fromDate, toDate, reason].join('|');
        const requestId = 'GF' + crypto.createHash('sha1').update(sourceKey).digest('hex').slice(0, 18).toUpperCase();
        const exists = db.prepare('SELECT id FROM leave_requests WHERE id = ?').get(requestId);
        if (exists) { skipped++; return; }

        db.prepare(`
          INSERT INTO leave_requests (id, emp_id, emp_name, leave_type, start_date, end_date, half_day, days_requested, reason, status, submitted)
          VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'Pending', ?)
        `).run(requestId, empId, empName, leaveType, fromDate, toDate, daysRequested, reason || 'Google Form leave request', parseGoogleDate(timestamp) || new Date().toISOString().slice(0,10));
        auditLog('Google Form', `Synced leave request for ${empName}`, 'create', empId, '', `${fromDate} to ${toDate}`);
        imported++;
      } catch (rowErr) {
        skipped++;
        errors.push(`Row ${idx + 2}: ${rowErr.message}`);
      }
    });

    res.json({ success: true, data: { imported, skipped, employeesCreated, errors } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GROUP 6 — LEAVE REQUESTS
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/leave/requests', (req, res) => {
  try {
    const { status, year, month, emp_id } = req.query;
    let sql = `
      SELECT lr.*, e.department_id, e.email AS employee_email, e.phone AS employee_phone, d.name AS department, sa.adjustment_sunday_date, sa.adjustment_status
      FROM leave_requests lr
      JOIN employees e ON e.id = lr.emp_id
      JOIN departments d ON d.id = e.department_id
      LEFT JOIN sunday_leave_adjustments sa ON sa.leave_request_id = lr.id
    `;
    const params = [];
    const conditions = [];
    
    if (req.user.role === 'employee') {
      conditions.push('lr.emp_id = ?');
      params.push(req.user.employeeId);
    } else if (emp_id) {
      conditions.push('lr.emp_id = ?');
      params.push(emp_id);
    }
    if (status) { conditions.push('lr.status = ?'); params.push(status); }
    if (year) { conditions.push('strftime("%Y", lr.start_date) = ?'); params.push(year); }
    if (month) { conditions.push('strftime("%m", lr.start_date) = ?'); params.push(month.padStart(2, '0')); }
    
    if (conditions.length > 0) {
      sql += ' WHERE ' + conditions.join(' AND ');
    }
    sql += ' ORDER BY lr.created_at DESC';
    
    const rows = db.prepare(sql).all(...params);
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/leave/apply', (req, res) => {
  try {
    let { emp_id, leave_type, start_date, end_date, half_day, reason } = req.body;
    
    if (req.user.role === 'employee') {
      emp_id = req.user.employeeId;
    }
    if (!emp_id || !leave_type || !start_date || !end_date || reason === undefined) {
      return res.status(400).json({ success: false, error: 'All fields (emp_id, leave_type, start_date, end_date, reason) are required' });
    }
    if (req.user.role === 'employee' && emp_id !== req.user.employeeId) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    
    if (!['Casual Leave','Emergency Leave','Additional Leave','Comp Off','Loss of Pay'].includes(leave_type)) {
      return res.status(400).json({ success: false, error: 'leave_type must be Casual Leave, Emergency Leave, Additional Leave, Comp Off, or Loss of Pay' });
    }
    
    if (start_date > end_date) {
      return res.status(400).json({ success: false, error: 'start_date must be before or equal to end_date' });
    }
    
    if (!reason.trim()) {
      return res.status(400).json({ success: false, error: 'reason cannot be empty' });
    }
    
    if (half_day && start_date !== end_date) {
      return res.status(400).json({ success: false, error: 'Half day can only be applied for a single day' });
    }
    
    const startDate = new Date(start_date);
    if (startDate.getDay() === 0 && start_date === end_date) {
      return res.status(400).json({ success: false, error: 'Cannot apply leave on Sunday — it is a non-working day' });
    }
    
    const daysRequested = half_day ? 0.5 : countWorkingDays(start_date, end_date);

    const adjustment_required = !!req.body.adjustment_required;
    const adjustment_sunday_date = req.body.adjustment_sunday_date || null;
    
    // For Comp Off requests, ensure user has comp-off credits (do not touch leave_balances)
    if (leave_type === 'Comp Off') {
      const compAvailable = db.prepare(`SELECT IFNULL(SUM(credit),0) AS s FROM comp_off_earnings WHERE emp_id = ? AND year = ? AND used_for_adjustment = 0`).get(emp_id, currentYear).s || 0;
      if (compAvailable < daysRequested) {
        return res.status(400).json({ success: false, error: `Insufficient Comp Off balance. You have ${compAvailable} day(s) available.` });
      }
    }

    // If adjustment_required requested for CL/EL, create sunday_leave_adjustments and do not deduct balances now
    if (adjustment_required && (leave_type === 'Casual Leave' || leave_type === 'Emergency Leave')) {
      if (!adjustment_sunday_date) {
        return res.status(400).json({ success: false, error: 'adjustment_sunday_date is required when adjustment_required is true' });
      }
      if (!isSunday(adjustment_sunday_date)) {
        return res.status(400).json({ success: false, error: 'adjustment_sunday_date must be a Sunday' });
      }
    }
    
    const empData = db.prepare('SELECT * FROM employees WHERE id = ?').get(emp_id);
    if (!empData) {
      return res.status(404).json({ success: false, error: 'Employee not found' });
    }
    const eligibility = getLeaveEligibility(empData);
    if (!eligibility.leave_eligible && /^(Casual Leave|Emergency Leave|Additional Leave)$/i.test(leave_type)) {
      leave_type = 'Loss of Pay';
      const probationSuffix = 'Probation - Loss of Pay';
      if (!reason.includes(probationSuffix)) {
        reason = reason ? `${reason} (${probationSuffix})` : probationSuffix;
      }
    }
    const requestId = 'LR' + Date.now();
    const today = new Date().toISOString().slice(0, 10);
    
    db.prepare(`
      INSERT INTO leave_requests (id, emp_id, emp_name, leave_type, start_date, end_date, half_day, days_requested, reason, status, submitted, adjustment_required, adjustment_sunday_date)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, ?)
    `).run(requestId, emp_id, empData.name, leave_type, start_date, end_date, half_day ? 1 : 0, daysRequested, reason, today, adjustment_required ? 1 : 0, adjustment_sunday_date);

    if (adjustment_required && (leave_type === 'Casual Leave' || leave_type === 'Emergency Leave')) {
      db.prepare(`
        INSERT INTO sunday_leave_adjustments (emp_id, leave_request_id, leave_type, adjustment_sunday_date, adjustment_status)
        VALUES (?, ?, ?, ?, 'Pending')
      `).run(emp_id, requestId, leave_type, adjustment_sunday_date);
      auditLog('Employee', `Applied for ${leave_type} with Sunday adjustment on ${adjustment_sunday_date}`, 'create', emp_id);
      processSundayAdjustment(emp_id, adjustment_sunday_date);
    } else if (leave_type === 'Comp Off') {
      auditLog('Employee', `Applied for Comp Off`, 'create', emp_id);
    } else {
      auditLog('Employee', `Applied for ${leave_type}`, 'create', emp_id);
    }
    
    const request = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(requestId);
    res.status(201).json({ success: true, data: request });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/leave/requests/:id/approve', async (req, res) => {
  try {
    const { id } = req.params;
    const { processed_by, adjust_against_sunday, adjustment_sunday_date, approve_as_lop } = req.body;

    if (!processed_by) {
      return res.status(400).json({ success: false, error: 'processed_by is required' });
    }

    const request = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(id);
    if (!request) {
      return res.status(404).json({ success: false, error: 'Leave request not found' });
    }
    
    if (request.status !== 'Pending') {
      return res.status(400).json({ success: false, error: 'Request already processed' });
    }

    let emailStatus = { ok: false, message: 'Email not attempted' };
    const approveAsLop = !!approve_as_lop;
    if (approveAsLop) { request.leave_type = 'Loss of Pay'; }

    if (adjust_against_sunday && request.leave_type === 'Comp Off') {
      return res.status(400).json({ success: false, error: 'Comp Off requests cannot be adjusted against Sunday work' });
    }

    const pendingAdj = db.prepare('SELECT * FROM sunday_leave_adjustments WHERE leave_request_id = ?').get(id);
    const shouldRemainPending = !approveAsLop && (request.adjustment_required || pendingAdj);

    if (adjust_against_sunday) {
      if (!adjustment_sunday_date) {
        return res.status(400).json({ success: false, error: 'adjustment_sunday_date is required when adjust_against_sunday is true' });
      }
      if (!isSunday(adjustment_sunday_date)) {
        return res.status(400).json({ success: false, error: 'adjustment_sunday_date must be a Sunday' });
      }
      db.prepare(`
        INSERT OR REPLACE INTO sunday_leave_adjustments (emp_id, leave_request_id, leave_type, adjustment_sunday_date, adjustment_status)
        VALUES (?, ?, ?, ?, 'Pending')
      `).run(request.emp_id, id, request.leave_type, adjustment_sunday_date);
      db.prepare(`UPDATE leave_requests SET processed_by = ?, processed_at = datetime('now') WHERE id = ?`).run(processed_by, id);
      auditLog('Admin', `Approval marked pending adjustment for ${id}`, 'update', id);
      processSundayAdjustment(request.emp_id, adjustment_sunday_date);
      const updated = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(id);
      return res.json({ success: true, data: updated });
    }

    if (shouldRemainPending) {
      const sundayDateToCheck = adjustment_sunday_date || (pendingAdj && pendingAdj.adjustment_sunday_date);
      if (pendingAdj && adjustment_sunday_date) {
        if (!isSunday(adjustment_sunday_date)) {
          return res.status(400).json({ success: false, error: 'adjustment_sunday_date must be a Sunday' });
        }
        db.prepare(`UPDATE sunday_leave_adjustments SET adjustment_sunday_date = ? WHERE id = ?`).run(adjustment_sunday_date, pendingAdj.id);
      }
      db.prepare(`UPDATE leave_requests SET processed_by = ?, processed_at = datetime('now') WHERE id = ?`).run(processed_by, id);
      auditLog('Admin', `Marked leave request ${id} pending Sunday adjustment`, 'update', id);
      if (sundayDateToCheck) {
        processSundayAdjustment(request.emp_id, sundayDateToCheck);
      }
      const updated = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(id);
      return res.json({ success: true, data: updated });
    }

    // Pre-check balance before approving, so failed approvals do not change status.
    if (request.leave_type === 'Casual Leave' || request.leave_type === 'Emergency Leave') {
      const balCheck = db.prepare(`SELECT available FROM leave_balances WHERE emp_id = ? AND leave_type = ? AND year = ?`).get(request.emp_id, request.leave_type, currentYear);
      if (balCheck && Number(balCheck.available) < Number(request.days_requested)) {
        return res.status(400).json({ success: false, error: `Insufficient ${request.leave_type} balance. Ask employee to apply as Loss of Pay.` });
      }
    }

    db.prepare(`
      UPDATE leave_requests SET status = 'Approved', leave_type = ?, processed_by = ?, processed_at = datetime('now')
      WHERE id = ?
    `).run(request.leave_type, processed_by, id);

    // Send approval email. Approval must remain saved even if email fails.
    try {
      const employee = db.prepare(`
        SELECT email, name
        FROM employees
        WHERE id = ?
      `).get(request.emp_id);

      if (employee && employee.email) {
        emailStatus = await sendLeaveEmail({
          to: employee.email,
          subject: 'Leave Request Approved',
          body: `Dear ${employee.name},

Your leave request has been approved.

Leave Type: ${request.leave_type}${approveAsLop ? ' (converted by manager from paid leave request)' : ''}
From: ${request.start_date}
To: ${request.end_date}

Regards,
Coral Marine Services`
        });
      } else {
        emailStatus = { ok: false, message: 'Employee email not available' };
      }
      console.log('Approval Email:', emailStatus);
    } catch (e) {
      console.error('Approval email failed:', e && e.stack ? e.stack : e);
      emailStatus = { ok: false, message: e && e.message ? e.message : 'Email failed' };
    }

    if (request.leave_type === 'Comp Off') {
      const consumed = consumeCompOffForLeave(request.emp_id, request.days_requested, id);
      if (!consumed) {
        return res.status(400).json({ success: false, error: 'Insufficient Comp Off credits to approve this request' });
      }
      let cur = new Date(request.start_date);
      const endd = new Date(request.end_date);
      while (cur <= endd) {
        if (cur.getDay() !== 0) {
          const dateStr = cur.toISOString().slice(0,10);
          db.prepare(`INSERT OR REPLACE INTO attendance (emp_id, att_date, status, reason, source, updated_at) VALUES (?, ?, 'Comp Off', ?, 'Comp Off', datetime('now'))`).run(request.emp_id, dateStr, request.reason || null);
        }
        cur.setDate(cur.getDate() + 1);
      }
    } else if (request.leave_type === 'Additional Leave') {
      // Additional Leave is earned by working Sundays. Do not deduct CL/EL tables; frontend calculates available Sunday credits.
      let current = new Date(request.start_date);
      const end = new Date(request.end_date);
      while (current <= end) {
        if (current.getDay() !== 0) {
          const dateStr = current.toISOString().slice(0, 10);
          db.prepare(`
            INSERT OR REPLACE INTO attendance (emp_id, att_date, status, reason, source, updated_at)
            VALUES (?, ?, 'Additional Leave', ?, 'Additional Leave', datetime('now'))
          `).run(request.emp_id, dateStr, request.reason || null);
        }
        current.setDate(current.getDate() + 1);
      }
    } else if (request.leave_type === 'Loss of Pay') {
      // LOP / salary deduction leave: do not deduct CL/EL balance. Mark attendance as Unpaid Leave.
      let current = new Date(request.start_date);
      const end = new Date(request.end_date);
      while (current <= end) {
        if (current.getDay() !== 0) {
          const dateStr = current.toISOString().slice(0, 10);
          db.prepare(`
            INSERT OR REPLACE INTO attendance (emp_id, att_date, status, reason, source, updated_at)
            VALUES (?, ?, 'Unpaid Leave', ?, 'Loss of Pay', datetime('now'))
          `).run(request.emp_id, dateStr, request.reason || null);
        }
        current.setDate(current.getDate() + 1);
      }
    } else if (request.leave_type === 'Casual Leave' || request.leave_type === 'Emergency Leave') {
      const bal = db.prepare(`SELECT available FROM leave_balances WHERE emp_id = ? AND leave_type = ? AND year = ?`).get(request.emp_id, request.leave_type, currentYear);
      if (bal && Number(bal.available) < Number(request.days_requested)) {
        return res.status(400).json({ success: false, error: `Insufficient ${request.leave_type} balance. Ask employee to apply as Loss of Pay.` });
      }
      db.prepare(`
        UPDATE leave_balances SET used = used + ?, available = available - ?, updated_at = datetime('now')
        WHERE emp_id = ? AND leave_type = ? AND year = ?
      `).run(request.days_requested, request.days_requested, request.emp_id, request.leave_type, currentYear);
      let current = new Date(request.start_date);
      const end = new Date(request.end_date);
      while (current <= end) {
        if (current.getDay() !== 0) {
          const dateStr = current.toISOString().slice(0, 10);
          db.prepare(`
            INSERT OR REPLACE INTO attendance (emp_id, att_date, status, reason, source, updated_at)
            VALUES (?, ?, ?, ?, 'Approved Leave', datetime('now'))
          `).run(request.emp_id, dateStr, request.leave_type, request.reason || null);
        }
        current.setDate(current.getDate() + 1);
      }
    }

    auditLog('Admin', `Approved leave request ${id}`, 'update', id);

    const updated = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(id);
    res.json({ success: true, data: updated, email: emailStatus });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/leave/requests/:id/reject', async (req, res) => {
  try {
    const { id } = req.params;
    const { processed_by, reject_reason } = req.body;
    
    if (!processed_by || !reject_reason || !reject_reason.trim()) {
      return res.status(400).json({ success: false, error: 'processed_by and reject_reason are required' });
    }
    
    const request = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(id);
    if (!request) {
      return res.status(404).json({ success: false, error: 'Leave request not found' });
    }
    
    if (request.status !== 'Pending') {
      return res.status(400).json({ success: false, error: 'Request already processed' });
    }

    let emailStatus = { ok: false, message: 'Email not attempted' };

    const pendingAdj = db.prepare('SELECT * FROM sunday_leave_adjustments WHERE leave_request_id = ?').get(id);
    if (pendingAdj) {
      db.prepare('UPDATE sunday_leave_adjustments SET adjustment_status = ? WHERE id = ?').run('Cancelled', pendingAdj.id);
    }
    
    db.prepare(`
      UPDATE leave_requests SET status = 'Rejected', processed_by = ?, reject_reason = ?, processed_at = datetime('now')
      WHERE id = ?
    `).run(processed_by, reject_reason, id);

    // Send rejection email. Rejection must remain saved even if email fails.
    try {
      const employee = db.prepare(`
        SELECT email, name
        FROM employees
        WHERE id = ?
      `).get(request.emp_id);

      if (employee && employee.email) {
        emailStatus = await sendLeaveEmail({
          to: employee.email,
          subject: 'Leave Request Rejected',
          body: `Dear ${employee.name},

Your leave request has been rejected.

Leave Type: ${request.leave_type}
From: ${request.start_date}
To: ${request.end_date}

Reason:
${reject_reason}

Regards,
Coral Marine Services`
        });
      } else {
        emailStatus = { ok: false, message: 'Employee email not available' };
      }
      console.log('Rejection Email:', emailStatus);
    } catch (e) {
      console.error('Rejection email failed:', e && e.stack ? e.stack : e);
      emailStatus = { ok: false, message: e && e.message ? e.message : 'Email failed' };
    }
    
    if ((request.leave_type === 'Casual Leave' || request.leave_type === 'Emergency Leave') && !request.adjustment_required) {
      db.prepare(`
        UPDATE leave_balances SET used = used - ?, available = available + ?, updated_at = datetime('now')
        WHERE emp_id = ? AND leave_type = ? AND year = ?
      `).run(request.days_requested, request.days_requested, request.emp_id, request.leave_type, currentYear);
    }
    
    auditLog('Admin', `Rejected leave request ${id}`, 'update', id);
    
    const updated = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(id);
    res.json({ success: true, data: updated, email: emailStatus });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GROUP 6b — BULK LEAVE IMPORT
// ═══════════════════════════════════════════════════════════════════════════

app.post('/api/leave/bulk', (req, res) => {
  try {
    const { records } = req.body;
    if (!Array.isArray(records)) {
      return res.status(400).json({ success: false, error: 'records must be an array' });
    }
    
    const saved = [];
    
    db.transaction(() => {
      for (const rec of records) {
        let emp_id = rec.emp_id || rec.empId;
        const emp_name = rec.emp_name || rec.empName || rec.name;
        
        // Resolve by name if no ID provided
        if (!emp_id && emp_name) {
          emp_id = resolveEmployeeId(emp_name, false);
        }
        
        if (!emp_id) {
          console.warn(`Skipping leave record: no employee ID or name found`);
          continue;
        }
        
        const leave_type = rec.leave_type || rec.leaveType || 'Casual Leave';
        const start_date = rec.start_date || rec.startDate || rec.date;
        const end_date = rec.end_date || rec.endDate || start_date;
        const reason = rec.reason || rec.remarks || null;
        
        if (!start_date) {
          console.warn(`Skipping leave record for ${emp_id}: no date provided`);
          continue;
        }
        
        // Create leave request
        const stmt = db.prepare(`
          INSERT INTO leave_requests (emp_id, leave_type, start_date, end_date, reason, status, submitted_by)
          VALUES (?, ?, ?, ?, ?, 'Pending', 'Bulk Import')
        `);
        stmt.run(emp_id, leave_type, start_date, end_date, reason);
        
        saved.push({ emp_id, leave_type, start_date, end_date });
      }
    });
    
    res.json({ success: true, data: { imported: saved.length, records: saved } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// IMPORT / EXPORT HISTORY
// ═══════════════════════════════════════════════════════════════════════════
app.get('/api/imports', (req, res) => {
  try {
    const rows = db.prepare(`SELECT * FROM import_batches ORDER BY imported_at DESC, id DESC`).all();
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/imports', (req, res) => {
  try {
    const { file_name, import_key, employee_count, attendance_count, leave_count, employee_ids } = req.body || {};
    if (!file_name || !import_key) return res.status(400).json({ success: false, error: 'file_name and import_key are required' });
    db.prepare(`
      INSERT OR REPLACE INTO import_batches (file_name, import_key, employee_count, attendance_count, leave_count, employee_ids, imported_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(
      String(file_name), String(import_key),
      Number(employee_count || 0), Number(attendance_count || 0), Number(leave_count || 0),
      JSON.stringify(Array.isArray(employee_ids) ? employee_ids : [])
    );
    const row = db.prepare('SELECT * FROM import_batches WHERE import_key = ?').get(String(import_key));
    auditLog('Admin', `Imported Excel file ${file_name}`, 'create', 'ImportExport', '', import_key);
    res.json({ success: true, data: row });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/imports/:id', (req, res) => {
  try {
    const batch = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(req.params.id);
    if (!batch) return res.status(404).json({ success: false, error: 'Import batch not found' });
    let empIds = [];
    try { empIds = JSON.parse(batch.employee_ids || '[]'); } catch(e) { empIds = []; }
    let attendanceDeleted = 0;
    let employeesDeleted = 0;
    db.transaction(() => {
      const attRes = db.prepare('DELETE FROM attendance WHERE source = ?').run(batch.import_key);
      attendanceDeleted = attRes.changes || 0;
      const delAdj = db.prepare('DELETE FROM sunday_leave_adjustments WHERE emp_id = ?');
      const delComp = db.prepare('DELETE FROM comp_off_earnings WHERE emp_id = ?');
      const delApprovals = db.prepare('DELETE FROM approvals WHERE emp_id = ?');
      const delLeaveReq = db.prepare('DELETE FROM leave_requests WHERE emp_id = ?');
      const delBal = db.prepare('DELETE FROM leave_balances WHERE emp_id = ?');
      const delAtt = db.prepare('DELETE FROM attendance WHERE emp_id = ?');
      const delEmp = db.prepare('DELETE FROM employees WHERE id = ?');
      empIds.forEach(id => {
        if (!id) return;
        delAdj.run(id); delComp.run(id); delApprovals.run(id); delLeaveReq.run(id); delBal.run(id); delAtt.run(id);
        const r = delEmp.run(id); employeesDeleted += (r.changes || 0);
      });
      db.prepare('DELETE FROM import_batches WHERE id = ?').run(req.params.id);
    });
    auditLog('Admin', `Deleted imported Excel file ${batch.file_name}`, 'delete', 'ImportExport', batch.import_key, 'Removed from SQLite');
    res.json({ success: true, data: { id: batch.id, attendanceDeleted, employeesDeleted } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GROUP 7 — DASHBOARD STATS
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/dashboard', (req, res) => {
  try {
    // Monthly dashboard:
    // query: year=YYYY&month=MM&department_id=...&emp_id=...&status=...
    // status filter is applied to attendance status buckets (Present/Late/Absent/...) and does NOT affect employee counts.
    const year = req.query.year ? String(req.query.year) : String(new Date().getFullYear());
    const month = req.query.month ? String(req.query.month).padStart(2, '0') : String(new Date().getMonth() + 1).padStart(2, '0');

    // Optional filters
    const department_id = req.query.department_id ? String(req.query.department_id) : '';
    const emp_id = req.query.emp_id ? String(req.query.emp_id) : '';
    const status = req.query.status ? String(req.query.status) : ''; // optional: match attendance.status exactly

    // Month date range
    const monthStart = `${year}-${month}-01`;
    const monthEnd = (() => {
      const lastDay = new Date(Number(year), Number(month), 0).toISOString().slice(0, 10);
      return lastDay;
    })();

    const activeEmployees = db.prepare('SELECT COUNT(*) AS c FROM employees WHERE status = "Active"').get().c;

    const empFilterJoin = (() => {
      const joinConditions = [];
      const params = [];

      if (department_id) {
        joinConditions.push('e.department_id = ?');
        params.push(department_id);
      }
      if (emp_id) {
        joinConditions.push('e.id = ?');
        params.push(emp_id);
      }

      const where = joinConditions.length ? (' AND ' + joinConditions.join(' AND ')) : '';
      return { where, params };
    })();

    // Status bucket mapping
    // - PresentDays: count status Present+Late
    // - AbsentDays: count status Absent
    // - EL/CL/LWP/CO/HD breakdown from attendance.status values
    // - Paid/Unpaid: mapped as Paid=Paid Leave, Unpaid=Unpaid Leave, plus LWP bucket for Loss of Pay
    const attendanceStatusExtraWhere = (() => {
      if (!status) return { sql: '', params: [] };
      return { sql: ' AND a.status = ?', params: [status] };
    })();

    const baseParams = [];
    // Build common SELECT for monthly aggregates
    const aggRow = db.prepare(`
      SELECT
        COUNT(*) AS totalAttendance,
        SUM(CASE WHEN a.status IN ('Present','Late') THEN 1 ELSE 0 END) AS presentDays,
        SUM(CASE WHEN a.status = 'Absent' THEN 1 ELSE 0 END) AS absentDays,

        -- Leave/work related buckets
        SUM(CASE WHEN a.status = 'Casual Leave' THEN 1 ELSE 0 END) AS clDays,
        SUM(CASE WHEN a.status = 'Emergency Leave' THEN 1 ELSE 0 END) AS elDays,
        SUM(CASE WHEN a.status = 'Loss of Pay' OR a.status = 'Loss Of Pay' THEN 1 ELSE 0 END) AS lwpDays,
        SUM(CASE WHEN a.status = 'Paid Leave' THEN 1 ELSE 0 END) AS paidDays,
        SUM(CASE WHEN a.status = 'Unpaid Leave' THEN 1 ELSE 0 END) AS unpaidDays,
        SUM(CASE WHEN a.status = 'Comp Off' THEN 1 ELSE 0 END) AS coDays,
        SUM(CASE WHEN a.status = 'Half Day' THEN 1 ELSE 0 END) AS hdDays,

        -- OnLeave (coarse): EL + CL + LWP + CO + paid/unpaid + WFH + Additional/Festival/Week Off
        SUM(CASE
          WHEN a.status IN ('Casual Leave','Emergency Leave','Loss of Pay','Loss Of Pay','Comp Off','Paid Leave','Unpaid Leave','WFH','Additional Leave','Festival Leave','Week Off')
          THEN 1 ELSE 0 END
        ) AS onLeaveDays

      FROM attendance a
      JOIN employees e ON e.id = a.emp_id
      WHERE strftime('%Y', a.att_date) = ?
        AND strftime('%m', a.att_date) = ?
        ${empFilterJoin.where}
        ${attendanceStatusExtraWhere.sql}
    `).get(
      year,
      month,
      ...empFilterJoin.params,
      ...attendanceStatusExtraWhere.params
    );

    const monthlyBreakdown = {
      totalAttendance: Number(aggRow.totalAttendance || 0),
      presentDays: Number(aggRow.presentDays || 0),
      absentDays: Number(aggRow.absentDays || 0),

      elDays: Number(aggRow.elDays || 0),
      clDays: Number(aggRow.clDays || 0),
      lwpDays: Number(aggRow.lwpDays || 0),
      coDays: Number(aggRow.coDays || 0),
      hdDays: Number(aggRow.hdDays || 0),

      paidDays: Number(aggRow.paidDays || 0),
      unpaidDays: Number(aggRow.unpaidDays || 0),
      onLeaveDays: Number(aggRow.onLeaveDays || 0)
    };

    // Employee-wise ranking:
    // daysCompleted = working days between join_date and monthEnd (Mon-Sat). Exclude employees with null join_date (will yield 0).
    // Use leave eligibility / probation is not applied here; only days completed.
    const empRows = db.prepare(`
      SELECT
        e.id AS emp_id,
        e.name AS emp_name,
        d.name AS department,
        g.title AS designation,
        e.join_date AS join_date,
        COUNT(a.rec_id) AS attendanceDaysMarked,
        SUM(CASE WHEN a.status IN ('Present','Late') THEN 1 ELSE 0 END) AS presentDays,
        SUM(CASE WHEN a.status = 'Absent' THEN 1 ELSE 0 END) AS absentDays,
        SUM(CASE WHEN a.status = 'Casual Leave' THEN 1 ELSE 0 END) AS clDays,
        SUM(CASE WHEN a.status = 'Emergency Leave' THEN 1 ELSE 0 END) AS elDays,
        SUM(CASE WHEN a.status = 'Loss of Pay' OR a.status = 'Loss Of Pay' THEN 1 ELSE 0 END) AS lwpDays,
        SUM(CASE WHEN a.status = 'Comp Off' THEN 1 ELSE 0 END) AS coDays,
        SUM(CASE WHEN a.status = 'Half Day' THEN 1 ELSE 0 END) AS hdDays
      FROM employees e
      JOIN departments d ON d.id = e.department_id
      JOIN designations g ON g.id = e.designation_id
      LEFT JOIN attendance a
        ON a.emp_id = e.id
       AND strftime('%Y', a.att_date) = ?
       AND strftime('%m', a.att_date) = ?
       ${attendanceStatusExtraWhere.sql}
      WHERE 1=1
        ${empFilterJoin.where}
      GROUP BY e.id, e.name, d.name, g.title, e.join_date
      ORDER BY e.id
    `).all(
      year,
      month,
      ...empFilterJoin.params,
      ...attendanceStatusExtraWhere.params
    );

    // Compute daysCompleted in JS using countWorkingDays and join_date (Mon-Sat working model)
    const monthEndForCalc = monthEnd;
    const employees = empRows.map(r => {
      const joinRaw = r.join_date;
      const joinStr = joinRaw ? String(joinRaw).slice(0, 10) : '';
      let daysCompleted = 0;

      if (joinStr) {
        const effectiveStart = joinStr > monthStart ? joinStr : monthStart;
        if (effectiveStart <= monthEndForCalc) {
          daysCompleted = countWorkingDays(effectiveStart, monthEndForCalc);
        }
      }

      return {
        emp_id: r.emp_id,
        emp_name: r.emp_name,
        department: r.department,
        designation: r.designation,
        join_date: r.join_date,
        daysCompleted,
        attendanceDaysMarked: Number(r.attendanceDaysMarked || 0),
        presentDays: Number(r.presentDays || 0),
        absentDays: Number(r.absentDays || 0),
        elDays: Number(r.elDays || 0),
        clDays: Number(r.clDays || 0),
        lwpDays: Number(r.lwpDays || 0),
        coDays: Number(r.coDays || 0),
        hdDays: Number(r.hdDays || 0)
      };
    });

    // Sort for ranking charts: completed desc, then present desc
    employees.sort((a, b) => {
      if ((b.daysCompleted || 0) !== (a.daysCompleted || 0)) return (b.daysCompleted || 0) - (a.daysCompleted || 0);
      return (b.presentDays || 0) - (a.presentDays || 0);
    });

    const pendingApprovals = db.prepare(`SELECT COUNT(*) AS c FROM approvals WHERE status = 'Pending'`).get().c;
    const pendingLeaveRequests = db.prepare(`SELECT COUNT(*) AS c FROM leave_requests WHERE status = 'Pending'`).get().c;

    res.json({
      success: true,
      data: {
        year: Number(year),
        month: Number(month),
        monthStart,
        monthEnd,
        activeEmployees,
        monthlyBreakdown,
        employeeRanking: employees,

        // Keep some legacy fields for UI fallback
        generatedAt: new Date().toISOString(),
        pendingApprovals,
        pendingLeaveRequests
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GROUP 8 — SETTINGS
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/settings', (req, res) => {
  try {
    const rows = db.prepare('SELECT setting_key, setting_value FROM settings').all();
    const obj = {};
    rows.forEach(r => { obj[r.setting_key] = r.setting_value; });
    res.json({ success: true, data: obj });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/settings', (req, res) => {
  try {
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO settings (setting_key, setting_value, updated_by, updated_at)
      VALUES (?, ?, 'Admin', datetime('now'))
    `);
    Object.entries(req.body).forEach(([k, v]) => {
      stmt.run(k, String(v));
    });
    const rows = db.prepare('SELECT setting_key, setting_value FROM settings').all();
    const obj = {};
    rows.forEach(r => { obj[r.setting_key] = r.setting_value; });
    res.json({ success: true, data: obj });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GROUP 9 — AUDIT LOGS
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/audit', (req, res) => {
  try {
    let limit = req.query.limit ? parseInt(req.query.limit) : 100;
    limit = Math.min(limit, 500);
    
    let sql = 'SELECT * FROM audit_logs';
    const params = [];
    const conditions = [];
    
    if (req.query.type) { conditions.push('type = ?'); params.push(req.query.type); }
    if (req.query.actor) { conditions.push('actor = ?'); params.push(req.query.actor); }
    
    if (conditions.length > 0) {
      sql += ' WHERE ' + conditions.join(' AND ');
    }
    sql += ` ORDER BY logged_at DESC LIMIT ${limit}`;
    
    const rows = db.prepare(sql).all(...params);
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Backup status and manual backup trigger (admin protected)
app.get('/api/backup/status', (req, res) => {
  try {
    ensureBackupDirectory();
    const files = fs.readdirSync(backupDir)
      .filter(f => f.toLowerCase().endsWith('.db'))
      .sort()
      .reverse()
      .slice(0, 30);
    res.json({ success: true, data: { backupDir, latestFiles: files } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/backup/create', (req, res) => {
  try {
    const result = createDailyBackup('manual');
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/backup/email', async (req, res) => {
  try {
    const email = String(req.body?.email || process.env.BACKUP_EMAIL || '').trim();
    if (!email) return res.status(400).json({ success: false, error: 'Backup email address is required' });
    const result = createDailyBackup('manual-email');
    const emailStatus = await sendLeaveEmail({
      to: email,
      subject: `Coral Harmony HRMS Backup - ${result.fileName}`,
      body: `Dear Admin,

Please find attached the Coral Harmony HRMS database backup.

Backup File: ${result.fileName}
Backup Folder: ${result.backupDir}

Regards,
Coral Harmony HRMS`,
      attachments: [{ filename: result.fileName, path: result.file }]
    });
    res.json({ success: true, data: result, email: emailStatus, message: emailStatus.ok ? 'Backup created and emailed successfully' : `Backup created but email failed: ${emailStatus.message}` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GLOBAL ERROR HANDLERS
// ═══════════════════════════════════════════════════════════════════════════

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err.message);
  res.status(500).json({ success: false, error: err.message });
});

app.use((req, res) => {
  res.status(404).json({ success: false, error: `Route ${req.method} ${req.path} not found` });
});

// ═══════════════════════════════════════════════════════════════════════════
// START SERVER
// ═══════════════════════════════════════════════════════════════════════════

const PORT = process.env.PORT || 5000;
const HOST = process.env.HOST || '0.0.0.0';
initPromise.then(() => {
  startDailyBackupScheduler();
  app.listen(PORT, HOST, () => {
    console.log(`Coral Marine backend running at http://${HOST}:${PORT}`);
  });
}).catch(err => {
  console.error('Unable to start server because database initialization failed:', err);
  process.exit(1);
});
