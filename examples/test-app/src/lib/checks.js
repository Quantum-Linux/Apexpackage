/**
 * Self-test checks.
 *
 * Each check returns { name, pass, detail }. A relative require from
 * main.js proves that the build linked package-local modules correctly.
 */

function moduleLink() {
  return {
    name: 'module-link',
    pass: true,
    detail: 'relative module ./lib/checks.js resolved inside the package',
  };
}

function jsonConfig(config) {
  const ok = Boolean(config) && config.name === 'apex-test-app' && Array.isArray(config.features);
  return {
    name: 'json-config',
    pass: ok,
    detail: ok ? `loaded ${config.name}@${config.version}` : 'config missing expected fields',
  };
}

function resources(list) {
  const count = Array.isArray(list) ? list.length : 0;
  const hasMarkup = Array.isArray(list) && list.some((r) => String(r).endsWith('.AML'));
  return {
    name: 'resources',
    pass: count > 0 && hasMarkup,
    detail: `${count} resource(s) packaged${hasMarkup ? ', markup present' : ', no markup'}`,
  };
}

function runtime(api) {
  const ok = Boolean(api && api.app && api.app.id && api.runtime && api.runtime.version);
  return {
    name: 'runtime-api',
    pass: ok,
    detail: ok ? `__apex bound to ${api.app.id}` : '__apex runtime API not available',
  };
}

module.exports = { moduleLink, jsonConfig, resources, runtime };
