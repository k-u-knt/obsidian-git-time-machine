import { ItemView, Menu, Notice, TFile, debounce, setIcon, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { CanvasParseError, countStates, describeCanvasChanges, diffCanvas, nodeTitle, parseCanvas, type CanvasDiff } from "../diff/canvasDiff";
import { describeChunks, type ChangeSummary } from "../diff/describe";
import { chunkWithMode, mergeChange, type RestoreMode } from "../diff/partialRestore";
import { diffText, type Chunk, type TextDiff } from "../diff/textDiff";
import type { Version } from "../history/types";
import type GitTimeMachinePlugin from "../main";
import type { RepoContext } from "../main";
import { defaultRegionState } from "../region/RegionTool";
import type { RestoreAspects, RestorePlan } from "../region/restorePlan";
import { CanvasCompare, type CanvasViewState } from "../render/CanvasCompare";
import { findCanvasEngine } from "../render/nativeCanvas";
import { NativeCanvasCompare } from "../render/NativeCanvasCompare";
import { MarkdownCompare } from "../render/MarkdownCompare";
import { fileKind, looksBinary } from "../render/registry";
import { SourceCompare } from "../render/SourceCompare";
import type { CompareRenderer } from "../render/types";
import { applyCanvasPlan, formatCanvas } from "../restore/canvasWriter";
import { cardTextTarget, parseCardPath } from "../restore/cardTextTarget";
import { EditorSync } from "../restore/EditorSync";
import { textTargetFor } from "../restore/targets";
import { Restorer, StaleWriteError, type TextTarget } from "../restore/Restorer";
import { confirmModal } from "./ConfirmModal";
import { describeError, describeLocateError, locateErrorTitle } from "./messages";
import { Timeline } from "./Timeline";
import { buildTimeline, dayLabel, mergeVersions, timeLabel, type TimelineEntry, type TimelineModel } from "./timelineModel";

export const VIEW_TYPE_TIME_MACHINE = "git-time-machine";

const LARGE_FILE_CHARS = 1024 * 1024;
const LARGE_CHANGE_LINES = 5000;

type Mode = "rendered" | "source";
type Layout = "split" | "inline";

export class TimeMachineView extends ItemView {
  private filePath: string | null = null;
  private renamedFrom: string | null = null;
  private ctx: RepoContext | null = null;
  private versions: Version[] = [];
  private hasMore = false;
  private loadingMore = false;
  private selectedKey = "now";
  /** The note as the user sees it now (open editor, else disk). */
  private liveText = "";
  /** The note at the newest commit. */
  private latestText: string | null = null;
  /** The note at the selected version. */
  private leftText = "";
  private diff: TextDiff | null = null;
  /** Canvas mode only. */
  private canvasDiff: CanvasDiff | null = null;
  private canvasError = "";
  private canvasState: CanvasViewState = freshCanvasState();
  /** "Compare text…": the canvas card whose text is being compared, or null. */
  private focusCard: string | null = null;
  private lastHead: string | null = null;
  private mode: Mode;
  private layout: Layout = "split";
  private allowLarge = false;
  private changeCursor = -1;
  private renderer: CompareRenderer | null = null;
  /** Source mode only: keeps the editable side and its file in step. */
  private sync: EditorSync | null = null;
  private readonly restorer = new Restorer();
  private loadToken = 0;
  private renderToken = 0;
  private headerEl!: HTMLElement;
  private compareEl!: HTMLElement;
  private timeline!: Timeline;
  private readonly scheduleRefresh = debounce(() => void this.refreshLive(), 500, true);
  private readonly writeSoon = debounce(() => void this.flushEditor(), 400, true);

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: GitTimeMachinePlugin,
  ) {
    super(leaf);
    this.mode = plugin.settings.defaultMode;
  }

  getViewType(): string {
    return VIEW_TYPE_TIME_MACHINE;
  }

  getDisplayText(): string {
    return "Time Machine";
  }

  getIcon(): string {
    return "history";
  }

  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("gtm-view");
    this.headerEl = root.createDiv({ cls: "gtm-header" });
    const body = root.createDiv({ cls: "gtm-body" });
    this.compareEl = body.createDiv({ cls: "gtm-compare" });
    this.timeline = new Timeline(body, {
      onSelect: (key) => void this.select(key),
      onJump: (i) => this.jumpTo(i),
      onLoadMore: () => void this.loadMore(),
    });
    this.registerDomEvent(this.timeline.el, "keydown", (ev) => this.onRailKey(ev));
    this.registerEvent(this.app.vault.on("modify", (f) => f.path === this.filePath && this.scheduleRefresh()));
    this.registerEvent(this.app.workspace.on("editor-change", (_ed, info) => info.file?.path === this.filePath && this.scheduleRefresh()));
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        if (oldPath !== this.filePath) return;
        this.renamedFrom = oldPath;
        this.filePath = f.path;
        void this.loadFile();
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (f) => {
        if (f.path === this.filePath) this.showMessage("This file was deleted", "Its history is still in Git. Browsing deleted files arrives with whole-vault mode.");
      }),
    );
    this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => leaf === this.leaf && void this.checkForNewCommits()));
    this.registerInterval(window.setInterval(() => void this.checkForNewCommits(), 60_000));
  }

  async onClose(): Promise<void> {
    this.scheduleRefresh.cancel();
    this.flushEditorNow();
    this.renderer?.destroy();
    this.renderer = null;
  }

  getState(): Record<string, unknown> {
    return { path: this.filePath };
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const path = (state as { path?: unknown } | null)?.path;
    if (typeof path === "string" && path !== this.filePath) {
      this.filePath = path;
      this.renamedFrom = null;
      await this.loadFile();
    }
    await super.setState(state, result);
  }

  // ---------------------------------------------------------------- loading

  private async loadFile(): Promise<void> {
    const token = ++this.loadToken;
    this.resetForFile();
    const path = this.filePath;
    if (!path) return this.showMessage("Open a note to see its history");
    this.showMessage("Loading history…");
    const res = await this.plugin.getRepoContext();
    if (token !== this.loadToken) return;
    if (!res.ok) {
      const retry = () => {
        this.plugin.resetRepoContext();
        void this.loadFile();
      };
      // On a phone or tablet nothing can change the answer, so there is no "Try again".
      return this.showMessage(locateErrorTitle(res), describeLocateError(res), res.reason === "mobile" ? undefined : retry);
    }
    this.ctx = res;
    if (!this.file()) return this.showMessage("File not found", path);
    if (fileKind(path) === "unsupported") {
      return this.showMessage("Time Machine can't show this file type yet", "Notes, canvases and plain-text files work now. Drawings and attachments come in later versions.");
    }
    const repoPath = res.paths.toRepo(path);
    if (!repoPath) return this.showMessage("This file is outside the Git repository", res.repoRoot);
    try {
      let versions = await res.history.fileHistory(repoPath, { limit: this.pageSize() });
      const oldRepoPath = this.renamedFrom ? res.paths.toRepo(this.renamedFrom) : null;
      if (!versions.length && oldRepoPath) versions = await res.history.fileHistory(oldRepoPath, { limit: this.pageSize() });
      this.lastHead = await res.history.headHash();
      if (token !== this.loadToken) return;
      if (!versions.length) return this.showMessage("This file hasn't been committed yet", "Obsidian Git will include it in its next commit.");
      this.versions = versions;
      this.hasMore = versions.length === this.pageSize();
      this.latestText = await this.textAt(versions[0]);
      this.liveText = await this.target().read();
      if (token !== this.loadToken) return;
      // Start on the newest version that differs from what the user sees now.
      const firstDifferent = this.liveText !== this.latestText ? versions[0] : versions[1];
      this.selectedKey = (firstDifferent ?? versions[0]).hash;
      await this.renderAll();
    } catch (e) {
      this.showMessage("Couldn't read the history", describeError(e), () => void this.loadFile());
    }
  }

  private resetForFile(): void {
    this.flushEditorNow();
    this.renderer?.destroy();
    this.renderer = null;
    this.ctx = null;
    this.versions = [];
    this.hasMore = false;
    this.diff = null;
    this.canvasDiff = null;
    this.canvasState = freshCanvasState();
    this.focusCard = null;
    this.latestText = null;
    this.selectedKey = "now";
    this.allowLarge = false;
    this.changeCursor = -1;
  }

  private async loadMore(): Promise<void> {
    if (!this.ctx || this.loadingMore || !this.hasMore) return;
    this.loadingMore = true;
    this.renderTimeline();
    try {
      const oldest = this.versions[this.versions.length - 1];
      const page = await this.ctx.history.fileHistory(oldest.path, { limit: this.pageSize(), before: oldest });
      this.versions = mergeVersions(this.versions, page);
      this.hasMore = page.length === this.pageSize();
    } catch (e) {
      new Notice(describeError(e));
    } finally {
      this.loadingMore = false;
      this.renderTimeline();
    }
  }

  /** Picks up Obsidian Git's auto-commits while the tab is open. */
  private async checkForNewCommits(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || !this.filePath || !this.versions.length) return;
    const head = await ctx.history.headHash().catch(() => null);
    if (!head || head === this.lastHead) return;
    this.lastHead = head;
    const repoPath = ctx.paths.toRepo(this.filePath);
    if (!repoPath) return;
    try {
      const fresh = await ctx.history.fileHistory(repoPath, { limit: this.pageSize() });
      if (!fresh.length || fresh[0].hash === this.versions[0].hash) return;
      if (fresh.some((v) => v.hash === this.versions[0].hash)) this.versions = mergeVersions(this.versions, fresh);
      else {
        // More new commits than one page: start over from the newest page.
        this.versions = fresh;
        this.hasMore = true;
      }
      this.latestText = await this.textAt(this.versions[0]);
      const entry = this.selectedEntry();
      if (entry) this.renderHeader(entry);
      this.renderTimeline();
    } catch {
      // Try again on the next check.
    }
  }

  // -------------------------------------------------------------- rendering

  private async select(key: string): Promise<void> {
    if (key === this.selectedKey) return;
    this.selectedKey = key;
    this.allowLarge = false;
    this.changeCursor = -1;
    this.canvasState.region.selected = [];
    this.canvasState.region.region = null;
    await this.renderAll();
  }

  private async renderAll(): Promise<void> {
    const token = ++this.renderToken;
    const entry = this.selectedEntry() ?? this.model().entries[0];
    this.selectedKey = entry.key;
    let left: string;
    try {
      left = entry.version ? await this.textAt(entry.version) : this.liveText;
    } catch (e) {
      if (token !== this.renderToken) return;
      return this.showMessage("Couldn't read this version", describeError(e), () => void this.renderAll());
    }
    // A newer selection may have finished first; never let a late result replace what's on screen.
    if (token !== this.renderToken) return;
    this.leftText = left;
    this.canvasDiff = this.kind() === "canvas" ? this.computeCanvasDiff() : null;
    if (this.focusCard && !this.focusNode("past") && !this.focusNode("current")) this.focusCard = null;
    this.diff = this.canvasMode() ? null : this.computeDiff();
    this.renderHeader(entry);
    this.renderTimeline();
    await this.drawCompare(entry, token);
  }

  /** Draws the comparison; a failure shows a message instead of leaving a stale or half-drawn screen. */
  private async drawCompare(entry: TimelineEntry, token = this.renderToken): Promise<void> {
    try {
      await this.renderCompare(entry);
    } catch (e) {
      if (token !== this.renderToken) return;
      this.renderer?.destroy();
      this.renderer = null;
      this.compareEl.empty();
      const box = this.messageBox(this.compareEl, "Couldn't draw this comparison", describeError(e));
      box.createEl("button", { cls: "mod-cta", text: "Try again" }).addEventListener("click", () => void this.renderAll());
    }
  }

  private computeDiff(): TextDiff | null {
    const left = this.cmpLeft();
    const right = this.cmpRight();
    if (!this.allowLarge && (left.length > LARGE_FILE_CHARS || right.length > LARGE_FILE_CHARS)) return null;
    const diff = diffText(left, right);
    const changed = diff.rows.filter((r) => r.kind !== "same").length;
    return !this.allowLarge && changed > LARGE_CHANGE_LINES ? null : diff;
  }

  private computeCanvasDiff(): CanvasDiff | null {
    try {
      this.canvasError = "";
      return diffCanvas(parseCanvas(this.leftText), parseCanvas(this.liveText));
    } catch (e) {
      if (!(e instanceof CanvasParseError)) throw e;
      this.canvasError = e.message;
      return null;
    }
  }

  private async renderCompare(entry: TimelineEntry): Promise<void> {
    this.flushEditorNow();
    this.timeline.el.toggle(true);
    // A canvas redraw keeps the current screen until the new one is complete (no blank flash on each save).
    if (this.canvasMode() && this.canvasDrawable()) return this.renderCanvas(entry);
    this.renderer?.destroy();
    this.renderer = null;
    const scroll = this.compareEl.scrollTop;
    this.compareEl.empty();
    if (this.canvasMode()) return this.canvasMessage(entry);
    if (!this.diff) {
      const box = this.messageBox(this.compareEl, "This is a large change", "Drawing the full comparison may take a moment.");
      box.createEl("button", { cls: "mod-cta", text: "Show comparison" }).addEventListener("click", () => {
        this.allowLarge = true;
        void this.renderAll();
      });
      return;
    }
    if (!this.diff.chunks.length) {
      if (entry.version && !entry.isNow) this.messageBox(this.compareEl, "No differences", `Your note is the same as it was on ${this.when(entry)}.`);
      else this.messageBox(this.compareEl, "This is your note as it is now", "Pick an earlier time on the right to compare.");
      return;
    }
    const useSource = this.mode === "source" || this.kind() === "text";
    const focus = this.focusCard !== null;
    if (useSource) this.sync = new EditorSync(this.cmpTarget(), this.cmpRight(), this.kind() === "canvas" && !focus ? canvasJsonProblem : undefined);
    const sync = this.sync;
    this.renderer = useSource
      ? new SourceCompare({
          left: this.cmpLeft(),
          right: this.cmpRight(),
          layout: this.layout,
          chunks: () => this.diff?.chunks ?? [],
          onEdit: (text) => {
            if (!sync || this.sync !== sync) return;
            if (!focus) this.liveText = text;
            sync.edited(text);
            this.writeSoon();
          },
        })
      : new MarkdownCompare({
          app: this.app,
          parent: this,
          sourcePath: this.filePath ?? "",
          diff: this.diff,
          layout: this.layout,
          leftLabel: this.when(entry),
          onRestore: (chunk, mode) => void this.restoreChunk(chunk, mode),
        });
    await this.renderer.render(this.compareEl);
    this.compareEl.scrollTop = scroll;
  }

  private renderHeader(entry: TimelineEntry): void {
    const h = this.headerEl;
    h.empty();
    const title = h.createDiv({ cls: "gtm-title" });
    if (this.focusCard) {
      const back = title.createEl("button", { cls: "gtm-back", text: "← Back to canvas" });
      back.addEventListener("click", () => {
        this.focusCard = null;
        void this.renderAll();
      });
      const node = this.focusNode("current") ?? this.focusNode("past");
      title.createEl("h2", { text: `${this.file()?.basename ?? ""} · card: ${node ? nodeTitle(node) : this.focusCard}` });
    } else title.createEl("h2", { text: this.file()?.basename ?? this.filePath ?? "" });
    const summary = title.createDiv({ cls: "gtm-summary" });
    const d = this.diff;
    const changes = this.changeSummaries();
    const comparing = !!entry.version && !entry.isNow;
    if (comparing && this.canvasMode() && this.canvasDiff && changes.length) {
      const n = countStates(this.canvasDiff.nodes);
      const e = countStates(this.canvasDiff.edges);
      const parts = [
        n.edited && `${n.edited} card${n.edited === 1 ? "" : "s"} edited`,
        n.added && `${n.added} added`,
        n.removed && `${n.removed} removed`,
        n.moved && `${n.moved} moved or resized`,
        e.edited + e.added + e.removed && `${e.edited + e.added + e.removed} connection${e.edited + e.added + e.removed === 1 ? "" : "s"} changed`,
      ].filter(Boolean);
      summary.setText(`${changes.length} change${changes.length === 1 ? "" : "s"} since ${this.when(entry)} · ${parts.join(" · ")}`);
    } else if (comparing && d && d.chunks.length) {
      const added = d.chunks.reduce((n, c) => n + c.rightLines.length, 0);
      const removed = d.chunks.reduce((n, c) => n + c.leftLines.length, 0);
      summary.appendText(`${d.chunks.length} change${d.chunks.length === 1 ? "" : "s"} since ${this.when(entry)} · `);
      summary.createSpan({ cls: "gtm-plus", text: `+${added}` });
      summary.appendText(" ");
      summary.createSpan({ cls: "gtm-minus", text: `−${removed}` });
    } else summary.setText(entry.version ? `Comparing with ${this.when(entry)}` : "Pick an earlier time to compare");

    const controls = h.createDiv({ cls: "gtm-controls" });
    const kind = this.kind();
    if (kind === "markdown" || kind === "canvas") {
      const options: Array<[string, string]> = [["rendered", kind === "canvas" ? "Canvas" : "Rendered"], ["source", "Source"]];
      this.segmented(controls, "View", options, this.mode, (v) => {
        this.mode = v as Mode;
        void this.renderAll();
      });
    }
    if (!this.canvasMode()) {
      this.segmented(controls, "Layout", [["split", "Side by side"], ["inline", "Inline"]], this.layout, (v) => {
        this.layout = v as Layout;
        void this.rerenderCompare();
      });
    }
    const hasChanges = changes.length > 0;
    this.iconButton(controls, "chevron-up", "Previous change", hasChanges, () => this.jumpRelative(-1));
    this.iconButton(controls, "chevron-down", "Next change", hasChanges, () => this.jumpRelative(1));
    const restore = controls.createEl("button", { cls: "gtm-restore-all", text: this.focusCard ? "Restore whole card text…" : "Restore whole version…" });
    restore.disabled = !entry.version || entry.isNow || !hasChanges;
    restore.addEventListener("click", (ev) => this.restoreMenu(ev));
  }

  private renderTimeline(): void {
    this.timeline.render({
      model: this.model(),
      selectedKey: this.selectedKey,
      changes: this.changeSummaries(),
      hasMore: this.hasMore,
      loadingMore: this.loadingMore,
    });
  }

  private async rerenderCompare(): Promise<void> {
    const entry = this.selectedEntry();
    if (!entry) return;
    this.renderHeader(entry);
    await this.drawCompare(entry);
  }

  /** Called 500 ms after the note changes (typing, a restore, a sync). */
  private async refreshLive(): Promise<void> {
    if (!this.filePath || !this.ctx || !this.versions.length || !this.file()) return;
    const text = await this.target().read();
    if (text === this.liveText) return;
    if (this.renderer instanceof SourceCompare && this.sync && this.focusCard) {
      // Comparing one card's text: the file changed; mirror only that card's text into the editor.
      this.liveText = text;
      this.canvasDiff = this.computeCanvasDiff();
      const cardText = this.cmpRight();
      if (cardText !== this.sync.syncedText) {
        this.sync.external(cardText);
        this.renderer.updateRight(cardText);
      }
      this.diff = this.computeDiff();
      const entry = this.selectedEntry();
      if (entry) this.renderHeader(entry);
      this.renderTimeline();
      return;
    }
    if (this.renderer instanceof SourceCompare && this.sync) {
      // Our own write landing while the user keeps typing: the editor is already ahead of the file.
      if (text === this.sync.syncedText) return;
      this.sync.external(text);
      this.liveText = text;
      this.renderer.updateRight(text);
      this.diff = diffText(this.leftText, text);
      const entry = this.selectedEntry();
      if (entry) this.renderHeader(entry);
      this.renderTimeline();
      return;
    }
    this.liveText = text;
    await this.renderAll();
  }

  // -------------------------------------------------------------- restoring

  private async restoreChunk(chunk: Chunk, mode: RestoreMode = "both"): Promise<void> {
    const result = await this.restorer.applyChunk(this.cmpTarget(), this.cmpRight(), chunkWithMode(chunk, mode));
    if (result === "stale") new Notice("The note changed, so the comparison was refreshed. Try again.");
    else if (result === "unchanged") new Notice("Nothing to restore: your note already matches.");
    else this.undoNotice("Change restored.");
    await this.refreshLive();
  }

  /** "Restore whole version…": restore it, or only bring back deleted text, or only remove added text. */
  private restoreMenu(ev: MouseEvent): void {
    // A canvas shown as a canvas restores as a whole; word-level choices are for text (notes, card text).
    if (this.canvasMode()) {
      void this.restoreWholeVersion("both");
      return;
    }
    const menu = new Menu();
    const items: Array<[RestoreMode, string, string]> = [
      ["both", "Restore this version", "history"],
      ["deleted", "Bring back all deleted text (keep additions)", "undo-2"],
      ["added", "Remove all added text (keep deletions)", "eraser"],
    ];
    for (const [mode, title, icon] of items) menu.addItem((i) => i.setTitle(title).setIcon(icon).onClick(() => void this.restoreWholeVersion(mode)));
    menu.showAtMouseEvent(ev);
  }

  private async restoreWholeVersion(mode: RestoreMode = "both"): Promise<void> {
    const entry = this.selectedEntry();
    if (!entry?.version) return;
    const unsaved = this.liveText !== this.latestText;
    const key = this.selectedKey;
    const left = this.leftText;
    const content = mergeChange(this.cmpLeft(), this.cmpRight(), mode);
    const what = this.focusCard ? "This card's text" : this.kind() === "canvas" ? "Your canvas" : "Your note";
    const how = mode === "both" ? `will be replaced with the version from ${this.when(entry)}` : mode === "deleted" ? `gets back the text deleted since ${this.when(entry)}; added text stays` : `loses the text added since ${this.when(entry)}; deleted text stays deleted`;
    const ok = await confirmModal(this.app, {
      title: mode === "both" ? "Restore this whole version?" : mode === "deleted" ? "Bring back all deleted text?" : "Remove all added text?",
      body: `${what} ${how}. You can undo this from the notice or with the "Undo last restore" command.`,
      warning: unsaved ? `Edits made since ${timeLabel(this.versions[0].time)} aren't in the Git history yet. After this restore, only Undo can bring them back.` : undefined,
      confirmText: "Restore",
    });
    if (!ok) return;
    if (this.selectedKey !== key || this.leftText !== left) {
      new Notice("The selected version changed, so nothing was restored.");
      return;
    }
    const result = await this.restorer.restoreWhole(this.cmpTarget(), content);
    if (result === "stale") new Notice("The file changed while restoring, so nothing was changed. Try again.");
    else if (result === "unchanged") new Notice("Nothing to restore: it already matches that version.");
    else this.undoNotice("Version restored.");
    await this.refreshLive();
  }

  async undoLastRestore(): Promise<void> {
    const entry = this.restorer.peekUndo();
    if (!entry) {
      new Notice("Nothing to undo.");
      return;
    }
    const where = parseCardPath(entry.path);
    const file = this.app.vault.getFileByPath(where.file);
    if (!file) {
      new Notice(`${where.file} no longer exists.`);
      return;
    }
    try {
      const base = textTargetFor(this.app, file);
      const result = await this.restorer.undo(where.card ? cardTextTarget(base, where.card) : base, () =>
        confirmModal(this.app, {
          title: "Undo the restore?",
          body: `${file.name} was edited after the restore. Undoing will also remove those later edits.`,
          confirmText: "Undo anyway",
        }),
      );
      if (result === "undone") new Notice("Restore undone.");
    } catch (e) {
      new Notice(e instanceof StaleWriteError ? "The note changed while undoing. Try again." : describeError(e));
    }
    await this.refreshLive();
  }

  /** Source mode: write the editor's pending text to its file (debounced from `onEdit`). */
  private async flushEditor(): Promise<void> {
    const sync = this.sync;
    if (!sync) return;
    let result: "written" | "stale" | "none" | "invalid";
    try {
      result = await sync.flush();
    } catch (e) {
      new Notice(describeError(e));
      return;
    }
    if (this.sync !== sync) return;
    if (result === "stale") {
      new Notice("The note changed elsewhere, so your last edit here wasn't saved. The comparison now shows the current note.");
      await this.refreshLive();
    } else if (result === "written") {
      // Comparing a card's text: the refresh after the file change recomputes from the canvas.
      if (this.focusCard) return;
      this.diff = diffText(this.leftText, this.liveText);
      const entry = this.selectedEntry();
      if (entry) this.renderHeader(entry);
      this.renderTimeline();
    }
  }

  /** Writes any pending Source-mode edit to the file it belongs to before the editor goes away. */
  private flushEditorNow(): void {
    this.writeSoon.cancel();
    const sync = this.sync;
    this.sync = null;
    if (!sync) return;
    sync
      .flush()
      .then((r) => {
        if (r === "stale") new Notice("The file changed elsewhere, so your last edit in Time Machine wasn't saved.");
        if (r === "invalid") new Notice("Your last edit in Time Machine wasn't saved: it isn't valid canvas data.");
      })
      .catch((e) => new Notice(describeError(e)));
  }

  private undoNotice(message: string): void {
    const frag = createFragment((f) => {
      f.appendText(`${message} `);
      f.createEl("button", { text: "Undo" }).addEventListener("click", () => void this.undoLastRestore());
    });
    new Notice(frag, 8000);
  }

  // ------------------------------------------------------------- navigation

  private jumpTo(index: number): void {
    if (!this.renderer || index < 0 || index >= this.changeSummaries().length) return;
    this.changeCursor = index;
    this.renderer.scrollToChange(index);
  }

  private jumpRelative(delta: number): void {
    const n = this.changeSummaries().length;
    if (!n) return;
    this.jumpTo((((this.changeCursor + delta) % n) + n) % n);
  }

  /** ↑/→ newer, ↓/← older, while focus is in the timeline rail. */
  private onRailKey(ev: KeyboardEvent): void {
    const entries = this.model().entries;
    const i = entries.findIndex((e) => e.key === this.selectedKey);
    if (ev.key === "ArrowDown" || ev.key === "ArrowLeft") {
      ev.preventDefault();
      if (i < entries.length - 1) void this.select(entries[i + 1].key);
      else if (this.hasMore) void this.loadMore();
    } else if (ev.key === "ArrowUp" || ev.key === "ArrowRight") {
      ev.preventDefault();
      if (i > 0) void this.select(entries[i - 1].key);
    }
  }

  // ---------------------------------------------------------------- helpers

  private kind(): ReturnType<typeof fileKind> {
    return fileKind(this.filePath ?? "");
  }

  /** A canvas shown as a canvas (not as Source text). */
  private canvasMode(): boolean {
    return this.kind() === "canvas" && this.mode === "rendered" && this.focusCard === null;
  }

  /** The focused card in the past or current canvas. */
  private focusNode(which: "past" | "current") {
    if (!this.focusCard || !this.canvasDiff) return undefined;
    return this.canvasDiff[which].nodes.find((n) => n.id === this.focusCard);
  }

  /** What the comparison compares: the file's text, or (Compare text…) the focused card's text. */
  private cmpLeft(): string {
    return this.focusCard ? (this.focusNode("past")?.text ?? "") : this.leftText;
  }

  private cmpRight(): string {
    return this.focusCard ? (this.focusNode("current")?.text ?? "") : this.liveText;
  }

  /** Where restores and Source-mode edits go: the file, or only the focused card's text. */
  private cmpTarget(): TextTarget {
    return this.focusCard ? cardTextTarget(this.target(), this.focusCard) : this.target();
  }

  /** The "Changes in this version" list, for whichever comparison is showing. */
  private changeSummaries(): ChangeSummary[] {
    if (this.canvasMode()) {
      return this.canvasDiff
        ? describeCanvasChanges(this.canvasDiff).map((c, i) => ({ chunkIndex: i, kind: c.state, label: c.label }))
        : [];
    }
    return this.diff ? describeChunks(this.diff) : [];
  }

  // ------------------------------------------------------------------ canvas

  /** Something to draw: any change, including cards moved relative to the anchor. */
  private canvasDrawable(): boolean {
    return !!this.canvasDiff && this.changeSummaries().length > 0;
  }

  private canvasMessage(entry: TimelineEntry): void {
    if (!this.canvasDiff) this.messageBox(this.compareEl, "This canvas can't be drawn", `${this.canvasError} Switch to Source to see its text.`);
    else if (entry.version && !entry.isNow) this.messageBox(this.compareEl, "No differences", `Your canvas is the same as it was on ${this.when(entry)}.`);
    else this.messageBox(this.compareEl, "This is your canvas as it is now", "Pick an earlier time on the right to compare.");
  }

  private async renderCanvas(entry: TimelineEntry): Promise<void> {
    if (!this.canvasDiff) return;
    const previous = this.renderer;
    // Prefer Obsidian's own canvas engine; fall back to our drawing if it can't be reached.
    const kit = findCanvasEngine(this.app);
    const file = this.file();
    if (kit && file) {
      previous?.destroy();
      const native = new NativeCanvasCompare({
        app: this.app,
        kit,
        file,
        parent: this,
        diff: this.canvasDiff,
        leftLabel: this.when(entry),
        state: this.canvasState,
        onCompareText: (id) => this.compareCardText(id),
        onRestorePlan: (plan, keep) => void this.restoreCanvasPlan(plan, keep),
      });
      this.renderer = native;
      await native.render(this.compareEl);
      return;
    }
    const next = new CanvasCompare({
      app: this.app,
      parent: this,
      sourcePath: this.filePath ?? "",
      diff: this.canvasDiff,
      leftLabel: this.when(entry),
      state: this.canvasState,
      onCompareText: (id) => this.compareCardText(id),
      onRestorePlan: (plan, keep) => void this.restoreCanvasPlan(plan, keep),
    });
    this.renderer = next;
    await next.render(this.compareEl); // replaces what's on screen only once complete
    previous?.destroy();
  }

  private async restoreCanvasPlan(plan: RestorePlan, aspects: RestoreAspects): Promise<void> {
    const entry = this.selectedEntry();
    const past = this.canvasDiff?.past;
    if (!entry?.version || !past) return;
    const expected = this.liveText;
    let next: string;
    try {
      next = formatCanvas(applyCanvasPlan(parseCanvas(expected), past, plan, { aspects, offset: this.canvasDiff!.anchor }));
    } catch (e) {
      new Notice(describeError(e));
      return;
    }
    const restoredFiles: string[] = [];
    for (const path of plan.extraFiles) if (await this.restoreDeletedFile(entry.version.hash, path)) restoredFiles.push(path);
    const result = await this.restorer.replaceText(this.target(), expected, next);
    if (result === "stale") new Notice("The canvas changed, so the comparison was refreshed. Try again.");
    else if (result === "unchanged") new Notice("Nothing to restore: the canvas already matches.");
    else {
      this.canvasState.region.selected = [];
      this.canvasState.region.region = null;
      const extra = restoredFiles.length ? ` Also brought back ${restoredFiles.length} deleted file${restoredFiles.length === 1 ? "" : "s"}.` : "";
      this.undoNotice(`Selection restored.${extra}`);
    }
    await this.refreshLive();
  }

  /** "Compare text…": compare one card's text like a note, with the same restore choices. */
  private compareCardText(id: string): void {
    this.flushEditorNow();
    this.focusCard = id;
    this.mode = "rendered";
    this.changeCursor = -1;
    void this.renderAll();
  }

  /** Brings back a vault file (e.g. a file card's note) as it was at `hash`. Never overwrites an existing file. */
  private async restoreDeletedFile(hash: string, vaultPath: string): Promise<boolean> {
    if (this.app.vault.getAbstractFileByPath(vaultPath) || !this.ctx) return false;
    const repoPath = this.ctx.paths.toRepo(vaultPath);
    if (!repoPath) return false;
    try {
      const bytes = await this.ctx.history.readAt(hash, repoPath);
      const dir = vaultPath.split("/").slice(0, -1).join("/");
      if (dir && !this.app.vault.getAbstractFileByPath(dir)) await this.app.vault.createFolder(dir);
      await this.app.vault.createBinary(vaultPath, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
      return true;
    } catch (e) {
      new Notice(`Couldn't bring back ${vaultPath}: ${describeError(e)}`);
      return false;
    }
  }

  private model(): TimelineModel {
    return buildTimeline(this.versions, { now: new Date(), liveDiffersFromLatest: this.liveText !== this.latestText });
  }

  private selectedEntry(): TimelineEntry | undefined {
    return this.model().entries.find((e) => e.key === this.selectedKey);
  }

  private file(): TFile | null {
    return this.filePath ? this.app.vault.getFileByPath(this.filePath) : null;
  }

  private target(): TextTarget {
    const file = this.file();
    if (!file) throw new Error(`${this.filePath} no longer exists.`);
    return textTargetFor(this.app, file);
  }

  private async textAt(v: Version): Promise<string> {
    const bytes = await this.ctx!.history.readAt(v.hash, v.path);
    if (looksBinary(bytes)) throw new Error("This version is a binary file.");
    return bytes.toString("utf8");
  }

  private pageSize(): number {
    return this.plugin.settings.versionsPerPage;
  }

  private when(entry: TimelineEntry): string {
    return `${dayLabel(entry.time, new Date())}, ${timeLabel(entry.time)}`;
  }

  private showMessage(title: string, detail?: string, retry?: () => void): void {
    this.renderer?.destroy();
    this.renderer = null;
    this.headerEl.empty();
    this.compareEl.empty();
    this.timeline.el.toggle(false);
    const box = this.messageBox(this.compareEl, title, detail);
    if (retry) box.createEl("button", { cls: "mod-cta", text: "Try again" }).addEventListener("click", retry);
  }

  private messageBox(parent: HTMLElement, title: string, detail?: string): HTMLElement {
    const box = parent.createDiv({ cls: "gtm-message" });
    box.createEl("h3", { text: title });
    if (detail) box.createEl("p", { text: detail });
    return box;
  }

  private segmented(parent: HTMLElement, label: string, options: Array<[string, string]>, value: string, onChange: (v: string) => void): void {
    const group = parent.createDiv({ cls: "gtm-segmented", attr: { role: "group", "aria-label": label } });
    for (const [v, text] of options) {
      const b = group.createEl("button", { text, attr: { "aria-pressed": String(v === value) } });
      if (v === value) b.addClass("is-active");
      b.addEventListener("click", () => v !== value && onChange(v));
    }
  }

  private iconButton(parent: HTMLElement, icon: string, label: string, enabled: boolean, onClick: () => void): void {
    const b = parent.createEl("button", { cls: "clickable-icon gtm-icon-button", attr: { "aria-label": label } });
    setIcon(b, icon);
    b.disabled = !enabled;
    b.addEventListener("click", onClick);
  }
}

function freshCanvasState(): CanvasViewState {
  return { zoom: null, scrollLeft: 0, scrollTop: 0, region: defaultRegionState() };
}

/** Source mode on a canvas only saves text that is still a readable canvas. */
function canvasJsonProblem(text: string): string | null {
  try {
    parseCanvas(text);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}
