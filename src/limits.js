// Every unbounded input has a ceiling here. Loopback narrows the attacker to a local
// process, but a local process can still exhaust memory or descriptors in a shared daemon.
export const limits = Object.freeze({
  requestBodyBytes: 256 * 1024,
  promptsPerRequest: 50,
  pendingPromptsPerSession: 200,
  chatEntriesPerSession: 1000,
  promptTextChars: 20_000,
  // The agent's reply is read on a note in the margin, so it is a sentence or two, not a document.
  replyChars: 2000,
  structureChars: 4096,
  // The page's blocks as the reviewer last sent on them, one 32-bit digest each, so the next round can
  // mark what changed; a page with more marks only its first blocks.
  changeBlocks: 5000,
  sessions: 64,
  concurrentPolls: 32,
  eventStreams: 64,
  pollTimeoutDefaultMs: 60_000,
  // What the CLI tells an agent to ask for. Every wait that ends with nothing costs the agent a turn,
  // and the default, kept short for a shell that gives up early, would cost five times as many.
  pollTimeoutAdvisedMs: 300_000,
  pollTimeoutMaxMs: 600_000,
  // The longest the CLI holds one poll request before asking again, under the 300 s after which
  // Node's fetch abandons a response whose headers have not arrived (docs/ENGINEERING-NOTES.md).
  pollRequestMs: 240_000,
  // How long a poll that ended with nothing still counts as attached, so the next request of the
  // same wait takes its place and the tab never sees the agent leave between two requests.
  pollGraceMs: 2000,
  // An agent that took feedback and never came back must not show as working forever.
  workingMaxMs: 3 * 60_000,
  idleShutdownMs: 30 * 60_000,
});
