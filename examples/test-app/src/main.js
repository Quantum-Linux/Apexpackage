/**
 * APEX Test App entry point.
 *
 * This tiny app is a smoke test for the APEX PACKAGE pipeline and runtime.
 * Build it, then run it: if it returns a report with `ok: true`, module
 * linking, JSON config bundling, resource packaging and the runtime sandbox
 * all work in your environment.
 */
const checks = require('./lib/checks.js');
const config = require('../config/test.json');

/**
 * @param {{ name?: string }} [args]
 */
function run(args) {
  const resources = __apex.listResources();
  const results = [
    checks.moduleLink(),
    checks.jsonConfig(config),
    checks.resources(resources),
    checks.runtime(__apex),
  ];

  const report = {
    ok: results.every((r) => r.pass),
    name: 'APEX Test App',
    greeting: `Hello${args && args.name ? `, ${args.name}` : ''}!`,
    generatedAt: new Date().toISOString(),
    app: __apex.app,
    runtime: __apex.runtime,
    capabilities: __apex.capabilities,
    resources,
    config,
    checks: results,
  };

  __apex.log(`APEX test app: ${report.ok ? 'PASS' : 'FAIL'}`);
  return report;
}

module.exports = { run };
