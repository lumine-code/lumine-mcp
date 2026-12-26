const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { tools, executeTool } = require("../../lib/tools");

describe("MCP bounded text tools", () => {
  let editor;
  beforeEach(async () => {
    editor = await lumine.workspace.open();
  });
  afterEach(() => editor?.destroy());

  function hugeSource() {
    const buffer = editor.getBuffer();
    buffer.setText("word".repeat(8192));
    let source = buffer.getTextSnapshot();
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    buffer.setTextInRange(buffer.getRange(), source);
    buffer.clearUndoStack();
    return source;
  }

  it("pages a line above the native string limit without a whole-line read", (t) => {
    const source = hugeSource();
    const originalGetText = editor.getText;
    const text = t.mock.method(editor, "getText", () => {
      throw new Error("Whole-buffer read");
    });
    const originalLineTextForBufferRow = editor.lineTextForBufferRow;
    const line = t.mock.method(editor, "lineTextForBufferRow", () => {
      throw new Error("Whole-line read");
    });
    try {
      const first = tools.ReadText.execute({ maxUnits: 12 });
      assert.equal(first.content, "wordwordword");
      assert.equal(first.hasMore, true);
      assert.deepEqual(first.nextPosition, { row: 0, column: 12 });
      const next = tools.ReadText.execute({
        start: first.nextPosition,
        revision: first.revision,
        maxUnits: 8,
      });
      assert.equal(next.content, "wordword");
      const last = tools.ReadText.execute({ start: { row: 0, column: source.length - 4 } });
      assert.equal(last.content, "word");
      assert.equal(last.hasMore, false);
      assert.equal(last.nextPosition, null);
    } finally {
      text.mock.mockImplementation(originalGetText);
      line.mock.mockImplementation(originalLineTextForBufferRow);
    }
  });

  it("preserves CRLF and surrogate boundaries and rejects changed pagination revisions", () => {
    editor.setText("ab\r\n😀cd");
    let result = tools.ReadText.execute({ maxUnits: 3 });
    const revision = result.revision;
    assert.equal(result.content, "ab");
    let all = result.content;
    while (result.hasMore) {
      result = tools.ReadText.execute({ start: result.nextPosition, maxUnits: 3, revision });
      all += result.content;
    }
    assert.equal(all, "ab\r\n😀cd");
    editor.insertText("changed");
    assert.throws(
      () => tools.ReadText.execute({ revision }),
      (error) => error instanceof Error && /revision changed/.test(error.message),
    );
  });

  it("preflights replaced text before mutation and supports explicit omission", async () => {
    const source = hugeSource();
    const args = {
      text: "short",
      start: { row: 0, column: 0 },
      end: { row: 0, column: source.length },
    };
    const refused = await executeTool("WriteText", args);
    assert.equal(refused.success, false);
    assert.ok(refused.error.includes("budget"));
    assert.equal(editor.getBuffer().getTextSnapshot().equals(source), true);
    assert.equal(editor.getBuffer().undo(), false);
    const accepted = await executeTool("WriteText", { ...args, returnOldText: false });
    assert.equal(accepted.data.written, true);
    assert.equal(Object.hasOwn(accepted.data, "oldText"), false);
    assert.equal(editor.getText(), "short");
    editor.undo();
    assert.equal(editor.getBuffer().getTextSnapshot().equals(source), true);
  });

  it("rejects excess selection metadata before copying ranges", (t) => {
    t.mock.method(editor, "getCursorCount", () => 2001);
    const ranges = t.mock.method(editor, "getSelectedBufferRanges");
    assert.throws(
      () => tools.GetSelections.execute({ includeText: false }),
      (error) => error instanceof Error && /2,000/.test(error.message),
    );
    assert.equal(ranges.mock.callCount(), 0);
  });

  it("returns huge selection metadata without reading selection text", (t) => {
    const source = hugeSource();
    editor.selectAll();
    const selected = t.mock.method(editor.getBuffer(), "getTextInRange", () => {
      throw new Error("Selection text read");
    });
    try {
      assert.throws(
        () => tools.GetSelections.execute(),
        (error) => error instanceof Error && /budget/.test(error.message),
      );
      const result = tools.GetSelections.execute({ includeText: false });
      assert.equal(result[0].length, source.length);
      assert.equal(Object.hasOwn(result[0], "text"), false);
    } finally {
      selected.mock.restore();
    }
  });
});
