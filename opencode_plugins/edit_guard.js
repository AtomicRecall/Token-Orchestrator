// Edit guard: an opencode plugin the app loads for the coder (see local_llm.opencode_config).
//
// Some APIs (NVIDIA's Nemotron endpoint, for one) remove leading and trailing whitespace from every tool
// argument, and small coders miscount spaces in read output. Left alone that leads to:
//  - an indentation-only edit arriving as oldString === newString, resent again and again;
//  - an inexact oldString that opencode matches line by line, ignoring indentation, then replaces whole lines with
//    newString, whose first line lost its indentation: that line lands at column 0 and breaks Python;
//  - resending an edit that already succeeded;
//  - `write` used like an edit, replacing a whole file with a fragment (a 2000-line module, Brain.md).
// What the guard does, before each call:
//  - inexact oldString with exactly one line-by-line match: rewrites the call into an exact edit and gives
//    newString's first line the indentation of the line it replaces;
//  - no-op edit: blocks it with copy-ready oldString/newString built from the file, and the real space counts;
//  - edit already made, or the same failing edit a third time: blocks it and says what to do instead;
//  - write that would shrink an existing file to less than half: blocks it (use edit).
// and after each edit of a .py file, appends a syntax check of the file to the tool result.
// UTF-16 repair: Windows PowerShell 5.1 writes UTF-16 for `>>`, Out-File and Add-Content (no -Encoding). A line
// appended that way puts a NUL after every character of it, and read then refuses the whole file as binary
// ("Cannot read binary file"). Before a read, and after each bash call (the files it redirected into, plus the
// brain files), such text is turned back into UTF-8 and the model is told to use edit / write instead.
// Throwing from tool.execute.before blocks the call; opencode returns the message to the model as the error.

import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";

const lf = (s) => String(s ?? "").replace(/\r\n/g, "\n");
const lead = (s) => s.match(/^[ \t]*/)[0];
const spaces = (s) => (lead(s).includes("\t") ? JSON.stringify(lead(s)) : `${lead(s).length} spaces`);
const count = (hay, needle) => (needle ? hay.split(needle).length - 1 : 0);

// The one place where oldString's lines match the file's lines when indentation is ignored, or -1.
function lineMatch(fileLines, oldLines) {
  let found = -1;
  for (let i = 0; i + oldLines.length <= fileLines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length && ok; j++) ok = fileLines[i + j].trim() === oldLines[j].trim();
    if (ok) {
      if (found !== -1) return -2;   // more than one: ambiguous
      found = i;
    }
  }
  return found;
}

function sameEditHelp(text, a) {
  // copy-ready strings for the indentation change the coder was trying to make
  const lines = text.split("\n");
  const first = lf(a.oldString).split("\n")[0].trim();
  const hits = lines.map((l, i) => (l.trim() === first ? i : -1)).filter((i) => i > 0);
  if (hits.length !== 1) return "";
  const i = hits[0], above = lines[i - 1], line = lines[i];
  const old = above.trimStart() + "\n" + line;
  return ` In this file, line ${i + 1} (${JSON.stringify(line.trim())}) has ${spaces(line)}; the line above it ` +
    `(line ${i}) has ${spaces(above)}. Send oldString exactly ${JSON.stringify(old)} and newString ` +
    `${JSON.stringify(above.trimStart() + "\n" + "<the indentation you want>" + line.trim())}, putting the spaces ` +
    "you want before the second line.";
}

function pythonFor(dir) {
  for (const p of [".venv/Scripts/python.exe", ".venv/bin/python", "venv/Scripts/python.exe"]) {
    const f = path.join(dir, p);
    if (fs.existsSync(f)) return f;
  }
  return process.platform === "win32" ? "python" : "python3";
}

function pySyntax(py, text) {
  // "" if it parses, else the error; null if python could not run
  const r = spawnSync(py, ["-c",
    "import ast,sys\ntry:\n ast.parse(sys.stdin.buffer.read())\nexcept SyntaxError as e:\n" +
    " print(f'{type(e).__name__}: {e.msg}, line {e.lineno}: {(e.text or \"\").strip()}')"],
    { input: text, encoding: "utf8", timeout: 15000, windowsHide: true });
  return r.status === 0 ? (r.stdout || "").trim() : null;
}

