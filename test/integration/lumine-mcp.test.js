const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const endpoint = require("../../lib/endpoint");

describe("lumine-mcp", () => {
  let mainModule, bridgeApi, lumineHome, originalLumineHome;

  beforeEach(async (testContext) => {
    // Migration reads LUMINE_HOME afresh. Point it at scratch space so package
    // activation never touches endpoint records belonging to a real window.
    originalLumineHome = process.env.LUMINE_HOME;
    lumineHome = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-mcp-home-"));
    process.env.LUMINE_HOME = lumineHome;

    // Keep the bridge from grabbing a real port on activation.
    lumine.config.set("lumine-mcp.autoStart", false);
    const activation = lumine.packages.activatePackage("lumine-mcp");
    Promise.resolve();
    lumine.hooks.trigger("core:loaded-shell-environment");
    mainModule = (await activation).mainModule;
    bridgeApi = require("../../lib/bridge");
    const start = bridgeApi.startBridge;
    testContext.mock.method(bridgeApi, "startBridge", (options) => start({ ...options, port: 0 }));
  });

  afterEach(() => {
    if (originalLumineHome === undefined) delete process.env.LUMINE_HOME;
    else process.env.LUMINE_HOME = originalLumineHome;
    fs.rmSync(lumineHome, { recursive: true, force: true, maxRetries: 3 });
  });

  describe("lumine-mcp service", () => {
    it("registers the bridge and client setup commands on the workspace", () => {
      const workspace = lumine.views.getView(lumine.workspace);
      const commands = lumine.commands
        .findCommands({ target: workspace })
        .map((command) => command.name);
      assert.ok(commands.includes("lumine-mcp:toggle-tools"));
      assert.ok(commands.includes("lumine-mcp:start"));
      assert.ok(commands.includes("lumine-mcp:stop"));
      assert.ok(commands.includes("lumine-mcp:status"));
      assert.ok(commands.includes("lumine-mcp:register-to-claude"));
      assert.ok(commands.includes("lumine-mcp:register-to-codex"));
    });

    it("exposes the bridge state accessors", () => {
      const service = mainModule.provideMcpBridge();
      assert.equal(typeof service.getBridgePort, "function");
      assert.equal(typeof service.getBridgePortWhenReady, "function");
      assert.equal(typeof service.isRunning, "function");
      assert.equal(typeof service.getServerPath, "function");

      assert.equal(service.isRunning(), false);
      assert.equal(service.getBridgePort(), null);
      assert.equal(path.basename(service.getServerPath()), "server.js");
    });

    it("returns null from the asynchronous accessor while the bridge is stopped", async () => {
      assert.equal(await mainModule.provideMcpBridge().getBridgePortWhenReady(), null);
    });

    it("coalesces startup with asynchronous port consumers", async () => {
      const starting = mainModule.startBridge();
      const duplicate = mainModule.startBridge();
      const port = await mainModule.provideMcpBridge().getBridgePortWhenReady();
      const bridge = await starting;

      assert.equal(await duplicate, bridge);
      assert.equal(port, bridge.port);
      assert.equal(mainModule.bridge, bridge);

      await mainModule.stopBridge();
      assert.equal(await mainModule.provideMcpBridge().getBridgePortWhenReady(), null);
    });

    it("shows and copies only the listening address", async (testContext) => {
      const write = testContext.mock.method(lumine.clipboard, "write", () => {});
      const bridge = await mainModule.startBridge();
      lumine.notifications.clear();

      mainModule.showStatus();
      const [notification] = lumine.notifications.getNotifications();
      const detail = notification.getDetail();
      assert.ok(detail.includes(`Port: ${bridge.port}`));
      assert.ok(detail.includes(`Host: ${bridge.host}`));
      assert.ok(detail.includes("ConnectToLumine"));
      assert.ok(!detail.includes(bridge.token));
      assert.ok(!detail.includes("Endpoint:"));

      const [button] = notification.getOptions().buttons;
      assert.equal(button.text, "Copy Port");
      button.onDidClick();
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          write.mock.calls,
          [String(bridge.port)],
        ),
      );

      await mainModule.stopBridge();
    });
  });

  describe("legacy endpoint cleanup", () => {
    it("removes recognized numeric endpoint records and preserves foreign files", () => {
      const registry = path.join(lumineHome, "mcp");
      fs.mkdirSync(registry);
      fs.writeFileSync(
        path.join(registry, "3000.json"),
        JSON.stringify({
          port: 3000,
          host: "127.0.0.1",
          token: "live-or-stale-does-not-matter",
          pid: process.pid,
          updatedAt: Date.now(),
        }),
      );
      fs.writeFileSync(
        path.join(registry, "3001.json"),
        JSON.stringify({ port: 9999, token: "x" }),
      );
      fs.writeFileSync(
        path.join(registry, "3002.json"),
        JSON.stringify({ port: 3002, token: "x" }),
      );
      fs.writeFileSync(path.join(registry, "notes.txt"), "not mine");
      fs.writeFileSync(path.join(registry, "broken.json"), "{ half writ");

      assert.equal(endpoint.cleanupLegacyRegistry(registry), 1);
      assert.equal(fs.existsSync(path.join(registry, "3000.json")), false);
      assert.equal(fs.existsSync(path.join(registry, "3001.json")), true);
      assert.equal(fs.existsSync(path.join(registry, "3002.json")), true);
      assert.equal(fs.existsSync(path.join(registry, "notes.txt")), true);
      assert.equal(fs.existsSync(path.join(registry, "broken.json")), true);
    });

    it("removes the legacy directory when no files remain", () => {
      const registry = path.join(lumineHome, "mcp");
      fs.mkdirSync(registry);
      fs.writeFileSync(
        path.join(registry, "3000.json"),
        JSON.stringify({
          port: 3000,
          host: "127.0.0.1",
          token: "x",
          pid: process.pid,
          updatedAt: Date.now(),
        }),
      );

      assert.equal(endpoint.cleanupLegacyRegistry(registry), 1);
      assert.equal(fs.existsSync(registry), false);
    });
  });

  describe("bridge server", () => {
    let bridge, base, auth;
    const recentRequests = [];
    const recentPorts = [];

    const fetchBridge = async (route, options = {}) => {
      const url = `${base}${route}`;
      const method = options.method ?? "GET";
      try {
        const response = await fetch(url, options);
        recentRequests.push({ url, method, status: response.status });
        if (recentRequests.length > 12) recentRequests.shift();
        return response;
      } catch (error) {
        try {
          console.error(
            "MCP_BRIDGE_FETCH_FAILURE " +
              JSON.stringify({
                url,
                method,
                port: bridge?.port,
                recentPorts,
                recentRequests,
                error: { name: error?.name, message: error?.message },
              }),
          );
        } catch {
          // Diagnostic formatting must preserve the original fetch failure.
        }
        throw error;
      }
    };

    // Every route past /health wants the token, so almost every request in
    // this suite carries it; the ones that deliberately do not say so.
    const get = (route) => fetchBridge(route, { headers: auth });
    const post = (route, body) =>
      fetchBridge(route, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    // `Origin` is a forbidden header name to fetch(), which is running in a
    // renderer here — it will not send one however it is asked. A browser is
    // imitated at the socket instead.
    const raw = (route, headers = {}, method = "GET", body = null) =>
      new Promise((resolve, reject) => {
        const request = require("http").request(
          { host: "127.0.0.1", port: bridge.port, path: route, method, headers },
          (response) => {
            response.resume();
            response.on("end", () => resolve(response));
          },
        );
        request.on("error", reject);
        if (body) request.write(body);
        request.end();
      });

    const authorizationNotification = () =>
      lumine.notifications
        .getNotifications()
        .find(
          (notification) =>
            !notification.isDismissed() && notification.getMessage().startsWith("Allow MCP client"),
        );

    const waitForAuthorizationNotification = async () => {
      await conditionPromise(() => authorizationNotification());
      return authorizationNotification();
    };

    beforeEach(async () => {
      // Port 0 lets the OS assign a free ephemeral port: no CI collisions.
      bridge = await bridgeApi.startBridge({ port: 0 });
      recentPorts.push(bridge.port);
      if (recentPorts.length > 12) recentPorts.shift();
      base = `http://127.0.0.1:${bridge.port}`;
      auth = { Authorization: `Bearer ${bridge.token}` };
      lumine.notifications.clear();
    });

    afterEach(async () => {
      bridgeApi.setExternalTools(new Map());
      if (bridge) {
        await bridgeApi.stopBridge(bridge);
        bridge = null;
      }
    });

    it("reports the actually bound port", () => {
      assert.ok(bridge.port > 0);
    });

    it("answers the health check without a token", async () => {
      const response = await fetch(`${base}/health`);
      assert.equal(response.ok, true);
      const data = await response.json();
      assert.equal(data.status, "ok");
    });

    describe("access control", () => {
      it("refuses a request with no token", async () => {
        const response = await fetch(`${base}/tools`);
        assert.equal(response.status, 401);
      });

      it("refuses a request with the wrong token", async () => {
        const response = await fetch(`${base}/tools`, {
          headers: { Authorization: `Bearer ${"0".repeat(bridge.token.length)}` },
        });
        assert.equal(response.status, 401);
      });

      // A token of a different length must not be distinguishable from a
      // wrong one of the right length, and neither may throw.
      it("refuses a token of the wrong length", async () => {
        const response = await fetch(`${base}/tools`, {
          headers: { Authorization: "Bearer short" },
        });
        assert.equal(response.status, 401);
      });

      // The loopback interface is reachable from every page the user visits,
      // so an Origin header is the tell that this is a browser and not a host.
      it("refuses anything carrying an Origin, token or not", async () => {
        for (const headers of [{ Origin: "https://evil.example" }, { ...auth, Origin: "null" }]) {
          assert.equal((await raw("/health", headers)).statusCode, 403);
        }
      });

      it("offers no CORS headers to a browser that tries anyway", async () => {
        const response = await raw("/health");
        assert.equal(response.headers["access-control-allow-origin"], undefined);
      });

      it("refuses browser origins before offering authorization", async () => {
        const response = await raw(
          "/authorize",
          { Origin: "https://evil.example", "Content-Type": "application/json" },
          "POST",
          JSON.stringify({ clientName: "Browser" }),
        );
        assert.equal(response.statusCode, 403);
        assert.equal(authorizationNotification(), undefined);
      });
    });

    describe("authorization", () => {
      const authorize = (clientName = "Spec client") =>
        fetch(`${base}/authorize`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientName }),
        });

      it("hands out the run token only after the user allows the named client", async () => {
        const pending = authorize("Terminal agent");
        const notification = await waitForAuthorizationNotification();

        assert.ok(notification.getDetail().includes("Terminal agent"));
        assert.ok(!notification.getDetail().includes(bridge.token));
        assert.deepEqual(
          notification.getOptions().buttons.map((button) => button.text),
          ["Allow", "Deny"],
        );

        notification.getOptions().buttons[0].onDidClick();
        const response = await pending;
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { authorized: true, token: bridge.token });
      });

      it("returns 403 when the user denies the request", async () => {
        const pending = authorize();
        const notification = await waitForAuthorizationNotification();
        notification.getOptions().buttons[1].onDidClick();

        assert.equal((await pending).status, 403);
      });

      it("treats dismissing the notification as denial", async () => {
        const pending = authorize();
        const notification = await waitForAuthorizationNotification();
        notification.dismiss();

        assert.equal((await pending).status, 403);
      });

      it("allows only one pending request in this window", async () => {
        const first = authorize("First client");
        const notification = await waitForAuthorizationNotification();
        const second = await authorize("Second client");

        assert.equal(second.status, 409);
        notification.getOptions().buttons[1].onDidClick();
        assert.equal((await first).status, 403);
      });

      it("withdraws the prompt when the requesting client disconnects", async () => {
        const controller = new AbortController();
        const pending = fetch(`${base}/authorize`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientName: "Gone client" }),
          signal: controller.signal,
        });
        const notification = await waitForAuthorizationNotification();

        controller.abort();
        await assert.rejects(pending);
        await conditionPromise(() => notification.isDismissed());

        const next = authorize("Next client");
        const nextNotification = await waitForAuthorizationNotification();
        nextNotification.getOptions().buttons[1].onDidClick();
        assert.equal((await next).status, 403);
      });

      it("returns 408 when approval times out", async () => {
        await bridgeApi.stopBridge(bridge);
        bridge = await bridgeApi.startBridge({ port: 0, authorizationTimeoutMs: 5 });
        base = `http://127.0.0.1:${bridge.port}`;
        auth = { Authorization: `Bearer ${bridge.token}` };
        lumine.notifications.clear();

        assert.equal((await authorize()).status, 408);
      });

      it("returns 503 when the bridge stops with a request pending", async () => {
        const pending = authorize();
        await waitForAuthorizationNotification();

        const stopping = bridgeApi.stopBridge(bridge);
        bridge = null;
        assert.equal((await pending).status, 503);
        await stopping;
      });

      it("rejects malformed authorization JSON without showing a prompt", async () => {
        const response = await fetch(`${base}/authorize`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{nope",
        });

        assert.equal(response.status, 400);
        assert.equal(authorizationNotification(), undefined);
      });

      it("rejects an oversized authorization request without showing a prompt", async () => {
        const response = await fetch(`${base}/authorize`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientName: "x".repeat(5000) }),
        });

        assert.equal(response.status, 400);
        assert.equal(authorizationNotification(), undefined);
      });
    });

    it("does not create an endpoint registry", () => {
      assert.equal(fs.existsSync(path.join(lumineHome, "mcp")), false);
    });

    it("lists enabled tools and hides blacklisted ones", async () => {
      const { tools } = await (await get("/tools")).json();
      const names = tools.map((t) => t.name);
      assert.ok(names.includes("GetActiveEditor"));
      assert.ok(names.includes("GetProjectPaths"));
      // CloseFile and RemoveProjectPath are blacklisted by default.
      assert.ok(!names.includes("CloseFile"));
      assert.ok(!names.includes("RemoveProjectPath"));
    });

    it("executes a builtin tool over the REST endpoint", async () => {
      const response = await post("/tools/GetProjectPaths", "{}");
      assert.equal(response.ok, true);
      const result = await response.json();
      assert.equal(result.success, true);
      assert.equal(Array.isArray(result.data), true);
    });

    it("refuses to execute a disabled tool", async () => {
      const response = await post("/tools/CloseFile", "{}");
      assert.equal(response.status, 400);
      const result = await response.json();
      assert.equal(result.success, false);
      assert.ok(result.error.includes("disabled"));
    });

    describe("the protocol lifecycle", () => {
      const initialize = (protocolVersion) => ({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion, clientInfo: { name: "spec" } },
      });

      const openSession = async () => {
        const response = await post("/mcp", initialize("2025-11-25"));
        return response.headers.get("mcp-session-id");
      };

      // Answering in our own version whatever was asked told a client on an
      // older one that we had agreed to its request when we had not.
      it("answers initialize in the version the client asked for", async () => {
        const answer = await (await post("/mcp", initialize("2025-06-18"))).json();
        assert.equal(answer.result.protocolVersion, "2025-06-18");
      });

      it("answers in its own version when the client's is unknown", async () => {
        const answer = await (await post("/mcp", initialize("1.0.0"))).json();
        assert.equal(answer.result.protocolVersion, "2025-11-25");
      });

      it("declares that its tool list changes", async () => {
        const answer = await (await post("/mcp", initialize("2025-11-25"))).json();
        assert.equal(answer.result.capabilities.tools.listChanged, true);
      });

      it("refuses a request that names no session", async () => {
        const response = await post("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
        assert.equal(response.status, 400);
      });

      it("refuses a request naming a session it does not know", async () => {
        const response = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            ...auth,
            "Content-Type": "application/json",
            "Mcp-Session-Id": "00000000-0000-0000-0000-000000000000",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        });
        // 404 is what tells a client to start over rather than to give up.
        assert.equal(response.status, 404);
      });

      // Both are what a client has before it can hold a session, and a
      // notification cannot be answered at all, so refusing one is only silent.
      it("lets initialize, ping and notifications through without one", async () => {
        assert.equal((await post("/mcp", initialize("2025-11-25"))).status, 200);
        assert.equal((await post("/mcp", { jsonrpc: "2.0", id: 2, method: "ping" })).status, 200);
        assert.equal(
          (await post("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" })).status,
          202,
        );
      });

      it("forgets a session that is terminated, and says so afterwards", async () => {
        const session = await openSession();
        const headers = { ...auth, "Mcp-Session-Id": session };
        assert.equal((await fetch(`${base}/mcp`, { method: "DELETE", headers })).status, 204);

        const response = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
        });
        assert.equal(response.status, 404);
      });

      it("hands a batch back the session its initialize opened", async () => {
        const response = await post("/mcp", [
          initialize("2025-11-25"),
          { jsonrpc: "2.0", id: 2, method: "ping" },
        ]);
        assert.ok(response.headers.get("mcp-session-id"));
      });

      it("refuses an MCP-Protocol-Version it does not speak", async () => {
        const response = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            ...auth,
            "Content-Type": "application/json",
            "MCP-Protocol-Version": "2024-01-01",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
        });
        assert.equal(response.status, 400);
      });

      describe("the server's own channel to the client", () => {
        let session, request, frames;

        const text = () => frames.join("");

        beforeEach(async () => {
          session = await openSession();
          frames = [];
          await new Promise((resolve, reject) => {
            request = require("http").request(
              {
                host: "127.0.0.1",
                port: bridge.port,
                path: "/mcp",
                method: "GET",
                headers: { ...auth, Accept: "text/event-stream", "Mcp-Session-Id": session },
              },
              (response) => {
                response.setEncoding("utf8");
                response.on("data", (chunk) => frames.push(chunk));
                resolve();
              },
            );
            request.on("error", reject);
            request.end();
          });
          // The bridge opens with a comment frame, so the stream is known to
          // be registered before anything is expected to arrive on it.
          await conditionPromise(() => text().includes(": open"));
        });

        afterEach(() => {
          request.destroy();
        });

        it("says when a package registers a tool", async () => {
          bridgeApi.setExternalTools(
            new Map([["SpecTool", { name: "SpecTool", execute: () => null }]]),
          );
          await conditionPromise(() => text().includes("notifications/tools/list_changed"));
        });

        it("says when the user turns a tool off", async () => {
          const original = lumine.config.get("lumine-mcp.toolList");
          lumine.config.set("lumine-mcp.toolList", [...original, "GetActiveEditor"]);
          await conditionPromise(() => text().includes("notifications/tools/list_changed"));
          lumine.config.set("lumine-mcp.toolList", original);
        });

        it("refuses to open one for a session it does not know", async () => {
          const response = await fetch(`${base}/mcp`, {
            headers: { ...auth, Accept: "text/event-stream", "Mcp-Session-Id": "nope" },
          });
          assert.equal(response.status, 404);
        });
      });
    });

    it("speaks the MCP JSON-RPC protocol", async () => {
      const initResponse = await post("/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", clientInfo: { name: "spec" } },
      });
      const session = initResponse.headers.get("mcp-session-id");
      assert.ok(session);
      const init = await initResponse.json();
      assert.equal(init.result.serverInfo.name, "lumine-mcp");
      assert.equal(init.result.protocolVersion, "2025-11-25");

      const callResponse = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json", "Mcp-Session-Id": session },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "GetProjectPaths", arguments: {} },
        }),
      });
      const call = await callResponse.json();
      assert.equal(call.result.isError, false);
      assert.equal(Array.isArray(JSON.parse(call.result.content[0].text)), true);
    });

    it("registers and unregisters external tools", async () => {
      const disposable = mainModule.consumeMcpTools([
        {
          name: "SpecTool",
          description: "A spec-only tool",
          inputSchema: { type: "object", properties: {}, required: [] },
          annotations: { readOnlyHint: true },
          execute: () => ({ hello: "lumine" }),
        },
      ]);

      let { tools } = await (await get("/tools")).json();
      assert.ok(tools.map((t) => t.name).includes("SpecTool"));

      const result = await (await post("/tools/SpecTool", "{}")).json();
      assert.equal(result.success, true);
      assert.deepEqual(result.data, { hello: "lumine" });

      disposable.dispose();
      ({ tools } = await (await get("/tools")).json());
      assert.ok(!tools.map((t) => t.name).includes("SpecTool"));
    });

    describe("request-scoped observation", () => {
      let session;
      const rpc = (body, signal, targetSession = session) =>
        fetch(`${base}/mcp`, {
          method: "POST",
          signal,
          headers: { ...auth, "Content-Type": "application/json", "Mcp-Session-Id": targetSession },
          body: JSON.stringify(body),
        });
      const waitCall = (id) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "WaitSpec", arguments: {} },
      });
      beforeEach(async () => {
        const init = await post("/mcp", {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        });
        session = init.headers.get("mcp-session-id");
      });

      function registerWait() {
        let context;
        bridgeApi.setExternalTools(
          new Map([
            [
              "WaitSpec",
              {
                name: "WaitSpec",
                execute: (_args, nextContext) => {
                  context = nextContext;
                  return new Promise((resolve) =>
                    context.signal.addEventListener("abort", () => resolve({ cancelled: true }), {
                      once: true,
                    }),
                  );
                },
              },
            ],
          ]),
        );
        return () => context;
      }

      it("returns object results as structured MCP content alongside JSON text", async () => {
        bridgeApi.setExternalTools(
          new Map([
            [
              "WaitSpec",
              { name: "WaitSpec", execute: () => ({ executionId: "e1", status: "queued" }) },
            ],
          ]),
        );
        const answer = await (await rpc(waitCall(2))).json();
        assert.deepEqual(answer.result.structuredContent, { executionId: "e1", status: "queued" });
        assert.deepEqual(
          JSON.parse(answer.result.content[0].text),
          answer.result.structuredContent,
        );
      });

      it("keeps text compatibility for clients negotiating the oldest protocol", async () => {
        const initialized = await post("/mcp", {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26" },
        });
        const oldSession = initialized.headers.get("mcp-session-id");
        bridgeApi.setExternalTools(
          new Map([["WaitSpec", { name: "WaitSpec", execute: () => ({ status: "ready" }) }]]),
        );
        const answer = await (await rpc(waitCall(2), undefined, oldSession)).json();
        assert.equal(answer.result.structuredContent, undefined);
        assert.deepEqual(JSON.parse(answer.result.content[0].text), { status: "ready" });
      });

      it("ignores malformed cancellation parameters without affecting active work", async () => {
        const context = registerWait();
        const pendingCall = rpc(waitCall(2));
        await conditionPromise(() => context());
        assert.equal(
          (await rpc({ jsonrpc: "2.0", method: "notifications/cancelled", params: null })).status,
          202,
        );
        assert.equal(context().signal.aborted, false);
        await rpc({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
        assert.equal((await pendingCall).status, 202);
      });

      it("cancels only the requesting session and leaves later calls available", async () => {
        const context = registerWait();
        const pendingCall = rpc(waitCall(2));
        await conditionPromise(() => context());
        const otherInit = await post("/mcp", {
          jsonrpc: "2.0",
          id: 3,
          method: "initialize",
          params: {},
        });
        const otherSession = otherInit.headers.get("mcp-session-id");
        await rpc(
          { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } },
          undefined,
          otherSession,
        );
        assert.equal(context().signal.aborted, false);
        await rpc({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
        assert.equal((await pendingCall).status, 202);
        assert.equal(context().signal.aborted, true);
        assert.equal((await rpc({ jsonrpc: "2.0", id: 4, method: "ping" })).status, 200);
      });

      it("aborts observation when its HTTP caller disconnects", async () => {
        const context = registerWait();
        const controller = new AbortController();
        const pendingCall = rpc(waitCall(2), controller.signal).catch(() => null);
        await conditionPromise(() => context());
        controller.abort();
        await pendingCall;
        await conditionPromise(() => context().signal.aborted);
      });

      it("retires observations when their provider is replaced", async () => {
        const context = registerWait();
        const pendingCall = rpc(waitCall(2));
        await conditionPromise(() => context());
        bridgeApi.setExternalTools(
          new Map([["WaitSpec", { name: "WaitSpec", execute: () => ({ generation: "new" }) }]]),
        );
        assert.equal((await pendingCall).status, 202);
        assert.equal(context().signal.aborted, true);
        assert.equal(
          (await (await rpc(waitCall(3))).json()).result.structuredContent.generation,
          "new",
        );
      });

      it("ends session observations before completing DELETE", async () => {
        const context = registerWait();
        const pendingCall = rpc(waitCall(2));
        await conditionPromise(() => context());
        const response = await fetch(`${base}/mcp`, {
          method: "DELETE",
          headers: { ...auth, "Mcp-Session-Id": session },
        });
        assert.equal(response.status, 204);
        assert.equal((await pendingCall).status, 202);
        assert.equal(context().signal.aborted, true);
      });
    });

    it("reserves ConnectToLumine against external providers", async () => {
      const disposable = mainModule.consumeMcpTools([
        { name: "ConnectToLumine", execute: () => ({ token: "not allowed" }) },
      ]);

      const { tools } = await (await get("/tools")).json();
      assert.ok(!tools.map((tool) => tool.name).includes("ConnectToLumine"));
      disposable.dispose();
    });

    // The shim owns the host-facing lifecycle so it can offer a connector
    // before any editor has been selected. Its hidden bridge session begins
    // only after that window's user approves it.
    describe("the stdio server", () => {
      let server, lines, pending, notifications, notificationWaiters, httpSession, nextId;

      const ask = (message) => {
        const answer = new Promise((resolve) => pending.push(resolve));
        server.stdin.write(JSON.stringify(message) + "\n");
        return answer;
      };

      const tell = (message) => server.stdin.write(JSON.stringify(message) + "\n");

      const waitForNotification = (method) => {
        const existing = notifications.findIndex((message) => message.method === method);
        if (existing !== -1) return Promise.resolve(notifications.splice(existing, 1)[0]);
        return new Promise((resolve) => notificationWaiters.push({ method, resolve }));
      };

      const overHttp = async (message) => {
        const headers = { ...auth, "Content-Type": "application/json" };
        if (httpSession) headers["Mcp-Session-Id"] = httpSession;
        const response = await fetch(`${base}/mcp`, {
          method: "POST",
          headers,
          body: JSON.stringify(message),
        });
        const issued = response.headers.get("mcp-session-id");
        if (issued) httpSession = issued;
        return response.status === 202 ? null : response.json();
      };

      const INITIALIZE = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", clientInfo: { name: "spec" } },
      };

      const spawnServer = (env = {}) => {
        const child = require("child_process").spawn(
          process.execPath,
          [path.join(__dirname, "../..", "lib", "server.js")],
          {
            env: {
              ...process.env,
              ELECTRON_RUN_AS_NODE: "1",
              LUMINE_BRIDGE_PORT: String(bridge.port),
              // Deliberately present: credentials inherited from an old setup
              // must never bypass the new approval flow.
              LUMINE_BRIDGE_TOKEN: bridge.token,
              ...env,
            },
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          },
        );
        require("readline")
          .createInterface({ input: child.stdout })
          .on("line", (line) => {
            const message = JSON.parse(line);
            lines.push(message);
            if (message.method && message.id === undefined) {
              const waiter = notificationWaiters.findIndex(
                (candidate) => candidate.method === message.method,
              );
              if (waiter === -1) notifications.push(message);
              else notificationWaiters.splice(waiter, 1)[0].resolve(message);
            } else {
              pending.shift()?.(message);
            }
          });
        return child;
      };

      const stopServer = async () => {
        if (!server) return;
        const child = server;
        server = null;
        child.stdin.end();
        await new Promise((resolve) => child.once("exit", resolve));
      };

      const restartServer = async (env = {}) => {
        await stopServer();
        lines = [];
        pending = [];
        notifications = [];
        notificationWaiters = [];
        server = spawnServer(env);
      };

      const initializeShim = async () => {
        const answer = await ask(INITIALIZE);
        tell({ jsonrpc: "2.0", method: "notifications/initialized" });
        return answer;
      };

      const connectShim = async ({ port, allow = true } = {}) => {
        const id = nextId++;
        const connecting = ask({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "ConnectToLumine",
            arguments: port === undefined ? {} : { port },
          },
        });
        const notification = await waitForAuthorizationNotification();
        notification.getOptions().buttons[allow ? 0 : 1].onDidClick();
        return connecting;
      };

      it("keeps stdio requests and cancellation flowing while an observation waits", async () => {
        await initializeShim();
        await connectShim();
        let context;
        bridgeApi.setExternalTools(
          new Map([
            [
              "WaitSpec",
              {
                name: "WaitSpec",
                execute: (_args, nextContext) => {
                  context = nextContext;
                  return new Promise((resolve) =>
                    context.signal.addEventListener("abort", () => resolve({ cancelled: true }), {
                      once: true,
                    }),
                  );
                },
              },
            ],
          ]),
        );
        const waitId = nextId++;
        tell({
          jsonrpc: "2.0",
          id: waitId,
          method: "tools/call",
          params: { name: "WaitSpec", arguments: {} },
        });
        await conditionPromise(() => context);
        const pingId = nextId++;
        assert.equal((await ask({ jsonrpc: "2.0", id: pingId, method: "ping" })).id, pingId);
        tell({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: waitId } });
        await conditionPromise(() => context.signal.aborted);
        const listing = await ask({ jsonrpc: "2.0", id: nextId++, method: "tools/list" });
        assert.equal(
          listing.result.tools.some((tool) => tool.name === "WaitSpec"),
          true,
        );
        assert.equal(
          lines.some((message) => message.id === waitId),
          false,
        );
      });

      beforeEach(() => {
        lines = [];
        pending = [];
        notifications = [];
        notificationWaiters = [];
        httpSession = null;
        nextId = 10;
        server = spawnServer();
      });

      afterEach(() => stopServer());

      it("answers initialize exactly as the bridge does", async () => {
        assert.deepEqual(await ask(INITIALIZE), await overHttp(INITIALIZE));
      });

      it("starts disconnected with only ConnectToLumine", async () => {
        await initializeShim();
        const answer = await ask({ jsonrpc: "2.0", id: 2, method: "tools/list" });

        assert.deepEqual(
          answer.result.tools.map((tool) => tool.name),
          ["ConnectToLumine"],
        );
        assert.equal(authorizationNotification(), undefined);
      });

      it("uses the terminal port only as the default for an approved connection", async () => {
        await initializeShim();
        const connected = await connectShim();
        assert.equal(connected.result.isError, false);
        assert.ok(connected.result.content[0].text.includes(String(bridge.port)));

        const answer = await ask({ jsonrpc: "2.0", id: 3, method: "tools/list" });
        const names = answer.result.tools.map((tool) => tool.name);
        assert.equal(names[0], "ConnectToLumine");
        assert.ok(names.includes("GetActiveEditor"));
        assert.ok(!JSON.stringify(lines).includes(bridge.token));
      });

      it("requires an explicit port without the terminal environment", async () => {
        await restartServer({ LUMINE_BRIDGE_PORT: "", LUMINE_BRIDGE_TOKEN: bridge.token });
        await initializeShim();

        const missing = await ask({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "ConnectToLumine", arguments: {} },
        });
        assert.equal(missing.result.isError, true);
        assert.equal(authorizationNotification(), undefined);

        const connected = await connectShim({ port: bridge.port });
        assert.equal(connected.result.isError, false);
      });

      it("keeps the current window when a switch is denied", async () => {
        const otherBridge = await bridgeApi.startBridge({ port: 0 });
        try {
          await initializeShim();
          await connectShim();
          const denied = await connectShim({ port: otherBridge.port, allow: false });

          assert.equal(denied.result.isError, true);
          const answer = await ask({ jsonrpc: "2.0", id: 5, method: "tools/list" });
          assert.ok(answer.result.tools.map((tool) => tool.name).includes("GetActiveEditor"));
        } finally {
          await bridgeApi.stopBridge(otherBridge);
        }
      });

      it("switches to another approved window and does not fall back when it closes", async () => {
        let otherBridge = await bridgeApi.startBridge({ port: 0 });
        try {
          await initializeShim();
          await connectShim();
          const switched = await connectShim({ port: otherBridge.port });
          assert.ok(switched.result.content[0].text.includes("Switched"));

          await waitForNotification("notifications/tools/list_changed");
          const changed = waitForNotification("notifications/tools/list_changed");
          await bridgeApi.stopBridge(otherBridge);
          otherBridge = null;
          await changed;

          const answer = await ask({ jsonrpc: "2.0", id: 6, method: "tools/list" });
          assert.deepEqual(
            answer.result.tools.map((tool) => tool.name),
            ["ConnectToLumine"],
          );
        } finally {
          if (otherBridge) await bridgeApi.stopBridge(otherBridge);
        }
      });

      it("relays notifications from the selected bridge", async () => {
        await initializeShim();
        await connectShim();
        await waitForNotification("notifications/tools/list_changed");
        await conditionPromise(() => bridgeApi.openStreamCount() > 0);
        const relayed = waitForNotification("notifications/tools/list_changed");
        bridgeApi.setExternalTools(
          new Map([["SpecTool", { name: "SpecTool", execute: () => null }]]),
        );
        assert.deepEqual(await relayed, {
          jsonrpc: "2.0",
          method: "notifications/tools/list_changed",
        });
      });

      it("answers ping without selecting a window", async () => {
        const answer = await ask({ jsonrpc: "2.0", id: 3, method: "ping" });
        assert.deepEqual(answer, { jsonrpc: "2.0", id: 3, result: {} });
      });

      it("answers every message of a batch", async () => {
        const answer = await ask([
          { jsonrpc: "2.0", id: 4, method: "ping" },
          { jsonrpc: "2.0", id: 5, method: "ping" },
        ]);
        assert.deepEqual(answer, [
          { jsonrpc: "2.0", id: 4, result: {} },
          { jsonrpc: "2.0", id: 5, result: {} },
        ]);
      });

      it("says nothing back to a notification", async () => {
        tell({ jsonrpc: "2.0", method: "notifications/initialized" });
        assert.deepEqual(await ask({ jsonrpc: "2.0", id: 6, method: "ping" }), {
          jsonrpc: "2.0",
          id: 6,
          result: {},
        });
        assert.equal(lines.length, 1);
      });

      it("reports a malformed line without asking the bridge", async () => {
        const answer = new Promise((resolve) => pending.push(resolve));
        server.stdin.write("not json\n");
        assert.equal((await answer).error.code, -32700);
      });

      it("cancels a pending approval when the MCP host exits", async () => {
        await initializeShim();
        ask({
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "ConnectToLumine", arguments: {} },
        });
        const notification = await waitForAuthorizationNotification();
        const child = server;
        server = null;

        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.stdin.end();
        await exited;
        await conditionPromise(() => notification.isDismissed());
      });
    });
  });
});
