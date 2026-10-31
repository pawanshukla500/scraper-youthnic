'use strict';
const fs = require('fs');
const path = require('path');

function walk(dir) {
  let results = [];
  const list = fs.readdirSync(dir);
  list.forEach(file => {
    const full = path.join(dir, file);
    const stat = fs.statSync(full);
    if (stat && stat.isDirectory()) {
      if (!file.startsWith('.') && file !== 'node_modules') {
        results = results.concat(walk(full));
      }
    } else if (file.endsWith('.js')) {
      results.push(full);
    }
  });
  return results;
}

const files = walk('src').concat(walk('desktop-worker/src'));

console.log(`Scanning ${files.length} JavaScript files for potential SQL string interpolations...`);

const suspicious = [];

files.forEach(f => {
  const code = fs.readFileSync(f, 'utf8');
  const lines = code.split('\n');
  lines.forEach((line, idx) => {
    // Check if line contains .query( or query(` with ${
    if (line.includes('.query(') || line.includes('query(`')) {
      // Look for template variable interpolation inside SQL queries
      if (line.includes('${') && (line.includes('SELECT') || line.includes('INSERT') || line.includes('UPDATE') || line.includes('DELETE') || line.includes('FROM') || line.includes('WHERE'))) {
        suspicious.push({ file: f, line: idx + 1, code: line.trim() });
      }
    }
  });
});

console.log(`Found ${suspicious.length} direct interpolation lines:`);
suspicious.forEach(s => {
  console.log(`[${s.file}:${s.line}] ${s.code}`);
});
