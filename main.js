"use strict";
const { Plugin, PluginSettingTab, Setting, Notice, MarkdownView, TFile } = require("obsidian");

const DEFAULT_SETTINGS = {
  bannerHeight: "40vh",
  marginBottom: 16,
  showInEditMode: true,
  showInReadMode: true,
  interactiveByDefault: true,
  showGraphControls: false,
  include: "",
  exclude: "",
  debug: false,
};

/* ---------- glob helpers ---------- */
function compileRules(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((pattern) => {
      let negate = false;
      let p = pattern;
      if (p.startsWith("!")) { negate = true; p = p.slice(1).trim(); }
      const anchored = p.includes("/");
      p = p.replace(/^\//, "").replace(/\/$/, "");
      let re = "";
      let i = 0;
      while (i < p.length) {
        const c = p[i];
        if (c === "*") {
          if (p[i + 1] === "*") {
            while (p[i] === "*") i++;
            if (p[i] === "/") { re += "(?:[^/]*/)*"; i++; }
            else re += ".*";
          } else { re += "[^/]*"; i++; }
        } else if (c === "?") { re += "[^/]"; i++; }
        else { re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); i++; }
      }
      const prefix = anchored ? "^" : "(?:^|/)";
      return { negate, regex: new RegExp(prefix + re + "$", "i") };
    });
}
function matchRules(path, rules) {
  let matched = false;
  for (const r of rules) if (r.regex.test(path)) matched = !r.negate;
  return matched;
}

/* ---------- Banner (one hidden localgraph leaf -> view-content moved into note) ---------- */
class Banner {
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.leaf = null;
    this.node = null; // the .view-content that we move
    this.setupPromise = null;
    this.abort = null;
    this.log("creating banner leaf");
    this.leaf = app.workspace.getLeaf("tab");
    // node is the view-content of this leaf - same element stays after setViewState
    this.node = this.leaf.view.containerEl.find(".view-content");
    if (!this.node) this.node = this.leaf.view.containerEl.querySelector(".view-content");
    this.setupPromise = this.setupLeaf();
    this.setupNode();
  }

  log(...args) {
    if (this.plugin.settings.debug) console.log("graph-banner-plus:", ...args);
  }

  async setupLeaf() {
    try {
      await this.leaf.setViewState({ type: "localgraph" });
      // keep reference fresh (view-content object identity stays, but ensure we still point to it)
      const fresh = this.leaf.view.containerEl.find(".view-content");
      if (fresh) this.node = fresh;
      // re-apply overlay / interactive after view becomes localgraph
      this.setupNode();
      if (this.leaf.parent) this.leaf.parent.removeChild(this.leaf);
      this.log("banner leaf ready");
    } catch (e) {
      console.error("graph-banner-plus: setupLeaf failed", e);
    }
  }

  setupNode() {
    if (!this.node) return;
    this.node.addClass(Banner.nodeClass);
    // also add gbp alias for css compatibility
    this.node.addClass("gbp-graph-content");
    const controls = this.node.find ? this.node.find(".graph-controls") : this.node.querySelector(".graph-controls");
    if (controls) {
      const show = !!this.plugin.settings.showGraphControls;
      if (controls.toggleClass) controls.toggleClass("is-close", !show);
      else controls.classList.toggle("is-close", !show);
    }
    // remove old overlays
    this.node.querySelectorAll("." + Banner.overlayClass).forEach((el) => el.remove());
    this.node.querySelectorAll(".gbp-overlay").forEach((el) => el.remove());
    if (this.abort) { this.abort.abort(); this.abort = null; }

    const direct = !!this.plugin.settings.interactiveByDefault;
    if (!direct) {
      const overlay = document.createElement("div");
      overlay.addClass(Banner.overlayClass);
      overlay.addClass("gbp-overlay");
      const canvas = this.node.querySelector("canvas");
      this.node.insertBefore(overlay, canvas);
      overlay.addEventListener("pointerup", () => {
        if (this.isActive()) return;
        this.setActive(true);
        this.abort = new AbortController();
        document.addEventListener("pointerdown", (evt) => {
          if (this.isActive() && evt.target && !this.node.contains(evt.target)) {
            this.setActive(false);
            if (this.abort) this.abort.abort();
          }
        }, { signal: this.abort.signal });
      });
    }
    this.setActive(direct);
  }

  // called when interactiveByDefault setting changes
  refreshInteractive() {
    this.setupNode();
  }

  isActive() { return this.node && this.node.dataset.interactive === "true"; }
  setActive(v) { if (this.node) this.node.dataset.interactive = String(v); }

  async placeTo(view) {
    await this.setupPromise;
    // reload graph for this file
    await this.leaf.setViewState({ type: "localgraph", state: { file: view.file.path } });
    this.leaf.setGroup(view.file.path);
    // after setViewState, view-content identity is same but re-ensure controls visibility
    const controls = this.node.find ? this.node.find(".graph-controls") : this.node.querySelector(".graph-controls");
    if (controls) {
      const show = !!this.plugin.settings.showGraphControls;
      if (controls.toggleClass) controls.toggleClass("is-close", !show);
      else controls.classList.toggle("is-close", !show);
    }

    const mode = view.getMode();
    const container = view.containerEl.querySelector(`.markdown-${mode}-view`);
    if (!container) throw "failed to find markdown view container";
    if (this.isDescendantOf(container)) return;
    this.log("placing banner into", view.file.path, `(${mode})`);
    const anchor = this.findInsertionAnchor(container);
    if (anchor) anchor.insertAdjacentElement("afterend", this.node);
    else container.insertBefore(this.node, container.firstChild);
  }

  findInsertionAnchor(container) {
    const title = container.querySelector(".inline-title");
    if (!title) return null;
    // climb out of hidden wrappers (Iconic, etc.) like original plus
    let anchor = title;
    let hops = 0;
    while (anchor.parentElement && hops++ < 8) {
      const parent = anchor.parentElement;
      const rect = parent.getBoundingClientRect();
      const display = getComputedStyle(parent).display;
      if (rect.width === 0 || display === "none") {
        anchor = parent;
        if (parent === container) break;
      } else break;
    }
    return anchor;
  }

  isDescendantOf(el) { return el.contains(this.node); }

  setVisibility(v) {
    if (this.node) {
      this.node.toggleClass("hidden", !v);
      this.node.toggleClass("gbp-hidden", !v);
    }
  }

  detach() {
    if (this.abort) { this.abort.abort(); this.abort = null; }
    try { this.leaf.detach(); } catch (e) {}
    if (this.node) {
      this.node.removeClass(Banner.nodeClass);
      this.node.removeClass("gbp-graph-content");
      // don't remove node from DOM if it's still in a note - let Obsidian clean? but remove to be safe
      // keeping it detached prevents ghost
    }
  }
}
Banner.nodeClass = "graph-banner-content";
Banner.overlayClass = "graph-banner-overlay";

