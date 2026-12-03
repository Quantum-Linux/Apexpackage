/**
 * APEX Sample App entry point.
 * Compiled to src/main.ajs by APEX PACKAGE, then executed by APEX Runtime.
 */
const { greet } = require('./lib/greeter.js');
const config = require('../config/app.json');

/**
 * @param {{ name?: string, shout?: boolean }} [args]
 */
function run(args) {
  const settings = config;
  const name = (args && args.name) || settings.defaultUser || 'APEX developer';
  const message = greet(name);
  return {
    message: (args && args.shout) ? message.toUpperCase() : message,
    theme: settings.theme,
    version: settings.release,
    features: settings.features,
    resources: __apex.listResources(),
    app: __apex.app,
  };
}

module.exports = { run };
