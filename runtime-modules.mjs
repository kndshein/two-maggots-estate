// Modules the main process loads from node_modules at runtime instead of
// bundling: native addons, and the Agent SDK (ESM that locates its own files).
// vite.main.config.mts keeps these out of the bundle; forge.config.mts copies
// them, with their dependencies, into the packaged app.
export const RUNTIME_MODULES = ['better-sqlite3', 'node-pty', '@anthropic-ai/claude-agent-sdk'];
