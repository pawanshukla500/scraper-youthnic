'use strict';

/**
 * Human-paced login sequencing test (no browser).
 * Proves the login step machine runs strictly one step at a time:
 * order preserved, max in-flight page interaction is 1 (no flashing
 * parallel moves), nested runs are refused, and failures name the step.
 */

const assert = require('assert');
const { runStepsSequentially } = require('../src/scraper/login');

function mockPage() {
  const calls = [];
  let inFlight = 0;
  let maxFlight = 0;
  return {
    calls,
    stats: () => ({ maxFlight }),
    async touch(name) {
      calls.push(`start:${name}`);
      inFlight += 1;
      maxFlight = Math.max(maxFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;
      calls.push(`end:${name}`);
    },
  };
}

async function main() {
  // 1. Strict order + single flight
  const page = mockPage();
  const order = [];
  await runStepsSequentially(
    ['one', 'two', 'three'].map((n) => ({
      name: n,
      run: async () => {
        order.push(n);
        await page.touch(n);
      },
    })),
    {}
  );
  assert.deepStrictEqual(order, ['one', 'two', 'three']);
  assert.strictEqual(page.stats().maxFlight, 1, 'page calls must never overlap');
  assert.deepStrictEqual(
    page.calls,
    ['start:one', 'end:one', 'start:two', 'end:two', 'start:three', 'end:three'],
    'calls must be fully sequential, never interleaved'
  );

  // 2. Nested run refused (overlap prevented even programmatically)
  let nestedError = null;
  await runStepsSequentially(
    [
      {
        name: 'outer',
        run: async () => {
          try {
            await runStepsSequentially([{ name: 'inner', run: async () => {} }], {});
          } catch (e) {
            nestedError = e;
          }
        },
      },
    ],
    {}
  );
  assert.ok(nestedError && /already in progress/.test(nestedError.message), 'nested run must be refused');

  // 3. Failures name the step
  let stepError = null;
  try {
    await runStepsSequentially(
      [
        { name: 'email-ok', run: async () => {} },
        {
          name: 'go-to-password',
          run: async () => {
            throw new Error('password step never appeared after Next');
          },
        },
      ],
      {}
    );
  } catch (e) {
    stepError = e;
  }
  assert.ok(stepError && stepError.message.includes('"go-to-password"'), 'error must name the failed step: ' + stepError);

  // 4. Guard released after failure (next run works)
  await runStepsSequentially([{ name: 'solo', run: async () => {} }], {});

  console.log('Login sequencing: OK');
}

main().catch((err) => {
  console.error(`Login sequencing: FAIL - ${err.message}`);
  process.exit(1);
});
