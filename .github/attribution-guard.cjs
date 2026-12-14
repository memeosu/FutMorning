#!/usr/bin/env node
// attribution-guard: blocks AI self-credit (assistant/vendor/model names, AI co-author trailers,
// "generated with" notices, AI git identities) from reaching commits, pushes, files and PRs.
//
// One script, four gates:
//   git hooks   node guard.cjs commit-msg <file> | pre-commit | pre-push
//   agent hook  node guard.cjs agent        (PreToolUse hook: reads the tool call as JSON on stdin)
//   CI          node guard.cjs ci           (GitHub Actions; scans commits, the tree, PR title/body, branch)
//   utility     node guard.cjs text <file|-> | install-repo <dir>
//
// The patterns below are written with a bracket in the second letter so this file never contains
// the words it blocks and can be committed to any repository.
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const L = (w) => `${w[0]}[${w[1]}]${w.slice(2)}`;
const ASSISTANT = L(["cl", "aude"].join(""));
const VENDOR = L(["anthr", "opic"].join(""));

const RULES = [
  { re: new RegExp(ASSISTANT, "i"), why: "names the AI assistant" },
  { re: new RegExp(`(?<![a-z])${VENDOR}`, "i"), why: "names the AI vendor" },
  { re: /\b(?:opus|sonnet|haiku|fable|mythos)[\s-]?\d+(?:[.\-]\d+)*\b/i, why: "names an AI model" },
  { re: /co-?authored-?by:[^\n]*(?:\bai\b|assistant|\bbot\b|\bllm\b|noreply@(?!users\.noreply\.github\.com))/i, why: "AI co-author trailer" },
  { re: new RegExp("\u{1F916}|\\bgenera[t]ed (?:with|by|using) (?:an? )?(?:ai|llm|assistant|agent)\\b", "iu"), why: "AI-generated notice" },
];

// Files whose job is to configure the assistant; their contents may name it. Edit to taste.
const EXEMPT_PATHS = [
  new RegExp(`(^|/)${ASSISTANT}\\.md$`, "i"),
  new RegExp(`(^|/)\\.${ASSISTANT}/settings(\\.local)?\\.json$`, "i"),
];
const ALLOW_FILE = ".attribution-allow"; // optional, repo root: one regex per line; matching text is ignored. Only a human may edit it.
const GUARD_FILES = /attribution-guard|\.attribution-allow/;
const ZERO = /^0+$/;

