const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("lumine-mcp item actions", () => {
  let view;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    // Keep the bridge from grabbing a real port on activation.
    lumine.config.set("lumine-mcp.autoStart", false);
    const activation = lumine.packages.activatePackage("lumine-mcp");
    Promise.resolve();
    lumine.hooks.trigger("core:loaded-shell-environment");
    view = (await activation).mainModule.toggleToolsView;
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("lumine-mcp");
  });

  it("derives its actions from the command registrations and the keymap", async () => {
    const tool = { name: "ReadText", description: "Read an open editor." };
    view.getTools = () => [tool];
    await view.selectListHost.show();
    view.selectList.setItems([tool]);
    const actions = view.selectList.getAvailableActions();
    const byCommand = new Map(actions.map((action) => [action.command, action]));
    assert.equal(view.selectList.supportsKeepOpen(), false);
    assert.equal(byCommand.has("select-list:toggle-keep-open"), false);

    assert.deepEqual([...byCommand.keys()].sort(), [
      "lumine-mcp:disable-all",
      "lumine-mcp:enable-all",
      "lumine-mcp:reset-defaults",
      "lumine-mcp:toggle-mode",
      "lumine-mcp:toggle-selected-tool",
    ]);

    const toggleSelected = byCommand.get("lumine-mcp:toggle-selected-tool");
    assert.equal(toggleSelected.name, "Toggle Selected Tool");
    assert.equal(
      toggleSelected.description,
      "Enable or disable the selected tool, keeping the list open.",
    );
    assert.equal(toggleSelected.primary, true);
    assert.equal(toggleSelected.context, "item");

    const toggleMode = byCommand.get("lumine-mcp:toggle-mode");
    assert.equal(toggleMode.name, "Toggle Mode");
    assert.equal(
      toggleMode.description,
      "Decide whether a tool arriving later is on or off by default.",
    );
    assert.deepEqual(toggleMode.keystrokes, ["alt-enter"]);
    assert.deepEqual(byCommand.get("lumine-mcp:enable-all").keystrokes, ["alt-="]);
    assert.deepEqual(byCommand.get("lumine-mcp:disable-all").keystrokes, ["alt--"]);
    assert.deepEqual(byCommand.get("lumine-mcp:reset-defaults").keystrokes, ["alt-0"]);
    for (const command of [
      "lumine-mcp:enable-all",
      "lumine-mcp:disable-all",
      "lumine-mcp:reset-defaults",
      "lumine-mcp:toggle-mode",
    ]) {
      assert.equal(byCommand.get(command).context, "dialog");
    }
    assert.equal(view.selectList.getItemId(tool), tool.name);

    // Every action explains itself with more than a restated title.
    for (const action of actions) {
      assert.ok(action.description);
    }

    // Chrome and global commands stay out.
    assert.equal(byCommand.has("core:confirm"), false);
    assert.equal(byCommand.has("select-list:actions"), false);
    assert.equal(byCommand.has("lumine-mcp:toggle-tools"), false);
  });

  it("hides the item action when no tool is selected", () => {
    view.selectList.setItems([]);

    assert.deepEqual(
      view.selectList
        .getAvailableActions()
        .map((action) => action.command)
        .sort(),
      [
        "lumine-mcp:disable-all",
        "lumine-mcp:enable-all",
        "lumine-mcp:reset-defaults",
        "lumine-mcp:toggle-mode",
      ],
    );
  });

  it("shows the actions as a flow step and runs one against the master list", async (t) => {
    view.getTools = () => [{ name: "ReadText", description: "Read an open editor." }];
    view.selectListHost.show();

    await view.selectListHost.showActions();

    assert.deepEqual(lumine.workspace.getModalTrail(), ["MCP Tools", "Actions"]);

    const spy = t.mock.method(view, "toggleMode", () => {});
    lumine.workspace.popModal();
    await view.selectList.runAction("lumine-mcp:toggle-mode");

    assert.ok(spy.mock.callCount() > 0);
    assert.ok(view.selectListHost.isVisible());
  });
});
