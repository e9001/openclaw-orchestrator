// Approval lines for News: one plain line per approval, built from the approval record itself.
// Order: known command (map below) > a specific rule summary > the first 60 characters of the command in monospace.
// Never the bare word "command"; the exact command is never sent in full.

const baseOf = (p) => String(p || "").replace(/^["']|["']$/g, "").replace(/\/+$/, "").split("/").pop();

// Drops leading VAR=value words; folds `cd <dir> &&` and `git -C <dir>` into `where` (the folder's name).
export function readableCommand(cmd) {
  let text = String(cmd || "").trim().replace(/^(\w+=\S+\s+)+/, "");
  let where = "";
  const cd = /^cd\s+(\S+)\s*&&\s*/.exec(text);
  if (cd) { where = baseOf(cd[1]); text = text.slice(cd[0].length); }
  text = text.replace(/\bgit\s+-C\s+(\S+)/, (_, p) => { where ||= baseOf(p); return "git"; });
  return { text, where };
}

// Rule summaries that only name the program say nothing; those fall through to the monospace fallback.
const GENERIC_RULE = new Set(["", "Unrecognised command", "Runs an OpenClaw command", "Runs a script", "Reads from GitHub", "Calls the gateway", "Reads files", "Changes files"]);
const num = (s) => (/(?:^|\s)#?(\d{1,5})(?=\s|$)/.exec(s) || [])[1];
const withNum = (text, s) => (num(s) ? `${text} #${num(s)}` : text);
const forRepo = (r, pre = " ") => (r ? `${pre}${r}` : "");

// [test(prog, args, ctx), text(prog, args, ctx)]: first hit wins. ctx.repo = repo folder (cd / git -C / cwd).
const CMD_MAP = [
  [(p, a) => p === "gh" && /^issue\s+edit\b/.test(a), (p, a) => withNum("Updated issue", a.slice(10))],
  [(p, a) => p === "gh" && /^issue\s+comment\b/.test(a), (p, a) => withNum("Commented on issue", a.slice(13))],
  [(p, a) => p === "gh" && /^issue\s+close\b/.test(a), (p, a) => withNum("Closed issue", a.slice(11))],
  [(p, a) => p === "gh" && /^issue\s+create\b/.test(a), () => "Opened an issue"],
  [(p, a) => p === "gh" && /^issue\s+(view|list|status)\b/.test(a), (p, a) => (/^issue\s+view/.test(a) && num(a.slice(10)) ? `Looked up issue #${num(a.slice(10))}` : "Looked up issues")],
  [(p, a) => p === "gh" && /^pr\s+create\b/.test(a), (p, a, c) => `Opened a pull request${forRepo(c.repo, " in ")}`],
  [(p, a) => p === "gh" && /^pr\s+merge\b/.test(a), (p, a) => withNum("Merged pull request", a.slice(8))],
  [(p, a) => p === "gh" && /^pr\s+(edit|comment|review|ready|close)\b/.test(a), (p, a) => withNum("Updated pull request", a.replace(/^pr\s+\w+/, ""))],
  [(p, a) => p === "gh" && /^(pr|run|release)\s+(view|list|checks|diff|status|watch)\b/.test(a), (p, a) => `Checked GitHub ${a.startsWith("run") ? "Actions" : a.startsWith("release") ? "releases" : "pull requests"}`],
  [(p, a) => p === "gh" && /^api\b/.test(a), () => "Called the GitHub API"],
  [(p, a) => p === "git" && /^push\b/.test(a), (p, a, c) => `Pushed${forRepo(c.repo)} branch`],
  [(p, a) => p === "git" && /^commit\b/.test(a), (p, a, c) => `Committed changes${forRepo(c.repo, " in ")}`],
  [(p, a) => p === "git" && /^(pull|fetch|clone)\b/.test(a), (p, a, c) => `Fetched the latest${forRepo(c.repo)} code`],
  [(p, a) => p === "git" && /^(checkout|switch|branch|worktree|merge|rebase|stash)\b/.test(a), (p, a, c) => `Changed branches${forRepo(c.repo, " in ")}`],
  [(p, a) => p === "git" && /^(status|log|diff|show|rev-parse|ls-files|remote|blame)\b/.test(a), (p, a, c) => `Checked${forRepo(c.repo)} changes`],
  [(p, a) => /^(node|bun)$/.test(p) && /--check\b/.test(a), (p, a) => `Syntax-checked ${baseOf(/(\S+\.m?js)\b/.exec(a)?.[1]) || "a script"}`],
  [(p, a) => /^(node|bun)$/.test(p) && /(^|\s|\/)(test|check)[\w-]*\.m?js\b/.test(a), (p, a, c) => `Ran${forRepo(c.repo)} tests`],
  [(p, a) => p === "bash" && /\btest[\w-]*\.sh\b/.test(a), (p, a, c) => `Ran${forRepo(c.repo)} tests`],
  [(p, a) => /^(node|bun|bash|python3?)$/.test(p) && /\.(m?js|sh|py)\b/.test(a), (p, a) => `Ran ${baseOf(/(\S+\.(?:m?js|sh|py))\b/.exec(a)[1])}${/--apply\b/.test(a) ? " (applied)" : ""}`],
  [(p, a) => p === "openclaw" && /^gateway\s+restart\b/.test(a), () => "Restarted the gateway"],
  [(p, a) => p === "openclaw" && /^plugins\s+(install|update)\b/.test(a), (p, a) => `Updated OpenClaw plugin ${a.split(/\s+/).filter((x) => !x.startsWith("-"))[2] || ""}`.trim()],
  [(p, a) => p === "openclaw" && /^system\s+event\b/.test(a), () => "Woke a session"],
  [(p, a) => p === "openclaw" && /^sessions\b/.test(a), () => "Looked up sessions"],
  [(p, a) => p === "openclaw" && /^mcp\b/.test(a), () => "Checked MCP servers"],
  [(p, a) => p === "openclaw" && /^(status|gateway\s+call)\b/.test(a), () => "Checked the gateway"],
  [(p, a) => p === "openclaw" && /^config\b/.test(a), (p, a) => (/^config\s+get/.test(a) ? "Read OpenClaw settings" : "Changed OpenClaw settings")],
  [(p, a) => p === "openclaw" && /^(infer|agent|message)\b/.test(a), () => "Ran an AI request"],
  [(p, a) => p === "launchctl" && /^(kickstart|stop|start|load|unload|bootstrap|bootout)\b/.test(a), (p, a) => {
    const m = /^\w+/.exec(a)[0];
    const name = ((/([\w.-]+?)(?:\.plist)?\s*$/.exec(a.trim()) || [])[1] || "").replace(/^com\.\w+\./, "");
    return `${/^(stop|unload|bootout)$/.test(m) ? "Stopped" : "Restarted"} ${name ? `the ${name} service` : "a background service"}`;
  }],
  [(p) => p === "launchctl", () => "Checked a background service"],
  [(p, a) => p === "openclaw" && /^approvals\s+set\b/.test(a), () => "Changed the command approval rules"],
  [(p) => p === "kill" || p === "pkill", () => "Stopped a running process"],
];
const clip60 = (s) => { const t = String(s || "").replace(/\s+/g, " ").trim(); return t.length > 60 ? `${t.slice(0, 59)}…` : t; };

/**
 * a: { command, cwd, rule (the rule summary text), label (the asking session's label) }.
 * Returns { text, mono?, for? }: mono = text is the raw command start (show in monospace); for = the session label.
 */
export function approvalLine({ command = "", cwd = "", rule = "", label = "" } = {}) {
  const forLabel = String(label || "").replace(/\s+/g, " ").trim().slice(0, 60);
  const out = (o) => ({ ...o, ...(forLabel ? { for: forLabel } : {}) });
  const cmd = String(command || "").trim();
  if (!cmd) return out({ text: rule && rule !== "Unrecognised command" ? rule : "Plugin or system action" });
  const r = readableCommand(cmd);
  let repo = r.where || baseOf(cwd);
  if (/^(workspace|\.openclaw|~|openclaw)$/.test(repo)) repo = "";
  for (const seg of r.text.split(/\s*(?:&&|\|\||;|\|)\s*/)) {
    const s = seg.replace(/^(\w+=\S+\s+)+/, "").replace(/^(sudo|time|nice)(\s+-\w+)*\s+/, "").trim();
    const m = /^(\S+)\s*([\s\S]*)$/.exec(s);
    if (!m) continue;
    const ctx = { repo }, prog = baseOf(m[1]);
    const hit = CMD_MAP.find(([t]) => t(prog, m[2], ctx));
    if (hit) return out({ text: hit[1](prog, m[2], ctx) });
  }
  if (rule && !GENERIC_RULE.has(rule.replace(/ in [\w.-]+$/, ""))) return out({ text: rule });
  return out({ text: clip60(r.text), mono: true });
}
