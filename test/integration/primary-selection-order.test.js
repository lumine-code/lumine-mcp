const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("MCP primary selection ordering", () => {
  let editor, tools;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    lumine.config.set("lumine-mcp.autoStart", false);
    const pack = await lumine.packages.activatePackage("lumine-mcp");
    ({ tools } = require(path.join(pack.path, "lib/tools")));
    editor = await lumine.workspace.open();
    editor.setText("alpha\nbeta\ngamma\n");
    globalThis.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    editor?.destroy();
    if (lumine.packages.isPackageActive("lumine-mcp"))
      await lumine.packages.deactivatePackage("lumine-mcp");
    if (lumine.packages.isPackageLoaded("lumine-mcp"))
      await lumine.packages.unloadPackage("lumine-mcp");
    lumine.config.unset("lumine-mcp.autoStart");
    editor = tools = null;
  });

  it("returns the editor's actual primary selection first", () => {
    editor.setSelectedBufferRanges([
      [
        [0, 1],
        [0, 3],
      ],
      [
        [2, 2],
        [2, 4],
      ],
    ]);
    const primary = editor.getLastSelection();
    const result = tools.GetSelections.execute();
    assert.equal(result.length, 2);
    const range = primary.getBufferRange();
    assert.deepEqual(result[0].range.start, { row: range.start.row, column: range.start.column });
    assert.deepEqual(result[0].range.end, { row: range.end.row, column: range.end.column });
    assert.equal(result[0].text, "mm");
    assert.equal(result[1].text, "lp");
  });

  it("makes the first supplied selection the actual primary without mutating the input", () => {
    const selections = Object.freeze([
      Object.freeze({ start: { row: 1, column: 1 }, end: { row: 1, column: 3 } }),
      Object.freeze({ start: { row: 2, column: 2 }, end: { row: 2, column: 4 } }),
    ]);
    assert.deepEqual(tools.SetSelections.execute({ selections }), { set: true, count: 2 });
    assert.deepEqual(editor.getLastSelection().getBufferRange().serialize(), [
      [1, 1],
      [1, 3],
    ]);
    assert.equal(editor.getLastSelection().getText(), "et");
    assert.deepEqual(selections[0].start, { row: 1, column: 1 });
  });

  it("keeps ordinary single-cursor behavior", () => {
    assert.deepEqual(
      tools.SetSelections.execute({ selections: [{ start: { row: 1, column: 2 } }] }),
      { set: true, count: 1 },
    );
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 2]);
    assert.deepEqual(tools.GetSelections.execute(), [
      {
        text: "",
        isEmpty: true,
        range: { start: { row: 1, column: 2 }, end: { row: 1, column: 2 } },
      },
    ]);
  });
});
