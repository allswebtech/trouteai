// Qoder on Windows runs through cmd.exe (a .cmd wrapper or a bare command name), and Node then
// joins the arguments with spaces, unquoted (DEP0190). The empty value of `--tools ""`, which
// turns off file access and command execution in the proxied CLI, was lost, and a config path
// with a space split in two. This joins the spawn arguments as Node does and reads the line back
// with the argument rules of the Windows C runtime. No Windows computer is needed or used.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g9-qoder-windows-args.mts
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const mod = (await import("../../open-sse/services/qoderCli.ts")) as Record<string, unknown>;
const build = mod.buildQoderSpawnArgs as
  | ((args: string[], useShell: boolean, platform?: NodeJS.Platform) => string[])
  | undefined;
check("qoderCli builds its spawn arguments in one function", typeof build === "function");
const spawnArgs = (args: string[], useShell: boolean, platform: NodeJS.Platform) =>
  build ? build(args, useShell, platform) : args;

/** The Windows C runtime's reading of a command line (CommandLineToArgvW rules). */
function parseWindows(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === " " || line[i] === "\t") i++;
    if (i >= line.length) break;
    let arg = "";
    let quoted = false;
    for (; i < line.length; i++) {
      const c = line[i];
      if (c === "\\") {
        let n = 0;
        while (line[i] === "\\") { n++; i++; }
        if (line[i] === '"') {
          arg += "\\".repeat(Math.floor(n / 2));
          if (n % 2 === 1) arg += '"';
          else quoted = !quoted;
        } else {
          arg += "\\".repeat(n);
          i--;
        }
      } else if (c === '"') {
        if (quoted && line[i + 1] === '"') { arg += '"'; i++; }
        else quoted = !quoted;
      } else if (!quoted && (c === " " || c === "\t")) {
        break;
      } else {
        arg += c;
      }
    }
    out.push(arg);
  }
  return out;
}

// The arguments runQoderCli passes, with a Windows config folder under a user name with a space.
const args = ["--print", "--output-format", "json", "--model", "auto", "--tools", "",
  "--config-dir", "C:\\Users\\Jo Ann\\AppData\\Roaming\\trouteai\\qoder"];
const line = spawnArgs(args, true, "win32").join(" ");
const seen = parseWindows(line);
check("Windows shell: the child reads the same arguments", JSON.stringify(seen) === JSON.stringify(args),
  `read ${JSON.stringify(seen)}`);
check('Windows shell: --tools keeps its empty value', seen[seen.indexOf("--tools") + 1] === "",
  `after --tools: ${JSON.stringify(seen[seen.indexOf("--tools") + 1])}`);

const odd = ["a\"b", "ends\\", "x\\\"y", "p & q | r", "tab\there"];
const oddSeen = parseWindows(spawnArgs(odd, true, "win32").join(" "));
check("Windows shell: quotes, trailing backslashes and cmd characters survive",
  JSON.stringify(oddSeen) === JSON.stringify(odd), `read ${JSON.stringify(oddSeen)}`);
const quoted = spawnArgs(["p & q"], true, "win32")[0];
check("an argument with & is inside quotes for cmd.exe", quoted.startsWith('"') && quoted.endsWith('"'), quoted);

check("Windows without the shell (an .exe): arguments unchanged",
  JSON.stringify(spawnArgs(args, false, "win32")) === JSON.stringify(args));
check("Linux and macOS: arguments unchanged",
  JSON.stringify(spawnArgs(args, true, "linux")) === JSON.stringify(args) &&
    JSON.stringify(spawnArgs(args, false, "darwin")) === JSON.stringify(args));
process.exit(failed ? 1 : 0);
