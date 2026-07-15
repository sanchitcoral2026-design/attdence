const fs = require('fs');
const path = require('path');

const env = fs.existsSync('.env')
  ? fs.readFileSync('.env', 'utf8').split('\n').reduce((acc, line) => {
      const idx = line.indexOf('=');
      if (idx === -1) return acc;
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      if (key) acc[key] = value;
      return acc;
    }, {})
  : {};

const sheetId = env.GOOGLE_LEAVE_SHEET_ID || '1RjJERcFkDZAlMWzmOH1qtYfXaVwqfbGfirlqXY';
const gid = env.GOOGLE_LEAVE_SHEET_GID || '886953498';
const url = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;

async function fetchText(url) {
  if (typeof fetch !== 'function') {
    throw new Error('Global fetch not available');
  }
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Google Sheet fetch failed (${res.status})`);
  return await res.text();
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
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        quoted = true;
      } else if (ch === ',') {
        row.push(cell);
        cell = '';
      } else if (ch === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else if (ch !== '\r') {
        cell += ch;
      }
    }
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}

function findField(obj, keys) {
  const target = keys.map(k => String(k || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
  for (const [k, v] of Object.entries(obj)) {
    const norm = String(k || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (target.includes(norm)) return String(v || '').trim();
  }
  return '';
}

(async () => {
  try {
    console.log('Fetching sheet from', url);
    const text = await fetchText(url);
    const rows = parseCsv(text);
    console.log('Row count:', rows.length);
    if (rows.length === 0) return;
    const headers = rows[0].map(h => String(h || '').trim());
    console.log('Headers:', JSON.stringify(headers));
    const recs = rows.slice(1).map((r, idx) => {
      const rec = {};
      headers.forEach((h, i) => { rec[h] = r[i] || ''; });
      return rec;
    });
    const matches = recs.filter(rec => {
      const empId = findField(rec, ['Employee Id', 'Employee ID', 'Emp Id', 'Emp ID']).toUpperCase().replace(/\s+/g, '');
      const email = findField(rec, ['Employee Email', 'Email', 'Email Address', 'Employee Mail']);
      return empId === 'EMP041' || email.toLowerCase().includes('dalvisanchit15@gmail.com');
    });
    console.log('Matches:', matches.length);
    matches.forEach((rec, idx) => {
      console.log('Match', idx + 1, JSON.stringify(rec, null, 2));
    });
  } catch (err) {
    console.error('ERROR', err && err.stack ? err.stack : err);
  }
})();
