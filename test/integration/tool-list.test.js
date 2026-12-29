const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const requestLoopback = require("./bridge-client");
const { startBridge, stopBridge, setExternalTools } = require("../../lib/bridge");

// What the toggle list says and what the bridge serves are two answers to the
// same question, and they used to be able to disagree: an empty greenlist read
// as everybody allowed, so "disable all" in greenlist mode drew a cross beside
// every tool and enabled every one of them. These hold the two together.
describe("lumine-mcp tool list", () => {
  let view, bridge, base, auth;

  const servedTools = async () => {
    const response = await requestLoopback(`${base}/tools`, { headers: auth });
    const { tools } = await response.json();
    return tools.map((tool) => tool.name).sort();
  };

  // What the toggle list draws a check beside, by the same rule its rows use.
  const shownAsEnabled = () =>
    view
      .getTools()
      .filter((tool) => {
        const inList = view.toolList.includes(tool.name);
        return view.listMode === "greenlist" ? inList : !inList;
      })
      .map((tool) => tool.name)
      .sort();

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    lumine.config.set("lumine-mcp.autoStart", false);
    const activation = lumine.packages.activatePackage("lumine-mcp");
    Promise.resolve();
    lumine.hooks.trigger("core:loaded-shell-environment");
    view = (await activation).mainModule.toggleToolsView;

    bridge = await startBridge({ port: 0 });
    base = `http://127.0.0.1:${bridge.port}`;
    auth = { Authorization: `Bearer ${bridge.token}` };

    // Shows the list, which is what syncs the view from config.
    view.toggle();
  });

  afterEach(async () => {
    setExternalTools(new Map());
    await stopBridge(bridge);
  });

  describe("a blacklist", () => {
    it("serves everything that is not on it", async () => {
      assert.ok(!(await servedTools()).includes("CloseFile"));
      assert.ok((await servedTools()).includes("GetActiveEditor"));
      assert.deepEqual(await servedTools(), shownAsEnabled());
    });

    it("turns a tool off and on again", async () => {
      view.toggleTool("GetActiveEditor");
      assert.ok(!(await servedTools()).includes("GetActiveEditor"));

      view.toggleTool("GetActiveEditor");
      assert.ok((await servedTools()).includes("GetActiveEditor"));
    });

    it("serves nothing after disable-all", async () => {
      view.disableAll();
      assert.deepEqual(await servedTools(), []);
      assert.deepEqual(shownAsEnabled(), []);
    });

    it("serves everything after enable-all", async () => {
      view.enableAll();
      assert.ok((await servedTools()).includes("CloseFile"));
      assert.deepEqual(await servedTools(), shownAsEnabled());
    });
  });

  describe("a greenlist", () => {
    beforeEach(() => {
      lumine.config.set("lumine-mcp.listMode", "greenlist");
      lumine.config.set("lumine-mcp.toolList", ["GetActiveEditor"]);
      view.toggle();
      view.toggle();
    });

    it("serves only what is on it", async () => {
      assert.deepEqual(await servedTools(), ["GetActiveEditor"]);
      assert.deepEqual(await servedTools(), shownAsEnabled());
    });

    // The one that used to invert: an empty greenlist read as everybody.
    it("serves nothing after disable-all", async () => {
      view.disableAll();
      assert.deepEqual(view.toolList, []);
      assert.deepEqual(await servedTools(), []);
      assert.deepEqual(shownAsEnabled(), []);
    });

    it("serves everything after enable-all", async () => {
      view.enableAll();
      assert.ok((await servedTools()).includes("CloseFile"));
      assert.deepEqual(await servedTools(), shownAsEnabled());
    });
  });

  describe("switching mode", () => {
    // Taking the list at face value across the switch turned every enabled
    // tool off and every disabled one on — on the defaults that left exactly
    // CloseFile and RemoveProjectPath enabled.
    it("keeps the same tools enabled", async () => {
      const before = await servedTools();
      view.toggleMode();
      assert.equal(view.listMode, "greenlist");
      assert.deepEqual(await servedTools(), before);
      assert.deepEqual(shownAsEnabled(), before);
    });

    it("keeps them enabled on the way back too", async () => {
      view.toggleTool("GetOpenEditors");
      const before = await servedTools();
      view.toggleMode();
      view.toggleMode();
      assert.equal(view.listMode, "blacklist");
      assert.deepEqual(await servedTools(), before);
    });

    // Which is the whole point of the mode: what happens to a tool that
    // arrives after the user has finished ruling on the ones they can see.
    it("decides whether a tool registered later arrives on or off", async () => {
      const later = new Map([["LaterTool", { name: "LaterTool", execute: () => null }]]);

      setExternalTools(later);
      assert.ok((await servedTools()).includes("LaterTool"));

      setExternalTools(new Map());
      view.toggleMode();
      setExternalTools(later);
      assert.ok(!(await servedTools()).includes("LaterTool"));
    });
  });

  describe("reset-defaults", () => {
    it("puts back the list and the mode the package ships with", async () => {
      view.toggleMode();
      view.disableAll();

      view.resetDefaults();

      assert.equal(view.listMode, "blacklist");
      // The tools that discard something: a tab and a project root.
      assert.deepEqual(view.toolList, ["CloseFile", "RemoveProjectPath"]);
      const served = await servedTools();
      assert.ok(served.includes("GetActiveEditor"));
      assert.ok(!served.includes("CloseFile"));
    });
  });
});