/* ---------- Plugin ---------- */
class GraphBannerPlusPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.recompileRules();
    this._lastAppliedHeight = this.settings.bannerHeight;
    this.applyCssVariables();
    this.graphViews = [];

    this._debounce = null;
    this.requestUpdate = () => {
      if (this._debounce) clearTimeout(this._debounce);
      this._debounce = setTimeout(() => { this._debounce = null; this.safeUpdate(); }, 80);
    };
    this._running = false; this._queued = false;
    this.safeUpdate = async () => {
      if (this._running) { this._queued = true; return; }
      this._running = true;
      try {
        const leaves = this.app.workspace.getLeavesOfType("markdown");
        for (const leaf of leaves) {
          if (leaf.view && leaf.view.file) await this.placeGraphView(leaf.view);
        }
        // also handle active view if not in leaves (edge)
        const av = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (av && av.file) await this.placeGraphView(av);
      } finally {
        this._running = false;
        if (this._queued) { this._queued = false; this.safeUpdate(); }
      }
    };

    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.requestUpdate()));
    this.registerEvent(this.app.workspace.on("file-open", async (file) => {
      if (!file || file.extension !== "md") return;
      const v = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (v && v.file === file) await this.placeGraphView(v);
    }));
    this.registerEvent(this.app.workspace.on("layout-change", () => this.requestUpdate()));
    this.app.workspace.onLayoutReady(() => { this.applyCssVariables(); this.requestUpdate(); });

    this.addSettingTab(new GraphBannerPlusSettingTab(this.app, this));
  }

  recompileRules() {
    this.rules = { include: compileRules(this.settings.include), exclude: compileRules(this.settings.exclude) };
  }
  applyCssVariables() {
    document.body.style.setProperty("--gbp-banner-height", this.settings.bannerHeight);
    document.body.style.setProperty("--banner-height", this.settings.bannerHeight);
    document.body.style.setProperty("--gbp-margin-bottom", this.settings.marginBottom + "px");
    document.body.style.setProperty("--banner-margin-bottom", this.settings.marginBottom + "px");
  }
  shouldShow(file) {
    if (!(file instanceof TFile)) return false;
    if (file.extension !== "md") return false;
    if (matchRules(file.path, this.rules.exclude)) return false;
    if (this.rules.include.length > 0 && !matchRules(file.path, this.rules.include)) return false;
    return true;
  }
  async placeGraphView(view) {
    if (!view || !view.file) return;
    if (!(view.file instanceof TFile)) return;
    if (view.file.extension !== "md") return;
    const mode = view.getMode();
    const allowed = mode === "source" ? this.settings.showInEditMode : this.settings.showInReadMode;
    const hide = !allowed || !this.shouldShow(view.file);
    const banner = this.findAvailableGraphView(view);
    banner.setVisibility(!hide);
    if (hide) return;
    await banner.placeTo(view);
  }
  findAvailableGraphView(view) {
    let found = this.graphViews.find((b) => b.isDescendantOf(view.containerEl));
    if (found) return found;
    const markdownContainers = this.app.workspace.getLeavesOfType("markdown").map((l) => l.view.containerEl);
    for (const b of this.graphViews) {
      if (!markdownContainers.some((c) => b.isDescendantOf(c))) return b;
    }
    const nb = new Banner(this.app, this);
    this.graphViews.push(nb);
    return nb;
  }
  onunload() {
    if (this._debounce) clearTimeout(this._debounce);
    for (const b of this.graphViews) b.detach();
    this.graphViews = [];
  }
  async saveSettings() {
    await this.saveData(this.settings);
    this.recompileRules();
    this.applyCssVariables();
    // refresh interactive state on all banners
    if (this.graphViews) {
      for (const b of this.graphViews) b.refreshInteractive();
    }
    this.safeUpdate();
  }
}

class GraphBannerPlusSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this; containerEl.empty();
    new Setting(containerEl).setName("Banner").setHeading();
    new Setting(containerEl).setName("Banner height").setDesc("CSS size of the banner, e.g. 40vh, 300px or 12rem.").addText((t) => t.setPlaceholder("40vh").setValue(this.plugin.settings.bannerHeight).onChange(async (v) => { this.plugin.settings.bannerHeight = v.trim() || "40vh"; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("Margin below banner").setDesc("Space between the banner and the note content, in pixels.").addText((t) => t.setPlaceholder("16").setValue(String(this.plugin.settings.marginBottom)).onChange(async (v) => { const n = Number(v); if (v === "" || Number.isNaN(n) || n < 0) { new Notice("Please specify a valid non-negative number."); return; } this.plugin.settings.marginBottom = n; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("Show in editing mode").setDesc("Show the banner in live preview / source mode.").addToggle((t) => t.setValue(this.plugin.settings.showInEditMode).onChange(async (v) => { this.plugin.settings.showInEditMode = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("Show in reading mode").setDesc("Show the banner in reading view.").addToggle((t) => t.setValue(this.plugin.settings.showInReadMode).onChange(async (v) => { this.plugin.settings.showInReadMode = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("Interactive by default").setDesc("Directly drag nodes, pan and zoom. If disabled, the first click unlocks the graph (like original Graph Banner).").addToggle((t) => t.setValue(this.plugin.settings.interactiveByDefault).onChange(async (v) => { this.plugin.settings.interactiveByDefault = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("Show graph controls").setDesc("Show the native local graph toolbar inside the banner (same options as Obsidian's local graph: Search, Filters, Display, Forces, depth, etc.).").addToggle((t) => t.setValue(this.plugin.settings.showGraphControls).onChange(async (v) => { this.plugin.settings.showGraphControls = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("File filters").setHeading();
    const fd = "One pattern per line. Supports * and ** wildcards. Patterns containing / are anchored to the vault root; otherwise they match any folder level or file name. Lines starting with # are comments.";
    new Setting(containerEl).setName("Include only").setDesc(fd + " If non-empty, the banner only appears on files matching at least one pattern here.").addTextArea((t) => t.setPlaceholder("Examples:\nDaily/\nProjects/*.md\nMOC*").setValue(this.plugin.settings.include).onChange(async (v) => { this.plugin.settings.include = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("Exclude").setDesc(fd + " Files matching a pattern here will not show the banner. Prefix a line with ! to re-include files excluded by an earlier pattern.").addTextArea((t) => t.setPlaceholder("Examples:\nTemplates/\nArchive/**\nscratch*.md\n!Archive/keep/*.md").setValue(this.plugin.settings.exclude).onChange(async (v) => { this.plugin.settings.exclude = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("Advanced").setHeading();
    new Setting(containerEl).setName("Debug logging").setDesc("Log diagnostic messages to the developer console (Ctrl+Shift+I -> Console).").addToggle((t) => t.setValue(this.plugin.settings.debug).onChange(async (v) => { this.plugin.settings.debug = v; await this.plugin.saveSettings(); }));
  }
}

module.exports = GraphBannerPlusPlugin;
