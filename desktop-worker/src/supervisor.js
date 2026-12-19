'use strict';

/**
 * Tiny process supervisor so the engine can restart itself (for example after the server grants a different
 * database connection, which the scraper modules only read at start-up).
 *
 * server.js, when run directly, spawns itself as a child with FDW_SUPERVISED=1. A child that exits with
 * RESTART_EXIT_CODE is started again; any other exit code ends the supervisor with the same code. The
 * desktop shell kills the process tree (taskkill /T), and a child also exits when its supervisor goes away.
 */

const { spawn } = require('child_process');

const RESTART_EXIT_CODE = 75;
const MAX_RESTARTS_PER_MINUTE = 5;

function shouldSupervise(env = process.env) {
  return env.FDW_SUPERVISED !== '1' && env.DESKTOP_NO_SUPERVISOR !== '1' && env.DESKTOP_NO_AUTOSTART !== '1';
}

/** @returns {{ stop: Function, child: () => import('child_process').ChildProcess | null }} */
function supervise(script, { args = process.argv.slice(2), env = process.env, log = console.log, exit = process.exit } = {}) {
  let child = null;
  let stopping = false;
  let starts = [];

  function start() {
    child = spawn(process.execPath, [script, ...args], {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: { ...env, FDW_SUPERVISED: '1' },
    });
    child.on('exit', (code, signal) => {
      child = null;
      if (stopping) return exit(code == null ? 0 : code);
      if (code === RESTART_EXIT_CODE) {
        const now = Date.now();
        starts = starts.filter((t) => now - t < 60_000);
        starts.push(now);
        if (starts.length > MAX_RESTARTS_PER_MINUTE) {
          log('[SUPERVISOR] The engine asked to restart too often; giving up.');
          return exit(1);
        }
        log('[SUPERVISOR] Restarting the engine…');
        return setTimeout(start, 400);
      }
      return exit(code == null ? (signal ? 1 : 0) : code);
    });
  }

  function stop(signal = 'SIGTERM') {
    stopping = true;
    if (child) {
      try { child.kill(signal); } catch (_) { /* already gone */ }
    } else {
      exit(0);
    }
  }

  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => stop(sig));
  start();
  return { stop, child: () => child };
}

/** Call in the supervised child: exit when the supervisor's IPC channel closes (the supervisor died). */
function exitWithSupervisor() {
  if (process.env.FDW_SUPERVISED === '1' && typeof process.on === 'function') {
    process.on('disconnect', () => process.exit(0));
  }
}

module.exports = { RESTART_EXIT_CODE, shouldSupervise, supervise, exitWithSupervisor };