const TEXTY = /\.(md|txt|py|pyi|js|mjs|cjs|ts|tsx|jsx|json|jsonl|ya?ml|toml|ini|cfg|conf|html?|css|scss|ps1|psm1|bat|cmd|sh|csv|xml|sql)$/i;
const BRAIN = ["Brain.md", "STATE.md", "PLAN.md", "AGENTS.md", "CLAUDE.md"];

// UTF-16 text inside (or as) a UTF-8 file back to UTF-8. true if the file was rewritten; it is left alone unless the
// result is valid UTF-8 with no NUL left, so a real binary file is never touched.
function repairUtf16(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return false; }
  if (!buf.includes(0)) return false;
  let out;
  if (buf[0] === 0xff && buf[1] === 0xfe) out = Buffer.from(buf.subarray(2).toString("utf16le"), "utf8");
  else {
    const parts = [];
    let i = 0, last = 0;
    while (i < buf.length - 1) {
      if (buf[i] !== 0 && buf[i + 1] === 0) {
        let j = i;
        while (j < buf.length - 1 && buf[j] !== 0 && buf[j + 1] === 0) j += 2;
        if (j - i >= 8) {   // 4 characters or more: a UTF-16 run
          parts.push(buf.subarray(last, i), Buffer.from(buf.subarray(i, j).toString("utf16le"), "utf8"));
          last = j;
        }
        i = j;
      } else i++;
    }
    parts.push(buf.subarray(last));
    out = Buffer.concat(parts);
  }
  if (out.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(out); } catch { return false; }
  try { fs.writeFileSync(file, out); } catch { return false; }
  return true;
}

// files a shell command writes into: > file, >> file, Out-File / Add-Content / Set-Content / Tee-Object [-Path] file
function redirectTargets(cmd) {
  const re = /(?:\d?>>?|\b(?:Out-File|Add-Content|Set-Content|Tee-Object|tee)\b(?:\s+-(?:FilePath|Path|LiteralPath))?)\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&>()]+))/gi;
  const out = [];
  for (const m of String(cmd || "").matchAll(re)) {
    const t = m[1] || m[2] || m[3];
    if (t && !/^(\$|&|-|nul$)/i.test(t)) out.push(t);
  }
  return out;
}

const UTF16_NOTE = (files) => `\n\nNote: ${files.join(", ")} had text written in UTF-16 (Windows PowerShell's >>, ` +
  "Out-File and Add-Content write UTF-16 unless given -Encoding utf8), which makes read reject the whole file as " +
  "binary. It was converted back to UTF-8. To change a file use the edit or write tool, never shell redirection.";

