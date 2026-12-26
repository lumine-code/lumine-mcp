const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { executeTool } = require("../../lib/tools");

describe("lumine-mcp builtin tools", () => {
  let directory, filePath;

  const run = async (name, args = {}) => {
    const result = await executeTool(name, args);
    if (!result.success) throw new Error(`${name} failed: ${result.error}`);
    return result.data;
  };

  beforeEach(() => {
    // Realpathed: on macOS the temp directory is reached through a symlink,
    // and the editor reports the resolved path rather than the one given.
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lumine-mcp-tools-")));
    filePath = path.join(directory, "sample.js");
    fs.writeFileSync(filePath, "one\ntwo\nthree\nfour\nfive\n");
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  });

  describe("finding an editor by path", () => {
    beforeEach(async () => {
      await lumine.workspace.open(filePath);
    });

    // A model writes a path however it happens to have it, and === against
    // what the editor holds used to answer "no such editor" without a word.
    it("matches a path spelled differently from the way the editor holds it", async () => {
      const awkward = path.join(directory, ".", "sample.js").replace(/\\/g, "/");
      assert.deepEqual(await run("SaveFile", { path: awkward }), { saved: true, path: filePath });
    });

    if (process.platform === "win32") {
      it("matches case-insensitively on Windows, as the filesystem does", async () => {
        const shouted = filePath.toUpperCase();
        assert.equal((await run("SaveFile", { path: shouted })).saved, true);
      });
    }

    it("matches a path relative to a project root", async () => {
      lumine.project.setPaths([directory]);
      assert.equal((await run("SaveFile", { path: "sample.js" })).saved, true);
    });

    it("resolves relative paths in project order without enumerating editors", async (t) => {
      const preferred = path.join(directory, "preferred");
      fs.mkdirSync(preferred);
      const other = path.join(preferred, "sample.js");
      fs.writeFileSync(other, "preferred");
      await lumine.workspace.open(other);
      lumine.project.setPaths([preferred, directory]);
      const scan = t.mock.method(lumine.workspace, "getTextEditors");
      assert.equal((await run("ReadText", { path: "sample.js" })).path, other);
      assert.equal(await run("ReadText", { path: "not-open.js" }), null);
      assert.equal(scan.mock.callCount(), 0);
    });

    it("writes at the active split's cursor and respects cancelled or refused edits", async (t) => {
      const original = lumine.workspace.getActiveTextEditor();
      const split = original.copy();
      lumine.workspace.paneForItem(original).splitRight({ items: [split] });
      original.setCursorBufferPosition([0, 0]);
      split.setCursorBufferPosition([1, 0]);
      const args = { path: filePath, text: "inserted " };
      assert.deepEqual(await run("WriteText", args), { written: true, path: filePath });
      assert.equal(original.lineTextForBufferRow(1), "inserted two");
      t.mock.method(split, "insertText", async () => false);
      assert.deepEqual(await run("WriteText", args), { written: false });
      split.setReadOnly(true);
      assert.deepEqual(await run("WriteText", { ...args, start: { row: 0, column: 0 } }), {
        written: false,
      });
      assert.equal(original.lineTextForBufferRow(0), "one");
    });

    it("keeps the active window's matching tab through a focus change while closing", async () => {
      const workspace = lumine.workspace;
      globalThis.attachToDOM(workspace.getElement());
      const original = workspace.getActiveTextEditor();
      const main = workspace.paneForItem(original);
      const extra = await workspace.openEditorWindow({ show: false });
      const split = original.copy();
      const listener = workspace.onWillDestroyPaneItem(async ({ item }) => {
        if (item !== split) return;
        await Promise.resolve();
        main.activate();
      });
      try {
        const pane = extra.getEditorContainer().getActivePane();
        pane.activateItem(split, { activatePane: true });
        pane.activateItem(workspace.buildTextEditor(), { activatePane: true });
        assert.deepEqual(await run("CloseFile", { path: filePath }), {
          closed: true,
          path: filePath,
        });
        assert.equal(split.isDestroyed(), true);
        assert.equal(workspace.getActiveTextEditor(), original);
      } finally {
        listener.dispose();
        await workspace.discardEditorWindows();
      }
    });

    it("preserves a tab repointed by an awaited close listener", async () => {
      const editor = lumine.workspace.getActiveTextEditor();
      const renamed = path.join(directory, "renamed.js");
      const listener = lumine.workspace.onWillDestroyPaneItem(async ({ item }) => {
        if (item !== editor) return;
        await Promise.resolve();
        editor.getBuffer().setPath(renamed);
      });
      try {
        assert.deepEqual(await run("CloseFile", { path: filePath }), { closed: false });
        assert.equal(editor.isDestroyed(), false);
        assert.equal((await run("ReadText", { path: renamed })).path, renamed);
      } finally {
        listener.dispose();
      }
    });

    it("stops before closing when a save observer moves the file away and back", async (t) => {
      const editor = lumine.workspace.getActiveTextEditor();
      const close = t.mock.method(lumine.workspace.paneForItem(editor), "destroyItem");
      const buffer = editor.getBuffer();
      editor.setText("saved\n");
      const listener = buffer.onDidSave(() => {
        buffer.setPath(path.join(directory, "temporary.js"));
        buffer.setPath(filePath);
      });
      try {
        assert.deepEqual(await run("CloseFile", { path: filePath, save: true }), { closed: false });
        assert.equal(close.mock.callCount(), 0);
        assert.equal(editor.getFileState(), "unmodified");
        assert.equal(editor.getPath(), filePath);
      } finally {
        listener.dispose();
      }
    });

    it("keeps a tab after an awaited listener moves its path away and back", async () => {
      const editor = lumine.workspace.getActiveTextEditor();
      const listener = lumine.workspace.onWillDestroyPaneItem(async ({ item }) => {
        if (item !== editor) return;
        await Promise.resolve();
        editor.getBuffer().setPath(path.join(directory, "temporary.js"));
        editor.getBuffer().setPath(filePath);
      });
      try {
        assert.deepEqual(await run("CloseFile", { path: filePath }), { closed: false });
        assert.equal(editor.isDestroyed(), false);
        assert.equal(editor.getPath(), filePath);
      } finally {
        listener.dispose();
      }
    });

    it("closes an untitled tab after its first successful Save As", async (t) => {
      const editor = await lumine.workspace.open();
      editor.setText("saved\n");
      const destination = path.join(directory, "accepted.js");
      const window = lumine.workspace.paneForItem(editor).getContainer().getWindow();
      t.mock.method(
        window,
        "showSaveDialog",
        ((value) => () => {
          return Promise.resolve(value);
        })({ filePath: destination }),
      );
      assert.deepEqual(await run("CloseFile", { save: true }), { closed: true, path: destination });
      assert.equal(editor.isDestroyed(), true);
      assert.equal(fs.readFileSync(destination, "utf8"), "saved\n");
    });

    it("says so plainly when nothing matches", async () => {
      const answer = await run("SaveFile", { path: path.join(directory, "absent.js") });
      assert.deepEqual(answer, { saved: false });
    });

    it("closes the editor a path names", async () => {
      lumine.config.set("lumine-mcp.toolList", []);
      const answer = await run("CloseFile", { path: filePath.replace(/\\/g, "/") });
      assert.equal(answer.closed, true);
      assert.ok(lumine.workspace.getTextEditors().length === 0);
    });
  });

  // The one thing these two do that the agent's own file tools cannot: read
  // and write what the user has in front of them but has not saved. Reading
  // such a file from disk answers with content the user has already changed,
  // and writing it there throws that work away.
  describe("unsaved buffers", () => {
    let other, otherPath;

    beforeEach(async () => {
      otherPath = path.join(directory, "other.js");
      fs.writeFileSync(otherPath, "on disk\n");
      other = await lumine.workspace.open(otherPath);
      other.setText("in the buffer\n");
      // Opened second, then left behind: the point is that neither tool needs
      // the file it acts on to be the one the user is looking at.
      await lumine.workspace.open(filePath);
    });

    it("reads a modified buffer the user is not looking at", async () => {
      const answer = await run("ReadText", { path: otherPath });
      assert.equal(answer.content, "in the buffer\n");
      assert.equal(answer.fileState, "modified");
      assert.equal(answer.path, otherPath);
      assert.equal(fs.readFileSync(otherPath, "utf8"), "on disk\n");
    });

    it("still reads the active editor when given no path", async () => {
      assert.equal((await run("ReadText")).path, filePath);
    });

    it("reports a buffer that matches its file as unmodified", async () => {
      assert.equal((await run("ReadText", { path: filePath })).fileState, "unmodified");
    });

    it("writes into a buffer the user is not looking at", async () => {
      const answer = await run("WriteText", {
        path: otherPath,
        text: "written\n",
        start: { row: 0, column: 0 },
        end: { row: 0, column: 13 },
      });
      assert.equal(answer.written, true);
      assert.equal(answer.oldText, "in the buffer");
      assert.equal(other.getText(), "written\n\n");
      // Left unsaved, for the user to look at before it reaches disk.
      assert.equal(fs.readFileSync(otherPath, "utf8"), "on disk\n");
    });

    it("says so plainly when the path names no open editor", async () => {
      const absent = { path: path.join(directory, "closed.js"), text: "x" };
      assert.equal(await run("ReadText", { path: absent.path }), null);
      assert.deepEqual(await run("WriteText", absent), { written: false });
    });

    // GetOpenEditors is where a caller learns it must not read from disk.
    it("reports which open files hold unsaved work", async () => {
      const dirty = (await run("GetOpenEditors")).filter(
        (editor) => editor.fileState !== "unmodified",
      );
      assert.deepEqual(
        dirty.map((editor) => editor.path),
        [otherPath],
      );
    });
  });

  describe("ReadText", () => {
    beforeEach(async () => {
      await lumine.workspace.open(filePath);
    });

    // The same field used to be {start: number, end: number} when paginating
    // and {start: {row, column}, …} when not, which nothing could rely on.
    it("reports its range as positions whichever way it is called", async () => {
      const shapes = [
        await run("ReadText", { offset: 1, limit: 2 }),
        await run("ReadText", { start: { row: 0, column: 0 }, end: { row: 1, column: 3 } }),
        await run("ReadText"),
      ];
      for (const answer of shapes) {
        assert.equal(typeof answer.range.start.row, "number");
        assert.equal(typeof answer.range.start.column, "number");
        assert.equal(typeof answer.range.end.row, "number");
        assert.equal(typeof answer.range.end.column, "number");
      }
    });

    it("pages through a file and says when there is more", async () => {
      const first = await run("ReadText", { offset: 0, limit: 2 });
      assert.equal(first.content, "one\ntwo");
      assert.equal(first.hasMore, true);

      const last = await run("ReadText", { offset: 4, limit: 2 });
      assert.equal(last.content, "five\n");
      assert.equal(last.hasMore, false);
    });

    // Both used to build a range whose end came before its start, which the
    // buffer read backwards and answered with lines nobody asked for.
    it("answers an offset past the end without reading backwards", async () => {
      const answer = await run("ReadText", { offset: 500, limit: 10 });
      assert.ok(answer.range.start.row < answer.totalLines);
      assert.ok(answer.range.end.row >= answer.range.start.row);
      assert.equal(answer.hasMore, false);
    });

    it("reads nothing for a limit of nothing", async () => {
      const answer = await run("ReadText", { offset: 0, limit: 0 });
      assert.equal(answer.content, "");
      assert.equal(answer.hasMore, true);
    });
  });

  describe("project paths", () => {
    beforeEach(() => {
      lumine.project.setPaths([]);
    });

    // The description promised this check and there never was one: any string
    // at all was answered with {added: true}.
    it("refuses a path that is not a directory", async () => {
      assert.deepEqual(await run("AddProjectPath", { path: filePath }), {
        added: false,
        error: "not_a_directory",
        path: filePath,
      });
      assert.deepEqual(await run("AddProjectPath", { path: path.join(directory, "nowhere") }), {
        added: false,
        error: "not_a_directory",
        path: path.join(directory, "nowhere"),
      });
      assert.deepEqual(lumine.project.getPaths(), []);
    });

    it("adds a directory once", async () => {
      assert.deepEqual(await run("AddProjectPath", { path: directory }), {
        added: true,
        path: directory,
      });
      assert.deepEqual(await run("AddProjectPath", { path: directory }), {
        added: false,
        error: "already_a_project_root",
        path: directory,
      });
      assert.deepEqual(lumine.project.getPaths(), [directory]);
    });

    it("removes a root spelled differently from the way it was added", async () => {
      lumine.config.set("lumine-mcp.toolList", []);
      lumine.project.setPaths([directory]);
      const awkward = path.join(directory, ".").replace(/\\/g, "/");
      assert.deepEqual(await run("RemoveProjectPath", { path: awkward }), {
        removed: true,
        path: directory,
      });
      assert.deepEqual(lumine.project.getPaths(), []);
    });

    it("reports a root it does not hold", async () => {
      assert.deepEqual(await run("RemoveProjectPath", { path: directory }), { removed: false });
    });
  });

  describe("every tool's declared behaviour", () => {
    const { tools } = require("../../lib/tools");

    it("says whether it writes, and what that means if it does", () => {
      for (const tool of Object.values(tools)) {
        assert.equal(typeof tool.title, "string");
        assert.equal(typeof tool.annotations.readOnlyHint, "boolean");
        assert.equal(tool.annotations.openWorldHint, false);
        if (tool.annotations.readOnlyHint) continue;
        // destructiveHint defaults to true, so a writing tool that leaves it
        // out is described to a host as destructive whether it is or not.
        assert.equal(typeof tool.annotations.destructiveHint, "boolean");
        assert.equal(typeof tool.annotations.idempotentHint, "boolean");
      }
    });
  });
});
