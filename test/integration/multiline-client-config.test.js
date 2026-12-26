const { beforeEach, describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");

// Full-suite replay also blocks launchers used by independently loaded peers.
beforeEach((t) => {
  for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
    t.mock.method(lumine.shell, method, async () => {});
  t.mock.method(lumine.application, "openWindow", async () => {});
});

describe("MCP client registration with a multiline TOML array", () => {
  let main, registrar, root, configPath, temporary, serverPath, invalidSnapshots;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    lumine.config.set("lumine-mcp.autoStart", false);
    await (
      await lumine.packages.activatePackage("language-toml")
    ).resourceLoadPromise;
    main = (await lumine.packages.activatePackage("lumine-mcp")).mainModule;
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-toml-native-"));
    const home = path.join(root, "codex");
    temporary = path.join(root, "temporary");
    fs.mkdirSync(home);
    fs.mkdirSync(temporary);
    configPath = path.join(home, "config.toml");
    serverPath = main.provideMcpBridge().getServerPath();
    invalidSnapshots = [];
    const Registrar = main.clientRegistrar.constructor;
    registrar = main._clientRegistrar = new Registrar({
      environment: { CODEX_HOME: home },
      homeDirectory: root,
      temporaryDirectory: temporary,
      activeDirectory: () => root,
      serverPath,
      confirm: t.mock.fn(async () => 1),
      notify: {
        error: t.mock.fn(),
        success: t.mock.fn(),
        warning: t.mock.fn(),
      },
      // The CLI boundary reads only this owned file. Real Core's TOML parser
      // validates every read; no user CLI, client config, or bridge is started.
      run: async (command, args) => {
        if (command === "node") return { code: 0, stdout: process.version, stderr: "" };
        if (command !== "codex" || args.join(" ") !== "mcp get lumine --json")
          throw new Error(`Unexpected client operation: ${command} ${args.join(" ")}`);
        const contents = fs.readFileSync(configPath, "utf8");
        // Like the CLI, parsing must finish without leaving file I/O in flight.
        // Use the real TOML grammar on the exact bytes that were read above.
        const editor = lumine.workspace.buildTextEditor();
        try {
          editor.setText(contents);
          assert.equal(lumine.grammars.assignLanguageMode(editor, "source.toml"), true);
          assert.equal(await editor.whenGrammarSettled(), true);
          assert.equal(editor.getGrammar().scopeName, "source.toml");
          if (editor.getBuffer().getLanguageMode().tree.rootNode.hasError) {
            invalidSnapshots.push(contents);
            return { code: 1, stdout: "", stderr: "Invalid TOML configuration" };
          }
          const variables = contents.match(/env_vars\s*=\s*\[([^\]]*)\]/)?.[1] ?? "";
          const envVars = [...variables.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              name: "lumine",
              transport: { type: "stdio", command: "node", args: [serverPath], env_vars: envVars },
              tool_timeout_sec: Number(contents.match(/tool_timeout_sec\s*=\s*(\d+)/)?.[1]) || null,
            }),
          };
        } finally {
          editor.destroy();
        }
      },
    });
  });

  afterEach(async () => {
    if (lumine.packages.isPackageActive("lumine-mcp"))
      await lumine.packages.deactivatePackage("lumine-mcp");
    if (lumine.packages.isPackageLoaded("lumine-mcp"))
      await lumine.packages.unloadPackage("lumine-mcp");
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(root));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Owned config cleanup escaped the private temporary directory");
    fs.unlinkSync(configPath);
    fs.rmdirSync(path.dirname(configPath));
    fs.rmdirSync(temporary);
    fs.rmdirSync(root);
    main = registrar = root = configPath = temporary = serverPath = invalidSnapshots = null;
  });

  async function registerWithArray(t, array) {
    const prefix = 'theme = "dark"\n\n[mcp_servers.lumine]\n';
    const suffix = '\n[projects.example]\ntrust_level = "trusted"\n';
    fs.writeFileSync(
      configPath,
      prefix +
        `command = "node"\nargs = [${JSON.stringify(serverPath)}]\nenv_vars = ${array}` +
        suffix,
    );
    t.mock.method(registrar, "register");
    lumine.commands.dispatch(lumine.workspace.getElement(), "lumine-mcp:register-to-codex");
    assert.equal(registrar.register.mock.callCount(), 1);
    const result = await registrar.register.mock.calls.at(-1).result;
    assert.deepEqual(invalidSnapshots, []);
    assert.equal(
      result,
      true,
      JSON.stringify(registrar.notify.error.mock.calls.map((call) => call.arguments)),
    );
    assert.equal(registrar.notify.error.mock.callCount(), 0);
    const current = fs.readFileSync(configPath, "utf8");
    assert.equal(current.startsWith(prefix), true);
    assert.equal(current.endsWith(suffix), true);
    assert.ok(current.includes('env_vars = ["EXISTING", "LUMINE_BRIDGE_PORT"]'));
    assert.ok(current.includes("tool_timeout_sec = 75"));
    assert.equal(registrar.confirm.mock.callCount(), 0);
  }

  it("updates a valid multiline array without leaving invalid continuation text", async (t) => {
    await registerWithArray(t, '[\n  "EXISTING", # a closing ] in a comment\n]');
  });

  it("preserves the ordinary single-line array and unrelated sections", async (t) => {
    await registerWithArray(t, '["EXISTING"]');
  });
});