export const EditGuard = async ({ directory }) => {
  const root = directory || process.cwd();
  const tries = new Map();     // session + edit -> times sent
  const done = new Map();      // session + edit -> time it succeeded
  const before = new Map();    // callID -> python syntax result before the edit
  const keyOf = (sid, a) => [sid, a.filePath, a.oldString, a.newString].join("\u0000");
  const abs = (fp) => (path.isAbsolute(fp) ? fp : path.join(root, fp));
  const fileText = (fp) => {
    try {
      return lf(fs.readFileSync(abs(fp), "utf8"));
    } catch {
      return null;
    }
  };

  const repairedRead = new Map();   // callID -> file repaired just before a read

  return {
    "tool.execute.before": async (input, output) => {
      const a = output.args || {};
      if (input.tool === "read" && a.filePath && TEXTY.test(a.filePath)) {
        if (repairUtf16(abs(a.filePath))) repairedRead.set(input.callID, a.filePath);
        return;
      }
      if (input.tool === "write" && a.filePath && typeof a.content === "string") {
        const text = fileText(a.filePath);
        if (text !== null) {
          const had = text.split("\n").length, will = lf(a.content).split("\n").length;
          if (had > 8 && lf(a.content).length < text.length / 2) {
            throw new Error(`Blocked: write replaces the WHOLE file. ${a.filePath} has ${had} lines and your content ` +
              `has ${will}, so ${had - will} lines would be lost. To change part of a file use edit; to add lines, ` +
              "edit with oldString = the last line(s) and newString = those lines plus the new ones.");
          }
        }
        return;
      }
      if (input.tool !== "edit") return;
      if (typeof a.oldString !== "string" || typeof a.newString !== "string" || !a.filePath) return;
      const key = keyOf(input.sessionID, a);
      const n = (tries.get(key) || 0) + 1;
      tries.set(key, n);
      const text = fileText(a.filePath);

      if (done.has(key)) {
        throw new Error(`This exact edit already succeeded at ${done.get(key)}; the file already contains your ` +
          "newString. Do not send it again: go on with the next step (read the lines first if you want to check).");
      }
      if (a.oldString === a.newString) {
        throw new Error("oldString and newString are identical, so nothing would change. Spaces at the START and END " +
          "of your tool arguments are removed before they reach the editor, so an edit that only changes the " +
          "indentation at the start arrives unchanged, however many times you send it. Begin BOTH strings at the " +
          "line above the one to re-indent; spaces after a newline inside a string are kept." +
          (text !== null ? sameEditHelp(text, a) : "") +
          (n > 1 ? ` (You have sent this same no-op edit ${n} times.)` : ""));
      }
      if (text === null) return;
      const oldS = lf(a.oldString), newS = lf(a.newString);
      if (oldS && !text.includes(oldS) && newS.trim() && text.includes(newS)) {
        throw new Error("oldString is not in the file, but newString already is: this edit has already been made " +
          "(by you, earlier). Do not repeat it; read the lines if you need to check, then go on with the next step.");
      }
      if (n >= 3) {
        throw new Error(`You have sent this exact edit ${n} times and it failed every time; it will fail the same ` +
          "way again. Re-read the lines you want to change (a small read around them) and copy oldString from " +
          "that output exactly, or make a smaller edit.");
      }
      if (!a.replaceAll && !text.includes(oldS)) {
        // inexact: make it exact here, so the first line keeps its indentation
        const fileLines = text.split("\n");
        const oldLines = oldS.split("\n");
        while (oldLines.length > 1 && !oldLines[oldLines.length - 1].trim()) oldLines.pop();
        const i = oldLines.some((l) => l.trim()) ? lineMatch(fileLines, oldLines) : -1;
        if (i >= 0) {
          const block = fileLines.slice(i, i + oldLines.length);
          a.oldString = block.join("\n");
          if (!/^[ \t]/.test(newS)) a.newString = lead(block[0]) + newS;
        }
      }
      if (/\.py$/i.test(a.filePath)) before.set(input.callID, pySyntax(pythonFor(root), text));
    },
    "tool.execute.after": async (input, output) => {
      if (input.tool === "read" && repairedRead.has(input.callID)) {
        const f = repairedRead.get(input.callID);
        repairedRead.delete(input.callID);
        if (output && typeof output.output === "string") output.output += UTF16_NOTE([path.basename(f)]);
        return;
      }
      if (input.tool === "bash") {
        const cmd = input.args && input.args.command;
        const cands = new Set([...BRAIN.map((f) => path.join(root, f)), ...redirectTargets(cmd).map(abs)]);
        const fixed = [...cands].filter((f) => TEXTY.test(f) && fs.existsSync(f) && repairUtf16(f)).map((f) => path.relative(root, f) || f);
        if (fixed.length && output && typeof output.output === "string") output.output += UTF16_NOTE(fixed);
        return;
      }
      if (input.tool !== "edit" || !input.args) return;
      done.set(keyOf(input.sessionID, input.args), new Date().toLocaleTimeString());
      if (!before.has(input.callID)) return;
      const was = before.get(input.callID);
      before.delete(input.callID);
      const text = fileText(input.args.filePath);
      const now = text === null ? null : pySyntax(pythonFor(root), text);
      if (now === null || was === null || !output || typeof output.output !== "string") return;
      if (now && !was) {
        output.output += `\n\nWARNING: the edit was applied, but the file no longer parses: ${now}. ` +
          "Fix that line now (read a few lines around it first; check how many spaces the lines around it have).";
      } else if (now) {
        output.output += `\n\nNote: the file still does not parse: ${now}.`;
      } else if (was) {
        output.output += "\n\nThe file parses again.";
      }
    },
  };
};
