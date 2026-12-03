/**
 * runtime-adapter/index.js — public runtime surface.
 *
 * ```js
 * import { loadApexApp, executeApexApp } from 'apex-package/runtime-adapter';
 * const app = await loadApexApp({ url: 'https://apex-cloud.../runtime/com.example.app', token });
 * const run = executeApexApp(app);
 * ```
 */
export { loadApexApp, executeApexApp, RUNTIME_VERSION, RUNTIME_TYPE } from './apex-runtime.js';
export { readAml, readAmlTree } from './aml-bridge.js';
export { readApexPackage, inspectPackage, extractPackageEntries } from '../packager/apex-reader.js';
