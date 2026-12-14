// Starts a script's clock at a fixed time, for tests that run a script as its own process.
// In-process tests pass `now`, but the command line reads the real clock, so a sample
// deadline in the test data eventually passes and the test fails on a date, not a bug.
// (The questions test began failing on December 11, 2026, its sample questions deadline.)
//
// Use: spawnSync(process.execPath, [...fixedClockArgs(), script, ...], { env: fixedClockEnv(NOW, env) }).
// Time still moves forward from that start, so timeouts and elapsed times behave normally.

const SELF = import.meta.url;

/** Node arguments that load this file before the script. */
export function fixedClockArgs() {
  return ['--import', SELF];
}

/** The child's environment, plus the start time it should see. */
export function fixedClockEnv(now, env = process.env) {
  return { ...env, ISA_TEST_FIXED_NOW: new Date(now).toISOString() };
}

// Only a child started with fixedClockArgs() shifts its clock. A test file that imports
// this module for the two helpers above keeps the real one.
const start = Date.parse(process.env.ISA_TEST_FIXED_NOW || '');
if (Number.isFinite(start) && process.execArgv.includes(SELF)) {
  const RealDate = Date;
  const offset = start - RealDate.now();
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(RealDate.now() + offset);
    }

    static now() {
      return RealDate.now() + offset;
    }
  };
}
