#!/usr/bin/env node
// Reset a Worklog password from the server, without recovery codes or email.
// Example: docker exec worklog node scripts/reset-password.js admin 'new-password-here'
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const MIN_PASSWORD = 8;

function usage() {
  console.error('Usage: node scripts/reset-password.js <username> <new-password> [--disable-2fa]');
  console.error('   or: NEW_PASSWORD=... node scripts/reset-password.js <username> [--disable-2fa]');
  process.exit(1);
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

const disable2fa = process.argv.includes('--disable-2fa');
const args = process.argv.slice(2).filter((a) => a !== '--disable-2fa');
const username = String(args[0] || '').trim();
const password = String(args[1] || process.env.NEW_PASSWORD || '');
if (!username || !password) usage();
if (password.length < MIN_PASSWORD) {
  console.error(`Password must be at least ${MIN_PASSWORD} characters`);
  process.exit(1);
}

const dbPath = path.join(DATA_DIR, 'worklog.db');
if (!fs.existsSync(dbPath)) {
  console.error(`No database at ${dbPath}`);
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys = ON');
const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!cols.includes('session_gen')) db.exec('ALTER TABLE users ADD COLUMN session_gen INTEGER NOT NULL DEFAULT 0');

const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
if (!user) {
  console.error(`No user named "${username}"`);
  db.close();
  process.exit(1);
}

if (disable2fa) {
  db.prepare('UPDATE users SET password_hash = ?, session_gen = session_gen + 1, totp_enabled = 0, totp_secret = NULL WHERE id = ?')
    .run(hashPassword(password), user.id);
} else {
  db.prepare('UPDATE users SET password_hash = ?, session_gen = session_gen + 1 WHERE id = ?')
    .run(hashPassword(password), user.id);
}
db.close();

console.log(`Password reset for "${user.username}". Existing sessions are signed out.`);
if (disable2fa) console.log('Two-step login is now off for this user.');
else if (user.totp_enabled) console.log('Two-step login is still on. They will need their authenticator after the new password.');