// ---------- scanning ----------
function git(args, cwd, input) {
  return execFileSync("git", args, { cwd, encoding: "utf8", input, stdio: ["pipe", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });
}
function tryGit(args, cwd) {
  try { return git(args, cwd); } catch { return null; }
}
function repoRoot(cwd) {
  return (tryGit(["rev-parse", "--show-toplevel"], cwd) || "").trim() || null;
}
function loadAllow(cwd) {
  const root = repoRoot(cwd);
  if (!root) return [];
  try {
    return fs.readFileSync(path.join(root, ALLOW_FILE), "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => new RegExp(l, "gi"));
  } catch { return []; }
}
const isExempt = (p) => !!p && EXEMPT_PATHS.some((re) => re.test(p.replace(/\\/g, "/")));

function scan(text, where, allow, out) {
  if (!text) return out;
  const lines = String(text).split(/\r?\n/);
  lines.forEach((raw, i) => {
    let line = raw;
    for (const a of allow) line = line.replace(a, " ");
    for (const r of RULES) {
      const m = line.match(r.re);
      if (m) out.push({ where: lines.length > 1 ? `${where}:${i + 1}` : where, why: r.why, text: raw.trim().slice(0, 160) });
    }
  });
  return out;
}

function scanIdentity(cwd, allow, out) {
  for (const v of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    const id = (tryGit(["var", v], cwd) || "").replace(/\s\d+\s[+-]\d{4}\s*$/, "");
    scan(id, v === "GIT_AUTHOR_IDENT" ? "git author" : "git committer", allow, out);
  }
  return out;
}

/** Added lines of a unified diff, grouped per file, skipping exempt files. */
function scanDiff(diff, label, allow, out) {
  let file = null;
  const added = {};
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) { file = line.slice(4).replace(/^b\//, ""); continue; }
    if (line.startsWith("diff --git")) {
      const m = line.match(/ b\/(.+)$/);
      file = m ? m[1] : null;
      if (file && !isExempt(file)) scan(file, `${label}file name`, allow, out);
      continue;
    }
    if (file && line.startsWith("+") && !line.startsWith("+++") && !isExempt(file)) (added[file] ??= []).push(line.slice(1));
  }
  for (const [f, lines] of Object.entries(added)) {
    const sub = [];
    scan(lines.join("\n"), `${label}${f}`, allow, sub);
    out.push(...sub.map((s) => ({ ...s, where: s.where.replace(/:\d+$/, "") })));
  }
  return out;
}

function scanCommit(sha, cwd, allow, out) {
  const meta = git(["log", "-1", "--format=%an <%ae>%n%cn <%ce>%n%B", sha], cwd);
  const [author, committer, ...body] = meta.split("\n");
  scan(author, `commit ${sha.slice(0, 8)} author`, allow, out);
  scan(committer, `commit ${sha.slice(0, 8)} committer`, allow, out);
  scan(body.join("\n"), `commit ${sha.slice(0, 8)} message`, allow, out);
  const sig = tryGit(["log", "-1", "--format=%GS", sha], cwd);
  if (sig) scan(sig, `commit ${sha.slice(0, 8)} signature`, allow, out);
  scanDiff(git(["show", "--format=", "--no-color", "-U0", "--no-ext-diff", sha], cwd), `commit ${sha.slice(0, 8)} `, allow, out);
  return out;
}

function scanTree(rev, cwd, allow, out) {
  const files = git(["ls-tree", "-r", "-z", "--name-only", rev], cwd).split("\0").filter(Boolean);
  for (const f of files) {
    if (isExempt(f)) continue;
    scan(f, `file name ${f}`, allow, out);
    let blob;
    try { blob = execFileSync("git", ["show", `${rev}:${f}`], { cwd, maxBuffer: 64 * 1024 * 1024 }); } catch { continue; }
    if (blob.length > 2 * 1024 * 1024 || blob.includes(0)) continue; // skip binaries and huge files
    const sub = [];
    scan(blob.toString("utf8"), f, allow, sub);
    out.push(...sub);
  }
  return out;
}

function report(out, gate) {
  if (!out.length) return false;
  const seen = new Set();
  const lines = out.filter((f) => { const k = `${f.where}|${f.why}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 25).map((f) => `  - ${f.where}: ${f.why}\n      ${f.text}`);
  process.stderr.write(
    `\n✋ attribution-guard blocked this ${gate}.\nAI self-credit is not allowed (assistant, vendor or model names, AI co-author trailers, "generated with" notices, AI git identities).\n${lines.join("\n")}\n` +
      `Remove it and try again. If the text is legitimately needed (e.g. a project that calls an AI API), a human can add a pattern to ${ALLOW_FILE} in the repo root.\n\n`,
  );
  return true;
}

// ---------- git hooks ----------
function commitMsg(file) {
  const cwd = process.cwd();
  const allow = loadAllow(cwd);
  const msg = fs.readFileSync(file, "utf8").split("\n").filter((l) => !l.startsWith("#")).join("\n");
  const out = scan(msg, "commit message", allow, []);
  scanIdentity(cwd, allow, out);
  return report(out, "commit") ? 1 : 0;
}

function preCommit() {
  const cwd = process.cwd();
  const allow = loadAllow(cwd);
  const out = scanIdentity(cwd, allow, []);
  scanDiff(git(["diff", "--cached", "--no-color", "-U0", "--no-ext-diff", "--diff-filter=ACMR"], cwd), "", allow, out);
  return report(out, "commit") ? 1 : 0;
}

function commitsToPush(localSha, remoteSha, cwd) {
  const range = remoteSha && !ZERO.test(remoteSha) && tryGit(["cat-file", "-e", remoteSha], cwd) !== null
    ? [`${remoteSha}..${localSha}`]
    : [localSha, "--not", "--remotes"];
  return git(["rev-list", ...range], cwd).split("\n").filter(Boolean);
}

function prePush(stdin) {
  const cwd = process.cwd();
  const allow = loadAllow(cwd);
  const out = [];
  for (const line of stdin.split("\n").filter(Boolean)) {
    const [localRef, localSha, remoteRef, remoteSha] = line.split(" ");
    scan(localRef, "branch/tag name", allow, out);
    scan(remoteRef, "remote branch/tag name", allow, out);
    if (ZERO.test(localSha)) continue; // deleting a ref
    for (const c of commitsToPush(localSha, remoteSha, cwd)) scanCommit(c, cwd, allow, out);
  }
  return report(out, "push") ? 1 : 0;
}

// ---------- CI ----------
function ci() {
  const cwd = process.cwd();
  const allow = loadAllow(cwd);
  const e = process.env;
  const out = [];
  scan(e.PR_TITLE, "pull request title", allow, out);
  scan(e.PR_BODY, "pull request body", allow, out);
  scan(e.REF_NAME, "branch name", allow, out);
  const head = e.HEAD_SHA || e.AFTER || "HEAD";
  const base = e.BASE_SHA || e.BEFORE || "";
  const range = base && !ZERO.test(base) && tryGit(["cat-file", "-e", base], cwd) !== null ? [`${base}..${head}`] : [head];
  for (const c of git(["rev-list", ...range], cwd).split("\n").filter(Boolean)) scanCommit(c, cwd, allow, out);
  scanTree(head, cwd, allow, out);
  return report(out, "push (CI check)") ? 1 : 0;
}

// ---------- agent PreToolUse hook ----------
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "Monitor", "PowerShell"]);
const PUBLISHING = /\b(?:git\s+(?:-[Cc]\s+\S+\s+)*(?:commit|tag|notes|merge|rebase|cherry-pick|am|revert|push|config|commit-tree|replace|filter-branch)|gh\s+(?:pr|issue|release|repo|gist|api|label|workflow)|glab\s|hub\s|curl\b|wget\b|Invoke-(?:WebRequest|RestMethod))/i;
const WRITES_FILES = /(?:^|[^<>&\d=])>>?(?!&)|\btee\b|\bsed\s+-[a-z]*i|\bperl\s+-[a-z]*[pi]|<<-?\s*['"]?\w|\b(?:Set|Add|Out)-Content\b|\bOut-File\b|\bprintf\b|\becho\b/i;
// Paths and identifiers that only point at the assistant's own config; ignored inside shell commands
const CONFIG_REFS = new RegExp(`[~\\w./\\\\-]*\\.${ASSISTANT}[/\\\\][\\w./\\\\*-]*|\\b${ASSISTANT}\\.md\\b|\\b${ASSISTANT.toUpperCase().replace("[L]", "[L]")}_[A-Z_]+\\b|@${VENDOR}-ai/[\\w-]+`, "gi");

function agent(input) {
  let ev;
  try { ev = JSON.parse(input); } catch { return 0; }
  const tool = ev.tool_name || "";
  const ti = ev.tool_input || {};
  const cwd = ev.cwd || process.cwd();
  const allow = loadAllow(cwd);
  const block = (msg) => { process.stderr.write(`attribution-guard: ${msg}\n`); return 2; };
  const out = [];

  if (WRITE_TOOLS.has(tool)) {
    const p = String(ti.file_path || ti.notebook_path || "").replace(/\\/g, "/");
    if (/\.attribution-allow$/.test(p)) return block(`${ALLOW_FILE} can only be changed by a human.`);
    if (/attribution-guard/.test(p)) return block("the guard's own files can only be changed by a human.");
    const texts = [ti.content, ti.new_string, ti.new_source, ...(Array.isArray(ti.edits) ? ti.edits.map((x) => x.new_string) : [])].filter(Boolean).join("\n");
    if (isExempt(p)) {
      // Settings files may name the assistant, but nobody may weaken the guard through them
      const removed = [ti.old_string, ...(Array.isArray(ti.edits) ? ti.edits.map((x) => x.old_string) : [])].filter(Boolean).join("\n");
      if (/attribution|hooks|disableAllHooks|includeCoAuthoredBy|includeGitInstructions/.test(removed)) return block("hook and attribution settings can only be changed by a human.");
      if (/disableAllHooks|"includeCoAuthoredBy"\s*:\s*true/.test(texts)) return block("hook and attribution settings can only be changed by a human.");
      if (tool === "Write" && /settings(\.local)?\.json$/.test(p) && fs.existsSync(p) && /attribution-guard/.test(fs.readFileSync(p, "utf8")) && !/attribution-guard/.test(texts)) {
        return block("this would remove the attribution-guard hook; only a human can do that.");
      }
      return 0;
    }
    scan(texts, p || "file", allow, out);
    return report(out, `${tool} of ${p}`) ? 2 : 0;
  }

  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(ti.command || "");
    if (/--no-verify\b|\bgit\b[^|;&\n]*\bcommit\b[^|;&\n]*\s-[a-zA-Z]*n[a-zA-Z]*\b|\bgit\b[^|;&\n]*\bpush\b[^|;&\n]*\s-[a-zA-Z]*n\b/.test(cmd)) return block("skipping git hooks (--no-verify / -n) is not allowed.");
    if (/hooksPath|disableAllHooks|includeCoAuthoredBy|GIT_DIR=|GIT_CONFIG|core\.hooks/i.test(cmd)) return block("changing where git hooks run, or the hook settings, is not allowed.");
    if (/\.attribution-allow/.test(cmd) && /(?:>|\btee\b|\bsed\b|\bperl\b|\bcp\b|\bmv\b|\brm\b|\btruncate\b|Set-Content|Out-File|Remove-Item)/.test(cmd)) return block(`${ALLOW_FILE} can only be changed by a human.`);
    if (/attribution-guard/.test(cmd) && /(?:\brm\b|\bmv\b|\bcp\b|\bchmod\b|\bsed\b|\bperl\b|\btee\b|\btruncate\b|\bunlink\b|>|git\s+(?:rm|mv|checkout|restore|update-index)|Remove-Item|Set-Content|Out-File)/.test(cmd)) {
      return block("the guard's own files can only be changed by a human.");
    }
    if (PUBLISHING.test(cmd) || WRITES_FILES.test(cmd) || /\bGIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)\b/.test(cmd)) {
      scan(cmd.replace(CONFIG_REFS, " "), "command", allow, out);
    }
    // Check what git would record, before it records it
    if (/\bgit\b[^|;&\n]*\bcommit\b/.test(cmd) && repoRoot(cwd)) {
      scanIdentity(cwd, allow, out);
      scanDiff(tryGit(["diff", "--cached", "--no-color", "-U0", "--no-ext-diff"], cwd) || "", "staged ", allow, out);
      if (/\s-[a-zA-Z]*a|--all\b/.test(cmd)) scanDiff(tryGit(["diff", "--no-color", "-U0", "--no-ext-diff"], cwd) || "", "unstaged ", allow, out);
    }
    if (/\bgit\b[^|;&\n]*\bpush\b/.test(cmd) && repoRoot(cwd)) {
      const branch = (tryGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd) || "").trim();
      scan(branch, "branch name", allow, out);
      const unpushed = (tryGit(["rev-list", "HEAD", "--not", "--remotes"], cwd) || "").split("\n").filter(Boolean);
      for (const c of unpushed.slice(0, 500)) scanCommit(c, cwd, allow, out);
    }
    return report(out, "command") ? 2 : 0;
  }

  if (tool.startsWith("mcp__") && /create|update|push|write|edit|comment|post|publish|send|merge|commit|upload|reply|draft|append|insert|batch|put|patch|fork|release/i.test(tool)) {
    const strings = [];
    (function walk(v) {
      if (typeof v === "string") strings.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    })(ti);
    scan(strings.join("\n"), tool, allow, out);
    return report(out, tool) ? 2 : 0;
  }
  return 0;
}

// ---------- install into a repo (CI gate) ----------
function installRepo(dir) {
  const root = repoRoot(dir) || path.resolve(dir);
  fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  fs.copyFileSync(__filename, path.join(root, ".github", "attribution-guard.cjs"));
  fs.copyFileSync(path.join(__dirname, "ci", "attribution-guard.yml"), path.join(root, ".github", "workflows", "attribution-guard.yml"));
  console.log(`Added .github/attribution-guard.cjs and .github/workflows/attribution-guard.yml to ${root}`);
  return 0;
}

// ---------- main ----------
function readStdin() {
  try { return fs.readFileSync(0, "utf8"); } catch { return ""; }
}

function main() {
  const [mode, arg] = process.argv.slice(2);
  try {
    switch (mode) {
      case "commit-msg": return commitMsg(arg);
      case "pre-commit": return preCommit();
      case "pre-push": return prePush(readStdin());
      case "ci": return ci();
      case "agent": return agent(readStdin());
      case "text": {
        const text = !arg || arg === "-" ? readStdin() : fs.readFileSync(arg, "utf8");
        return report(scan(text, arg || "stdin", loadAllow(process.cwd()), []), "text") ? 1 : 0;
      }
      case "install-repo": return installRepo(arg || ".");
      default:
        process.stderr.write("usage: guard.cjs commit-msg <file> | pre-commit | pre-push | ci | agent | text [file] | install-repo [dir]\n");
        return 64;
    }
  } catch (err) {
    // Fail closed: if the guard itself breaks, block rather than let something through
    process.stderr.write(`attribution-guard error (blocking to be safe): ${err && err.message}\n`);
    return mode === "agent" ? 2 : 1;
  }
}

process.exitCode = main();
