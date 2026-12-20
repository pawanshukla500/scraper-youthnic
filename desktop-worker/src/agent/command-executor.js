'use strict';

/**
 * Executes web → desktop commands delivered by heartbeat (Protocol §4/§8):
 * run-task, login-marketplace, validate-session, sync-grant, flush-staging,
 * check-update. Each execution returns {status:'done'|'failed', result};
 * secret-looking values are stripped by the server on store, and results
 * here never include credentials or cookies.
 */

const COMMANDS = ['run-task', 'login-marketplace', 'validate-session', 'sync-grant', 'flush-staging', 'check-update'];

async function executeCommand(command, deps = {}) {
  const { cronManager, stagingManager, githubUpdater, agentClient, marketplaceAuth, applyRemoteGrant, log = () => {} } = deps;
  // Heartbeat commands carry {id, command, payload}; deps.payload overrides for tests/callers.
  const payload = (deps.payload && typeof deps.payload === 'object' ? deps.payload : command?.payload) || {};
  const name = command?.command;
  try {
    switch (name) {
      case 'run-task': {
        const task = String(payload.task || '');
        if (!cronManager || typeof cronManager.runTaskManually !== 'function') {
          return { status: 'failed', result: { error: 'Scheduler not wired' } };
        }
        // Manual runs bypass the distributed run-once claim (Protocol §5).
        const outcome = await cronManager.runTaskManually(task, 'web-command');
        return { status: 'done', result: { task, outcome: outcome || null } };
      }
      case 'login-marketplace': {
        const marketplace = String(payload.marketplace || '');
        if (!marketplaceAuth) return { status: 'failed', result: { error: 'Marketplace auth not wired' } };
        // auto (default): try the automatic login, fall back to a visible window for the operator;
        // manual: skip the automatic attempt; never-manual: unattended - fail rather than open a window.
        const mode = String(payload.mode || 'auto');
        const session = await marketplaceAuth.ensureSession({
          marketplace,
          allowManual: mode !== 'never-manual',
          skipAuto: mode === 'manual',
          headless: false,
          notify: (msg) => log('warn', `[${marketplace}] ${msg}`),
          updatedByDevice: agentClient?.deviceId,
        });
        return {
          status: session.ok ? 'done' : 'failed',
          result: { marketplace, state: session.state, method: session.method, cookieCount: session.cookieCount },
        };
      }
      case 'validate-session': {
        const marketplace = String(payload.marketplace || '');
        if (!marketplaceAuth) return { status: 'failed', result: { error: 'Marketplace auth not wired' } };
        if (typeof marketplaceAuth.validateSession === 'function') {
          const validated = await marketplaceAuth.validateSession(marketplace, {
            notify: (m) => log('info', m),
            updatedByDevice: agentClient?.deviceId,
          });
          const { page, ...rest } = validated;
          void page;
          return { status: validated.ok ? 'done' : 'failed', result: { marketplace, ...rest } };
        }
        const status = await marketplaceAuth.getSessionStatus(marketplace);
        return { status: status.state === 'valid' ? 'done' : 'failed', result: { marketplace, ...status } };
      }
      case 'sync-grant': {
        if (!agentClient) return { status: 'failed', result: { error: 'Agent client not wired' } };
        const grant = await agentClient.fetchGrant();
        if (typeof applyRemoteGrant === 'function') applyRemoteGrant(grant);
        return { status: 'done', result: { grantVersion: grant.grantVersion || null } };
      }
      case 'flush-staging': {
        if (!stagingManager) return { status: 'failed', result: { error: 'Staging manager not wired' } };
        const outcome = await stagingManager.flushPendingStagedData((m) => log('info', m));
        return { status: 'done', result: outcome || {} };
      }
      case 'check-update': {
        if (!githubUpdater) return { status: 'failed', result: { error: 'Updater not wired' } };
        const update = await githubUpdater.checkForUpdates();
        return {
          status: 'done',
          result: { hasUpdate: Boolean(update?.hasUpdate), releaseTag: update?.releaseTag || null },
        };
      }
      default:
        return { status: 'failed', result: { error: `Unknown command: ${name || '(empty)'}` } };
    }
  } catch (err) {
    log('error', `Command ${name} failed: ${err.message}`);
    return { status: 'failed', result: { error: err.message } };
  }
}

module.exports = { executeCommand, COMMANDS };
