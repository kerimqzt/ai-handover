/**
 * Tiny opt-in debug logger. Enabled with `AI_HANDOVER_DEBUG=1` or the CLI's
 * `--debug` flag. Writes to stderr only and never logs session contents,
 * only file names, counts and error messages.
 */

let enabled = /^(1|true|yes|on)$/i.test(process.env.AI_HANDOVER_DEBUG || '');

/** @param {boolean} on */
export function setDebug(on) {
  enabled = Boolean(on);
}

/** @returns {boolean} */
export function isDebug() {
  return enabled;
}

/**
 * @param {string} scope
 * @param {...unknown} args
 */
export function debug(scope, ...args) {
  if (!enabled) return;
  const parts = args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a)));
  process.stderr.write(`[ai-handover:${scope}] ${parts.join(' ')}\n`);
}
