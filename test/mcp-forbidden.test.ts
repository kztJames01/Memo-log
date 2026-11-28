// Static guard for src/mcp/: the MCP layer is a read-only, inbound-only server. It must not contain
// outbound network clients, dynamic code evaluation, direct stdout writes (stdout is the protocol
// channel in stdio mode), or any filesystem write/process-spawn API. test/forbidden-strings.test.ts
// already scans all of src/ for the global network/eval patterns; this adds the MCP-specific rules.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const MCP_ROOT = path.resolve("src/mcp");

interface Rule {
  label: string;
  pattern: RegExp;
}

const RULES: Rule[] = [
  { label: "fetch()", pattern: /\bfetch\s*\(/ },
  { label: "axios", pattern: /\baxios\b/ },
  { label: "XMLHttpRequest", pattern: /\bXMLHttpRequest\b/ },
  { label: "WebSocket", pattern: /\bWebSocket\b/ },
  { label: "http(s).request/get", pattern: /\bhttps?\.(request|get)\s*\(/ },
  { label: "bare request()/get() from node:http", pattern: /import\s*\{[^}]*\b(request|get)\b[^}]*\}\s*from\s*["']node:https?["']/ },
  { label: "node:https import", pattern: /from\s*["']node:https["']/ },
  { label: "net.connect / createConnection", pattern: /\b(net\.connect|createConnection|tls\.connect|dgram)\b/ },
  { label: "eval()", pattern: /\beval\s*\(/ },
  { label: "new Function()", pattern: /new\s+Function\s*\(/ },
  { label: "console.log", pattern: /console\s*\.\s*log\b/ },
  { label: "process.stdout", pattern: /process\s*\.\s*stdout\b/ },
  { label: "child_process", pattern: /child_process/ },
  { label: "fs write API", pattern: /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync|unlink|unlinkSync|rmdir|rmSync|rename|renameSync|copyFile|copyFileSync|symlink|chmod|chown|truncate|utimes|mkdtemp|open)\s*\(/ },
  { label: "baseline/state mutation API", pattern: /\b(createBaseline|deleteBaseline|saveState|writeStateAtomic|clearState|runScanCommand|DiskStructuralCache|createDefaultConfig|resolveSafeWritePath)\b/ },
];

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

export function findViolations(source: string): string[] {
  const code = stripComments(source);
  return RULES.filter((rule) => rule.pattern.test(code)).map((rule) => rule.label);
}

function mcpFiles(): string[] {
  return fs
    .readdirSync(MCP_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => path.join(MCP_ROOT, entry.name))
    .sort();
}

describe("src/mcp static guard", () => {
  it("covers every MCP module", () => {
    expect(mcpFiles().map((file) => path.basename(file))).toEqual(["bin.ts", "httpServer.ts", "security.ts", "server.ts", "tools.ts"]);
  });

  it("the scanner flags each forbidden construct (so the guard can fail)", () => {
    const samples: Array<[string, string]> = [
      ["fetch()", 'await fetch("https://example.test")'],
      ["axios", 'import axios from "axios";'],
      ["http(s).request/get", 'http.request({ host: "x" })'],
      ["http(s).request/get", "https.get(url)"],
      ["bare request()/get() from node:http", 'import { request } from "node:http";'],
      ["node:https import", 'import https from "node:https";'],
      ["net.connect / createConnection", "net.connect(80)"],
      ["eval()", "eval(code)"],
      ["new Function()", 'new Function("return 1")'],
      ["console.log", 'console.log("x")'],
      ["process.stdout", 'process.stdout.write("x")'],
      ["child_process", 'import { spawn } from "node:child_process";'],
      ["fs write API", "await fsp.writeFile(p, d)"],
      ["fs write API", "await fsp.mkdir(p)"],
      ["baseline/state mutation API", "await createBaseline({})"],
      ["baseline/state mutation API", "DiskStructuralCache.open(dir)"],
    ];
    for (const [label, source] of samples) {
      expect(findViolations(source), source).toContain(label);
    }
    expect(findViolations('import { createServer } from "node:http";\nconst x = readFile(p);\nprocess.stderr.write("ok\\n");')).toEqual([]);
    expect(findViolations("// console.log is forbidden\n/* eval( */ const a = 1;")).toEqual([]);
  });

  for (const file of mcpFiles()) {
    it(`${path.basename(file)} has no forbidden construct`, () => {
      expect(findViolations(fs.readFileSync(file, "utf8"))).toEqual([]);
    });
  }

  it("the HTTP server only creates a listener (node:http createServer) and compares tokens in constant time", () => {
    const http = fs.readFileSync(path.join(MCP_ROOT, "httpServer.ts"), "utf8");
    const imports = [...http.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']node:http["']/g)].flatMap((match) =>
      (match[1] ?? "").split(",").map((name) => name.trim().replace(/^type\s+/, "")).filter(Boolean),
    );
    expect(imports).toContain("createServer");
    expect(imports.filter((name) => !["createServer", "IncomingMessage", "ServerResponse", "Server"].includes(name))).toEqual([]);
    const security = fs.readFileSync(path.join(MCP_ROOT, "security.ts"), "utf8");
    expect(security).toMatch(/timingSafeEqual\(/);
    expect(security).toMatch(/createHash\(["']sha256["']\)/);
    expect(`${http}\n${security}`).not.toMatch(/token\s*(?:===|!==|==|!=)(?!=)\s*(?!\s|undefined)/);
  });

  it("the SDK's HTTP client and the listener's CORS helpers are not used", () => {
    for (const file of mcpFiles()) {
      const source = stripComments(fs.readFileSync(file, "utf8"));
      expect(source, path.basename(file)).not.toMatch(/client\/streamableHttp|client\/sse|server\/express|\bcors\b|Access-Control/i);
    }
  });
});
