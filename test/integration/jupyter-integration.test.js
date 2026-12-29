const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const requestLoopback = require("./bridge-client");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

describe("Jupyter tools over the live MCP bridge", () => {
  const peers = ["jupyter-repl", "jupyter-view", "jupyter-variables", "jupyter-watches"];
  let bridge, bridgeApi, modules, session, nextId, kernel, store;

  async function activate(name) {
    const sibling = path.resolve(__dirname, "../../..", name);
    const pack = await lumine.packages.activatePackage(fs.existsSync(sibling) ? sibling : name);
    return pack.mainModule;
  }

  async function rpc(method, params = {}) {
    const response = await requestLoopback(`http://127.0.0.1:${bridge.port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bridge.token}`,
        "Content-Type": "application/json",
        ...(session ? { "Mcp-Session-Id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    });
    session ||= response.headers.get("mcp-session-id");
    return response.json();
  }

  async function call(name, args = {}) {
    const answer = await rpc("tools/call", { name, arguments: args });
    if (answer.result?.isError || answer.error)
      throw new Error(answer.result?.content?.[0]?.text || answer.error?.message);
    return answer.result.structuredContent ?? JSON.parse(answer.result.content[0].text);
  }

  beforeEach(async () => {
    lumine.config.set("lumine-mcp.autoStart", false);
    for (const name of ["language-python", "language-text", "language-json", "language-gfm"]) {
      const grammarPackage = await lumine.packages.activatePackage(name);
      await grammarPackage.resourceLoadPromise;
    }
    modules = { "lumine-mcp": await activate("lumine-mcp") };
    lumine.hooks.trigger("core:loaded-shell-environment");
    for (const name of peers) modules[name] = await activate(name);
    bridgeApi = require("../../lib/bridge");
    bridge = await bridgeApi.startBridge({ port: 0 });
    session = null;
    nextId = 1;
    await rpc("initialize", {
      protocolVersion: "2025-11-25",
      clientInfo: { name: "Jupyter integration spec" },
    });
  });

  afterEach(async () => {
    if (store && kernel) {
      store.runningKernels = store.runningKernels.filter((entry) => entry !== kernel);
      kernel.destroy();
    }
    store = kernel = null;
    for (const item of [...lumine.workspace.getPaneItems()]) {
      if (item.document && item.getURI?.()?.includes("jupyter")) item.destroy?.();
    }
    await bridgeApi.stopBridge(bridge);
    for (const name of [...peers].reverse()) await lumine.packages.deactivatePackage(name);
    await lumine.packages.deactivatePackage("lumine-mcp");
  });

  it("publishes every provider and withdraws cached-data tools on deactivation", async () => {
    let names = (await rpc("tools/list")).result.tools.map((tool) => tool.name);
    for (const name of [
      "ListJupyterNotebooks",
      "EditJupyterCell",
      "RunJupyterCell",
      "GetJupyterExecution",
      "ListJupyterVariables",
      "GetJupyterWatch",
    ])
      assert.ok(names.includes(name));
    await lumine.packages.deactivatePackage("jupyter-variables");
    names = (await rpc("tools/list")).result.tools.map((tool) => tool.name);
    assert.ok(!names.includes("ListJupyterVariables"));
    assert.ok(names.includes("RunJupyterCell"));
    await activate("jupyter-variables");
    names = (await rpc("tools/list")).result.tools.map((tool) => tool.name);
    assert.equal(names.filter((name) => name === "ListJupyterVariables").length, 1);
  });

  it("edits the same notebook the human sees, preserves retry receipts and notices changes", async () => {
    const listing = await call("ListJupyterNotebooks");
    const createArgs = {
      expectedGeneration: listing.generation,
      operationId: randomUUID(),
      language: "python",
    };
    const notebook = await call("CreateJupyterNotebook", createArgs);
    const retry = await call("CreateJupyterNotebook", createArgs);
    assert.equal(retry.notebookId, notebook.notebookId);
    const cellId = notebook.cells[0].cellId;
    const editArgs = {
      notebookId: notebook.notebookId,
      cellId,
      operation: "replace",
      source: "answer = 42",
      expectedRevision: notebook.revision,
      operationId: randomUUID(),
    };
    const edited = await call("EditJupyterCell", editArgs);
    const cell = await call("GetJupyterCell", { notebookId: notebook.notebookId, cellId });
    assert.equal(cell.source.text, "answer = 42");
    const document = modules["jupyter-view"]
      .provideJupyterNotebook()
      .getDocumentRegistry()
      .getDocuments()
      .find((document) => document.id === notebook.notebookId);
    assert.equal(document.cells[0].source, cell.source.text);
    assert.equal((await call("EditJupyterCell", editArgs)).replayed, true);
    const changed = await call("WaitForJupyterNotebookChange", {
      notebookId: notebook.notebookId,
      afterRevision: notebook.changeRevision,
      timeoutMs: 0,
    });
    assert.equal(changed.changed, true);
    assert.notEqual(edited.revision, notebook.revision);
    await assert.rejects(
      call("EditJupyterCell", { ...editArgs, operationId: randomUUID() }),
      (error) => error instanceof Error && /revision/.test(error.message),
    );
    document.getEditors?.().forEach((editor) => editor.destroy());
  });

  it("returns one execution receipt and observes the same output stored by the named kernel", async (t) => {
    const replPath = lumine.packages.getActivePackage("jupyter-repl").path;
    const Kernel = require(path.join(replPath, "lib/kernel"));
    const Transport = require(path.join(replPath, "lib/kernel-transport"));
    const transport = new Transport(
      { name: "python-mcp-spec", language: "python", display_name: "Python spec" },
      lumine.grammars.grammarForScopeName("source.python") ||
        lumine.grammars.grammarForScopeName("text.plain"),
    );
    transport.setLifecycle("ready");
    transport.setExecutionState("idle");
    transport.ownsKernelProcess = false;
    let receive;
    transport.execute = t.mock.fn((_code, callback) => {
      receive = callback;
    });
    kernel = new Kernel(transport);
    store = require(path.join(replPath, "lib/store"));
    store.runningKernels.push(kernel);
    const args = { kernelId: kernel.id, operationId: randomUUID(), code: "print('MCP')" };
    const receipt = await call("ExecuteJupyterCode", args);
    assert.equal(receipt.accepted, true);
    await conditionPromise(() => receive);
    assert.equal((await call("ExecuteJupyterCode", args)).executionId, receipt.executionId);
    assert.equal(transport.execute.mock.callCount(), 1);
    assert.equal(transport.execute.mock.calls.at(0).arguments[0], args.code);
    const wire = (type, content, channel) =>
      receive(
        {
          header: { msg_type: type, msg_id: randomUUID() },
          parent_header: { msg_type: "execute_request", msg_id: "mcp-spec-execute" },
          content,
        },
        channel,
      );
    wire("execute_input", { execution_count: 42 }, "iopub");
    wire("stream", { name: "stdout", text: "MCP\n" }, "iopub");
    wire("execute_reply", { status: "ok", execution_count: 42 }, "shell");
    wire("status", { execution_state: "idle" }, "iopub");
    const result = await call("GetJupyterExecution", {
      executionId: receipt.executionId,
      waitMs: 1000,
    });
    assert.equal(result.state, "done");
    assert.ok(JSON.stringify(result.outputs).includes("MCP"));
    assert.equal(kernel.outputStore.outputs[0].text, "MCP\n");
    assert.equal(
      (await call("ListJupyterVariables", { kernelId: kernel.id })).status,
      "cache-unavailable",
    );
    assert.deepEqual((await call("ListJupyterWatches", { kernelId: kernel.id })).watches, []);

    const generation = (await call("ListJupyterNotebooks")).generation;
    const created = await call("CreateJupyterNotebook", {
      expectedGeneration: generation,
      operationId: randomUUID(),
    });
    const cellId = created.cells[0].cellId;
    const edited = await call("EditJupyterCell", {
      notebookId: created.notebookId,
      cellId,
      operation: "replace",
      source: "print('MCP')",
      expectedRevision: created.revision,
      operationId: randomUUID(),
    });
    const binding = await call("BindJupyterNotebookKernel", {
      notebookId: created.notebookId,
      kernelId: kernel.id,
      expectedRevision: edited.revision,
      operationId: randomUUID(),
    });
    assert.equal(binding.accepted, true);
    let bound = await call("GetJupyterExecution", {
      executionId: binding.executionId,
      waitMs: 1000,
    });
    while (bound.state !== "done" && bound.state !== "error")
      bound = await call("GetJupyterExecution", {
        executionId: binding.executionId,
        afterVersion: bound.version,
        waitMs: 1000,
      });
    assert.equal(bound.state, "done");
    assert.equal(bound.error, undefined);
    const cellRun = await call("RunJupyterCell", {
      notebookId: created.notebookId,
      cellId,
      kernelId: kernel.id,
      expectedRevision: bound.binding.revision,
      operationId: randomUUID(),
    });
    assert.equal(cellRun.accepted, true);
    await conditionPromise(() => transport.execute.mock.callCount() === 2);
    wire("execute_input", { execution_count: 43 }, "iopub");
    wire("stream", { name: "stdout", text: "Notebook MCP\n" }, "iopub");
    wire("execute_reply", { status: "ok", execution_count: 43 }, "shell");
    wire("status", { execution_state: "idle" }, "iopub");
    const completed = await call("GetJupyterExecution", {
      executionId: cellRun.executionId,
      waitMs: 1000,
    });
    assert.equal(completed.state, "done");
    const visibleCell = await call("GetJupyterCell", { notebookId: created.notebookId, cellId });
    assert.equal(visibleCell.executionCount, 43);
    assert.equal(visibleCell.outputs[0].text.text, "Notebook MCP\n");
  });
});
