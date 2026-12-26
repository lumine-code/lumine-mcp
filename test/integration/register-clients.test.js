const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  ClientRegistrar,
  claudeEntryMatches,
  codexEntryComplete,
  codexEntryMatches,
  parseClaudeEntry,
  patchCodexToml,
} = require("../../lib/register-clients");

describe("lumine-mcp client registration", () => {
  const serverPath = path.resolve("C:/Lumine packages/lumine-mcp/lib/server.js");
  let root, codexHome, claudeHome, notifications, confirmations, calls, state, registrar;

  const claudeOutput = (entry, scope = "User config (available in all your projects)") => `lumine:
  Scope: ${scope}
  Status: ✓ Connected
  Type: ${entry.type}
  Command: ${entry.command}
  Args: ${entry.args.join(" ")}
  Environment:
`;

  const codexEntryFromDisk = () => {
    if (!state.codexEntry) return null;
    const configPath = path.join(codexHome, "config.toml");
    const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
    const variables = config.match(/env_vars\s*=\s*\[([^\]]*)\]/)?.[1] || "";
    const envVars = [...variables.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const timeout = Number(config.match(/tool_timeout_sec\s*=\s*(\d+)/)?.[1]) || null;
    return {
      name: "lumine",
      tool_timeout_sec: timeout,
      transport: { ...state.codexEntry.transport, env_vars: envVars },
    };
  };

  const fakeRun = async (command, args, options = {}) => {
    calls.push({ args, command, cwd: options.cwd });
    if (command === "node") return { code: 0, stderr: "", stdout: "v24.0.0\n" };

    if (command === "claude") {
      const action = args[1];
      if (action === "get") {
        if (!state.claudeEntry) {
          return { code: 1, stderr: "No MCP server named lumine", stdout: "" };
        }
        const scope = options.cwd === state.activeDirectory ? state.activeClaudeScope : undefined;
        return { code: 0, stderr: "", stdout: claudeOutput(state.claudeEntry, scope) };
      }
      if (action === "remove") {
        state.claudeEntry = null;
        fs.writeFileSync(path.join(claudeHome, ".claude.json"), JSON.stringify({ mcpServers: {} }));
        return { code: 0, stderr: "", stdout: "Removed\n" };
      }
      if (action === "add") {
        state.claudeEntry = {
          type: "stdio",
          command: args.at(-2),
          args: [args.at(-1)],
        };
        fs.writeFileSync(
          path.join(claudeHome, ".claude.json"),
          JSON.stringify({ mcpServers: { lumine: state.claudeEntry } }),
        );
        return { code: 0, stderr: "", stdout: "Added\n" };
      }
    }

    if (command === "codex") {
      const action = args[1];
      if (action === "get") {
        const entry = codexEntryFromDisk();
        if (!entry) return { code: 1, stderr: "No MCP server named 'lumine' found", stdout: "" };
        const reported = state.codexVerifyFails
          ? { ...entry, transport: { ...entry.transport, command: "wrong" } }
          : entry;
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify(reported),
        };
      }
      if (action === "add") {
        state.codexEntry = {
          transport: { type: "stdio", command: args.at(-2), args: [args.at(-1)] },
        };
        fs.mkdirSync(codexHome, { recursive: true });
        fs.writeFileSync(
          path.join(codexHome, "config.toml"),
          `${state.codexPrefix}[mcp_servers.lumine]\ncommand = "${args.at(-2)}"\nargs = [${JSON.stringify(args.at(-1))}]\n`,
        );
        return { code: 0, stderr: "", stdout: "Added\n" };
      }
    }
    throw new Error(`Unexpected process: ${command} ${args.join(" ")}`);
  };

  beforeEach((t) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-mcp-register-spec-"));
    codexHome = path.join(root, "codex");
    claudeHome = path.join(root, "claude");
    fs.mkdirSync(codexHome);
    fs.mkdirSync(claudeHome);
    notifications = {
      error: t.mock.fn(),
      success: t.mock.fn(),
      warning: t.mock.fn(),
    };
    confirmations = t.mock.fn(async () => 0);
    calls = [];
    state = {
      activeClaudeScope: "User config (available in all your projects)",
      activeDirectory: path.join(root, "project"),
      claudeEntry: null,
      codexEntry: null,
      codexPrefix: 'theme = "dark"\n\n',
      codexVerifyFails: false,
    };
    registrar = new ClientRegistrar({
      activeDirectory: () => state.activeDirectory,
      confirm: confirmations,
      environment: { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome },
      homeDirectory: root,
      notify: notifications,
      run: fakeRun,
      serverPath,
      temporaryDirectory: root,
    });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("keeps the six package commands in one flat menu", () => {
    const menu = require("../../menus/main.json").menu.find((item) => item.label === "Packages")
      .submenu[0].submenu;
    assert.equal(menu.length, 6);
    assert.equal(
      menu.some((item) => item.type === "separator" || item.submenu),
      false,
    );
    assert.ok(menu.map((item) => item.command).includes("lumine-mcp:register-to-claude"));
    assert.ok(menu.map((item) => item.command).includes("lumine-mcp:register-to-codex"));
  });

  it("parses and compares Claude Code's user entry", () => {
    const entry = parseClaudeEntry(
      claudeOutput({ type: "stdio", command: "node", args: [serverPath] }),
    );
    assert.equal(claudeEntryMatches(entry, serverPath, "win32"), true);
  });

  it("registers Claude Code at user scope without persisting a port", async () => {
    assert.equal(await registrar.register("claude"), true);
    const add = calls.find((call) => call.command === "claude" && call.args[1] === "add");
    assert.deepEqual(add.args, [
      "mcp",
      "add",
      "--scope",
      "user",
      "--transport",
      "stdio",
      "lumine",
      "--",
      "node",
      serverPath,
    ]);
    assert.ok(!JSON.stringify(add).includes("LUMINE_BRIDGE_PORT"));
    assert.equal(confirmations.mock.callCount(), 0);
    assert.ok(notifications.success.mock.callCount() > 0);
  });

  it("does nothing when Claude Code already has the canonical entry", async () => {
    state.claudeEntry = { type: "stdio", command: "node", args: [serverPath] };
    assert.equal(await registrar.register("claude"), true);
    assert.equal(
      calls.some((call) => call.args[1] === "add"),
      false,
    );
    assert.equal(confirmations.mock.callCount(), 0);
  });

  it("honors Cancel before replacing a different Claude Code entry", async () => {
    state.claudeEntry = { type: "stdio", command: "other", args: ["server"] };
    confirmations.mock.mockImplementation(async () => 1);
    assert.equal(await registrar.register("claude"), false);
    assert.equal(
      calls.some((call) => call.args[1] === "remove"),
      false,
    );
  });

  it("replaces a different Claude Code entry only after confirmation", async () => {
    state.claudeEntry = { type: "stdio", command: "other", args: ["server"] };
    fs.writeFileSync(
      path.join(claudeHome, ".claude.json"),
      JSON.stringify({ keep: true, mcpServers: { lumine: state.claudeEntry } }),
    );
    assert.equal(await registrar.register("claude"), true);
    assert.ok(confirmations.mock.callCount() > 0);
    assert.equal(
      calls.some((call) => call.args[1] === "remove"),
      true,
    );
    assert.equal(state.claudeEntry.command, "node");
  });

  it("warns when a project Claude entry shadows the user registration", async () => {
    state.activeClaudeScope = "Local config";
    assert.equal(await registrar.register("claude"), true);
    assert.ok(notifications.warning.mock.callCount() > 0);
  });

  it("preserves unrelated Codex TOML while adding the required fields", () => {
    const source = `theme = "dark"\r\n\r\n[mcp_servers.lumine]\r\ncommand = "node"\r\nargs = ["server.js"]\r\n\r\n[other]\r\nvalue = 1\r\n`;
    const patched = patchCodexToml(source, ["EXISTING"]);
    assert.ok(patched.includes('theme = "dark"\r\n'));
    assert.ok(patched.includes('env_vars = ["EXISTING", "LUMINE_BRIDGE_PORT"]\r\n'));
    assert.ok(patched.includes("tool_timeout_sec = 75\r\n"));
    assert.ok(patched.includes("[other]\r\nvalue = 1\r\n"));
  });

  it("registers Codex globally and patches only its generated entry", async () => {
    assert.equal(await registrar.register("codex"), true);
    const config = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    assert.ok(config.includes('theme = "dark"'));
    assert.ok(config.includes('command = "node"'));
    assert.ok(config.includes('env_vars = ["LUMINE_BRIDGE_PORT"]'));
    assert.ok(config.includes("tool_timeout_sec = 75"));
    assert.ok(!config.includes("TOKEN"));
    assert.equal(confirmations.mock.callCount(), 0);
  });

  it("repairs an incomplete canonical Codex entry without replacing it", async () => {
    state.codexEntry = { transport: { type: "stdio", command: "node", args: [serverPath] } };
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      `[mcp_servers.lumine]\ncommand = "node"\nargs = [${JSON.stringify(serverPath)}]\nenabled = false\n`,
    );
    assert.equal(await registrar.register("codex"), true);
    assert.equal(
      calls.some((call) => call.command === "codex" && call.args[1] === "add"),
      false,
    );
    assert.ok(
      fs.readFileSync(path.join(codexHome, "config.toml"), "utf8").includes("enabled = false"),
    );
  });

  it("honors Cancel before replacing a different Codex entry", async () => {
    state.codexEntry = { transport: { type: "stdio", command: "other", args: ["server"] } };
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      '[mcp_servers.lumine]\ncommand = "other"\n',
    );
    confirmations.mock.mockImplementation(async () => 1);
    assert.equal(await registrar.register("codex"), false);
    assert.equal(
      calls.some((call) => call.command === "codex" && call.args[1] === "add"),
      false,
    );
  });

  it("recognizes a complete Codex entry", () => {
    const entry = {
      tool_timeout_sec: 80,
      transport: {
        type: "stdio",
        command: "node",
        args: [serverPath],
        env_vars: ["LUMINE_BRIDGE_PORT", "OTHER"],
      },
    };
    assert.equal(codexEntryMatches(entry, serverPath, "win32"), true);
    assert.equal(codexEntryComplete(entry), true);
  });

  it("restores Codex config when post-write verification fails", async () => {
    const original = 'theme = "dark"\n';
    fs.writeFileSync(path.join(codexHome, "config.toml"), original);
    state.codexVerifyFails = true;

    assert.equal(await registrar.register("codex"), false);
    assert.equal(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"), original);
    assert.ok(notifications.error.mock.callCount() > 0);
  });

  it("coalesces parallel registration commands for one client", (t) => {
    let resolve;
    const pending = new Promise((done) => (resolve = done));
    t.mock.method(
      registrar,
      "perform",
      ((value) => () => {
        return value;
      })(pending),
    );
    const first = registrar.register("codex");
    const second = registrar.register("codex");
    assert.equal(second, first);
    resolve(true);
  });

  it("reports a missing executable without modifying configuration", async () => {
    registrar.run = async () => {
      const error = new Error("spawn node ENOENT");
      error.code = "ENOENT";
      throw error;
    };
    assert.equal(await registrar.register("codex"), false);
    assert.ok(notifications.error.mock.callCount() > 0);
    assert.equal(fs.existsSync(path.join(codexHome, "config.toml")), false);
  });
});
