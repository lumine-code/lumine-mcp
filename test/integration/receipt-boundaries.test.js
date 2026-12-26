const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const timers = require("node:timers");

describe("MCP native operation receipts and transport", () => {
  let main, tools, bridgeApi, bridge, directory, file, leases, hub;
  beforeEach(async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    lumine.config.set("lumine-mcp.autoStart", false);
    lumine.config.set("lumine-mcp.toolList", []);
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-owned-receipts-")));
    file = path.join(directory, "owned.txt");
    fs.writeFileSync(file, "original\n");
    main = (await lumine.packages.activatePackage("lumine-mcp")).mainModule;
    const root = lumine.packages.getLoadedPackage("lumine-mcp").path;
    tools = require(path.join(root, "lib", "tools"));
    bridgeApi = require(path.join(root, "lib", "bridge"));
    leases = [];
    hub = new lumine.packages.serviceHub.constructor();
    leases.push(hub.consume("mcp.tools", "^1.0.0", (payload) => main.consumeMcpTools(payload)));
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    if (bridge) await bridgeApi.stopBridge(bridge);
    bridge = null;
    await lumine.packages.deactivatePackage("lumine-mcp");
    for (const editor of lumine.workspace.getTextEditors()) {
      if (editor.getPath()?.startsWith(directory + path.sep)) editor.destroy();
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(directory));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw Error("Unsafe owned scratch cleanup");
    // Windows may briefly retain a handle after the save/watch teardown.
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
  });
  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    return { promise, resolve };
  };
  async function start() {
    bridge ??= await bridgeApi.startBridge({ port: 0 });
  }
  async function request(name, args = {}) {
    await start();
    return new Promise((resolve, reject) => {
      const client = http.request(
        {
          host: "127.0.0.1",
          port: bridge.port,
          path: `/tools/${name}`,
          method: "POST",
          headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () => resolve(JSON.parse(body)));
        },
      );
      client.on("error", reject);
      client.end(JSON.stringify(args));
    });
  }
  function provide(name, value) {
    const tool = { name, inputSchema: { type: "object" }, execute: () => ({ value }) };
    const lease = hub.provide("mcp.tools", "1.0.0", [tool]);
    leases.push(lease);
    return { tool, lease };
  }

  it("waits for Core close listeners and reports a prevented close", async () => {
    const editor = await lumine.workspace.open(file);
    const gate = deferred();
    leases.push(
      lumine.workspace.onWillDestroyPaneItem((event) => {
        if (event.item !== editor) return;
        event.prevent();
        return gate.promise;
      }),
    );
    let settled = false;
    const closing = tools.executeTool("CloseFile", { path: file });
    closing.then(() => (settled = true));
    try {
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(settled, false);
    } finally {
      gate.resolve();
    }
    const result = await closing;
    assert.deepEqual(result, { success: true, data: { closed: false } });
    assert.equal(editor.isDestroyed(), false);
  });

  it("preserves edits made after the accepted save before a requested close", async () => {
    const editor = await lumine.workspace.open(file);
    editor.setText("accepted save\n");
    leases.push(editor.getBuffer().onDidSave(() => editor.setText("new unsaved edit\n")));
    const result = await tools.executeTool("CloseFile", { path: file, save: true });
    assert.deepEqual(result, { success: true, data: { closed: false } });
    assert.equal(editor.isDestroyed(), false);
    assert.equal(fs.readFileSync(file, "utf8"), "accepted save\n");
    if (!editor.isDestroyed()) assert.equal(editor.getText(), "new unsaved edit\n");
  });

  it("reports a native large-file open declined by the user", async (t) => {
    const large = path.join(directory, "large.txt");
    fs.writeFileSync(large, Buffer.alloc(2 * 1048576, 65));
    lumine.config.set("core.warnOnLargeFileLimit", 1);
    t.mock.method(lumine.applicationDelegate, "confirm", async () => 1);
    const result = await tools.executeTool("OpenFile", { path: large });
    assert.equal(result.success, true);
    assert.equal(result.data.opened, false);
    assert.equal(
      lumine.workspace.getTextEditors().some((editor) => editor.getPath() === large),
      false,
    );
  });

  it("returns an explicit cancellation for a native unsaved editor save", async (t) => {
    const editor = await lumine.workspace.open();
    editor.setText("owned unsaved source\n");
    const window = lumine.workspace.paneForItem(editor).getContainer().getWindow();
    const dialog = t.mock.method(
      window,
      "showSaveDialog",
      ((value) => () => {
        return Promise.resolve(value);
      })({
        canceled: true,
      }),
    );
    const result = await tools.executeTool("SaveFile");
    assert.deepEqual(result, { success: true, data: { saved: false } });
    assert.ok(dialog.mock.callCount() > 0);
    assert.equal(editor.getText(), "owned unsaved source\n");
    assert.equal(editor.isDestroyed(), false);
  });

  it("saves a native unsaved editor to its accepted owned destination", async (t) => {
    const editor = await lumine.workspace.open();
    editor.setText("owned accepted source\n");
    const destination = path.join(directory, "accepted.txt");
    const window = lumine.workspace.paneForItem(editor).getContainer().getWindow();
    t.mock.method(
      window,
      "showSaveDialog",
      ((value) => () => {
        return Promise.resolve(value);
      })({ filePath: destination }),
    );
    assert.deepEqual(await tools.executeTool("SaveFile"), {
      success: true,
      data: { saved: true, path: destination },
    });
    assert.equal(
      fs.existsSync(destination) ? fs.readFileSync(destination, "utf8") : null,
      "owned accepted source\n",
    );
  });

  it("preserves a new edit made by an awaited Core close listener", async () => {
    const editor = await lumine.workspace.open(file);
    leases.push(
      lumine.workspace.onWillDestroyPaneItem(async (event) => {
        if (event.item !== editor) return;
        await Promise.resolve();
        editor.setText("edit while closing\n");
      }),
    );
    assert.deepEqual(await tools.executeTool("CloseFile", { path: file, save: true }), {
      success: true,
      data: { closed: false },
    });
    assert.equal(editor.isDestroyed(), false);
    assert.equal(fs.readFileSync(file, "utf8"), "original\n");
  });

  it("keeps a shared tool live after one actual ServiceHub consumer withdraws", async () => {
    provide("OwnedEcho", "shared");
    const second = hub.consume("mcp.tools", "^1.0.0", (payload) => main.consumeMcpTools(payload));
    leases.push(second);
    leases[0].dispose();
    assert.deepEqual(await request("OwnedEcho"), { success: true, data: { value: "shared" } });
  });

  it("restores the latest surviving same-name tool in A-B-A registration order", async () => {
    const first = provide("OwnedEcho", "A");
    provide("OwnedEcho", "B");
    const newest = hub.provide("mcp.tools", "1.0.0", [first.tool]);
    leases.push(newest);
    assert.deepEqual((await request("OwnedEcho")).data, { value: "A" });
    newest.dispose();
    assert.deepEqual((await request("OwnedEcho")).data, { value: "B" });
  });

  it("accepts a contributed tool named like an Object prototype member", async () => {
    provide("toString", "literal tool");
    assert.deepEqual(await request("toString"), { success: true, data: { value: "literal tool" } });
  });

  it("withdraws manual tool leases on Package retirement and preserves the next generation", async () => {
    const old = main.consumeMcpTools([{ name: "OwnedManual", execute: () => ({ value: "old" }) }]);
    leases.push(old);
    assert.deepEqual((await request("OwnedManual")).data, { value: "old" });
    await lumine.packages.deactivatePackage("lumine-mcp");
    assert.equal((await request("OwnedManual")).success, false);
    main = (await lumine.packages.activatePackage("lumine-mcp")).mainModule;
    leases.push(main.consumeMcpTools([{ name: "OwnedManual", execute: () => ({ value: "new" }) }]));
    old.dispose();
    assert.deepEqual((await request("OwnedManual")).data, { value: "new" });
  });

  it("responds to a malformed native HTTP target without an unhandled rejection", async () => {
    await start();
    const thrown = [];
    leases.push(
      lumine.runtime.onWillThrowError(({ originalError, preventDefault }) => {
        thrown.push(originalError);
        preventDefault();
      }),
    );
    const status = await new Promise((resolve) => {
      const client = http.request(
        {
          host: "127.0.0.1",
          port: bridge.port,
          path: "http://[owned.invalid",
          method: "GET",
        },
        (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode));
        },
      );
      client.on("error", () => resolve(null));
      client.setTimeout(700, () => client.destroy(new Error("Owned request deadline")));
      client.end();
    });
    assert.equal(status, 500);
    assert.ok(thrown.length === 0);
  });

  it("decodes a Unicode JSON value split inside its UTF8 code point on the native socket", async () => {
    const lease = main.consumeMcpTools([{ name: "OwnedUtf8", execute: (args) => args }]);
    leases.push(lease);
    await start();
    const body = Buffer.from(JSON.stringify({ value: "before € after" }), "utf8");
    const split = body.indexOf(Buffer.from("€")) + 1;
    const reply = await new Promise((resolve, reject) => {
      const client = http.request(
        {
          host: "127.0.0.1",
          port: bridge.port,
          path: "/tools/OwnedUtf8",
          method: "POST",
          headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => resolve(JSON.parse(text)));
        },
      );
      client.on("error", reject);
      client.write(body.subarray(0, split));
      timers.setTimeout(() => client.end(body.subarray(split)), 30);
    });
    assert.deepEqual(reply, { success: true, data: { value: "before € after" } });
  });
});
