import { trimValue, truncate, outputToText, toInputObject } from '../util/text.js';

/** @typedef {import('../schema.js').ToolCall} ToolCall */
/** @typedef {import('../schema.js').Message} Message */

/**
 * Build a trimmed tool call.
 * @param {string} name
 * @param {unknown} input
 * @param {{ maxInputString: number }} o
 * @returns {ToolCall}
 */
export function makeToolCall(name, input, o) {
  return { name: String(name || 'tool'), input: trimValue(toInputObject(input), o.maxInputString) };
}

/**
 * Attach a (trimmed) output to a tool call.
 * @param {ToolCall|undefined} tc
 * @param {unknown} output
 * @param {{ maxToolOutput: number }} o
 * @param {boolean} [isError]
 */
export function setToolOutput(tc, output, o, isError) {
  if (!tc) return;
  const text = outputToText(output).trim();
  if (text) tc.output = truncate(text, o.maxToolOutput, { tail: Math.floor(o.maxToolOutput / 3) });
  if (isError) tc.isError = true;
}

/**
 * Trim message text to the per-message cap.
 * @param {string} text
 * @param {{ maxText: number }} o
 */
export function capText(text, o) {
  return truncate(String(text || '').trim(), o.maxText, { tail: Math.floor(o.maxText / 4) });
}

/**
 * Returns the last message if it is an assistant message, otherwise appends a
 * new empty assistant message (used to hang tool calls on).
 * @param {Message[]} messages
 * @param {string} [timestamp]
 * @returns {Message}
 */
export function currentAssistant(messages, timestamp) {
  const last = messages[messages.length - 1];
  if (last && last.role === 'assistant') return last;
  /** @type {Message} */
  const m = { role: 'assistant', text: '', toolCalls: [] };
  if (timestamp) m.timestamp = timestamp;
  messages.push(m);
  return m;
}

/**
 * Concatenate the text parts of a content value (string, block array, or
 * Gemini Part list). Non-text blocks are ignored.
 * @param {unknown} content
 * @returns {string}
 */
export function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b;
        if (!b || typeof b !== 'object') return '';
        if (b.thought === true) return '';
        if (typeof b.text === 'string' && (b.type === undefined || /text/i.test(b.type))) return b.text;
        return '';
      })
      .filter((s) => s !== '')
      .join('\n');
  }
  if (typeof content === 'object' && typeof (/** @type {any} */ (content).text) === 'string') return /** @type {any} */ (content).text;
  return '';
}

/**
 * Remove harness-injected tags from user text (`<system-reminder>` etc.).
 * @param {string} text
 */
export function stripInjected(text) {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/g, '')
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g, '')
    .trim();
}
