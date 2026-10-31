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
const findings = [];

files.forEach(f => {
  const code = fs.readFileSync(f, 'utf8');
  // Match any query(`...`) or query("...") where template literals are used
  const regex = /query\s*\(\s*`([^`]+)`/g;
  let match;
  while ((match = regex.exec(code)) !== null) {
    const sql = match[1];
    // Check if ${...} is inside sql
    const varMatches = sql.match(/\$\{([^}]+)\}/g);
    if (varMatches) {
      varMatches.forEach(vm => {
        const inner = vm.slice(2, -1).trim();
        // ignore safe parameter index constructions like $${params.length} or $${sets.length}
        if (!inner.includes('params.length') && !inner.includes('sets.length') && !inner.includes('fields.length') && !inner.includes('whereSql') && !inner.includes('sets.join') && !inner.includes('fields.join')) {
          findings.push({ file: f, variable: vm, snippet: sql.slice(0, 100).replace(/\s+/g, ' ') });
        }
      });
    }
  }
});

console.log(`Found ${findings.length} dynamic SQL interpolations:`);
findings.forEach(f => {
  console.log(`[${f.file}] ${f.variable} in: ${f.snippet}`);
});
