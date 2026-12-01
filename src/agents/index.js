/**
 * Per-agent parsers. Each exports `list(opts)` and `read(refOrFile, opts)`
 * plus agent-specific helpers (path encoders, low-level file parsers).
 */
import claude, { parseClaudeFile, encodeProjectDir, claudeProjectsDir } from './claude.js';
import codex, { parseCodexFile, codexHome } from './codex.js';
import gemini, { parseGeminiFile, loadConversation, projectHash, registryKey, geminiDir } from './gemini.js';
import opencode, { opencodeDataDir } from './opencode.js';
import pi, { parsePiFile, encodePiDir, piAgentDir } from './pi.js';

/** @type {Record<import('../schema.js').AgentName, import('../schema.js').AgentParser>} */
export const parsers = { claude, codex, gemini, opencode, pi };

export {
  claude,
  codex,
  gemini,
  opencode,
  pi,
  parseClaudeFile,
  parseCodexFile,
  parseGeminiFile,
  parsePiFile,
  loadConversation as loadGeminiConversation,
  encodeProjectDir as encodeClaudeProjectDir,
  encodePiDir,
  projectHash as geminiProjectHash,
  registryKey as geminiRegistryKey,
  claudeProjectsDir,
  codexHome,
  geminiDir,
  opencodeDataDir,
  piAgentDir,
};

export default parsers;
