/**
 * Greeting helper — demonstrates module linking inside the package.
 * The relative require is rewritten to "apex:src/lib/greeter.ajs" at build time.
 */

/**
 * @param {string} name
 * @returns {string}
 */
function greet(name) {
  const cleaned = String(name || 'developer').trim();
  return `Hello, ${cleaned}! Welcome to APEXEND.`;
}

module.exports = { greet };
