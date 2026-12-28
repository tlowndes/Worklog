// Copies the shared address page into the desktop app so electron-builder can package it.
const fs = require('fs');
const path = require('path');
const src = path.join(__dirname, '..', '..', 'shared');
const dest = path.join(__dirname, '..', 'shared');
fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, { recursive: true });
