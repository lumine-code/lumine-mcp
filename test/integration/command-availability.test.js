const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("MCP bridge lifecycle command availability", () => {
  let main;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("lumine-mcp.autoStart", false);
    main = (await lumine.packages.activatePackage("lumine-mcp")).mainModule;
  });
  afterEach(() => {
    main.bridge = null;
    main.startPromise = null;
  });
  it("uses cached bridge and pending start state without starting the service", (t) => {
    const target = lumine.workspace.getElement(),
      has = (id) => lumine.commands.canDispatch(target, "lumine-mcp:" + id);
    const start = t.mock.method(main, "startBridge", () => {
      throw new Error("query started bridge");
    });
    assert.equal(has("start"), true);
    assert.equal(has("stop"), false);
    main.startPromise = Promise.resolve();
    assert.equal(has("start"), false);
    assert.equal(has("stop"), true);
    main.startPromise = null;
    main.bridge = { port: 3000 };
    assert.equal(has("start"), false);
    assert.equal(has("stop"), true);
    assert.equal(start.mock.callCount(), 0);
  });
});
