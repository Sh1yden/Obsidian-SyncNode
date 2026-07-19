import {
  App,
  Editor,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TextComponent,
  MarkdownView,
  parseYaml,
  requestUrl,
  stringifyYaml,
} from "obsidian";

import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";

const FM_KEY = "syncnode-id";
const FM_DELIMITER = "---";
const SAVE_DEBOUNCE_MS = 2000;

interface SyncNodeSettings {
  serverUrl: string;
  accessToken: string;
  refreshToken: string;
  autoSync: boolean;
}

const DEFAULT_SETTINGS: SyncNodeSettings = {
  serverUrl: "",
  accessToken: "",
  refreshToken: "",
  autoSync: true,
};

function getFrontmatter(content: string): Record<string, unknown> {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith(FM_DELIMITER)) return {};
  const endIdx = trimmed.indexOf(FM_DELIMITER, 3);
  if (endIdx === -1) return {};
  const raw = trimmed.slice(3, endIdx).trim();
  if (!raw) return {};
  try {
    return parseYaml(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function setFrontmatterField(
  content: string,
  key: string,
  value: unknown
): string {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith(FM_DELIMITER)) {
    const fm = stringifyYaml({ [key]: value });
    return `${FM_DELIMITER}\n${fm}${FM_DELIMITER}\n${content}`;
  }
  const endIdx = trimmed.indexOf(FM_DELIMITER, 3);
  if (endIdx === -1) return content;

  const prefix = content.slice(0, content.length - trimmed.length);
  let raw = trimmed.slice(3, endIdx).trim();
  let rest = trimmed.slice(endIdx + 3);

  try {
    const data = parseYaml(raw) as Record<string, unknown>;
    data[key] = value;
    raw = stringifyYaml(data).trimEnd();
  } catch {
    return content;
  }

  return `${prefix}${FM_DELIMITER}\n${raw}\n${FM_DELIMITER}${rest}`;
}

function removeFrontmatterField(content: string, key: string): string {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith(FM_DELIMITER)) return content;
  const endIdx = trimmed.indexOf(FM_DELIMITER, 3);
  if (endIdx === -1) return content;

  const prefix = content.slice(0, content.length - trimmed.length);
  let raw = trimmed.slice(3, endIdx).trim();
  let rest = trimmed.slice(endIdx + 3);

  try {
    const data = parseYaml(raw) as Record<string, unknown>;
    delete data[key];
    if (Object.keys(data).length === 0) {
      return `${prefix}${rest.replace(/^\n+/, "")}`;
    }
    raw = stringifyYaml(data).trimEnd();
  } catch {
    return content;
  }

  return `${prefix}${FM_DELIMITER}\n${raw}\n${FM_DELIMITER}${rest}`;
}

function getNoteIdFromFrontmatter(content: string): string | null {
  const fm = getFrontmatter(content);
  const id = fm[FM_KEY];
  return typeof id === "string" && id ? id : null;
}

class YjsSyncManager {
  private plugin: SyncNodePlugin;
  private doc: Y.Doc | null = null;
  private provider: WebsocketProvider | null = null;
  private ytext: Y.Text | null = null;
  private file: TFile | null = null;
  private updating = false;
  private saveTimer: number | null = null;

  constructor(plugin: SyncNodePlugin) {
    this.plugin = plugin;
  }

  get isConnected(): boolean {
    return this.provider !== null && this.doc !== null;
  }

  get activeFile(): TFile | null {
    return this.file;
  }

  private wsUrl(): string {
    const url = this.plugin.settings.serverUrl.replace(/\/+$/, "");
    const origin = url.replace(/\/SyncNode\/?$/, "");
    return `${origin.replace(/^http/, "ws")}/v1/notes`;
  }

  async connect(file: TFile, noteId: string): Promise<void> {
    this.disconnect();

    this.file = file;
    this.doc = new Y.Doc();
    this.ytext = this.doc.getText("content");

    const token = this.plugin.settings.accessToken;
    this.provider = new WebsocketProvider(
      this.wsUrl(),
      `${noteId}/sync`,
      this.doc,
      { params: { token }, disableBc: true, maxBackoff: 5000 },
    );

    return new Promise((resolve) => {
      const onSync = (synced: boolean) => {
        if (!synced) return;
        this.provider?.off("sync", onSync);
        this.bindEditor();
        resolve();
      };
      this.provider!.on("sync", onSync);
    });
  }

  private bindEditor(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file !== this.file || !this.ytext) return;

    const editor = view.editor;

    const remoteContent = this.ytext.toString();
    const localContent = editor.getValue();
    if (remoteContent && remoteContent !== localContent) {
      this.updating = true;
      const merged = remoteContent;
      editor.setValue(merged);
      this.scheduleSave(merged);
      this.updating = false;
    }

    this.registerEditorEvents(editor);
    this.registerYjsEvents();
  }

  private registerEditorEvents(editor: Editor): void {
    editor.on("change", () => {
      if (this.updating || !this.doc || !this.ytext) return;
      this.updating = true;
      this.doc.transact(() => {
        this.ytext!.delete(0, this.ytext!.length);
        this.ytext!.insert(0, editor.getValue());
      });
      this.updating = false;
    });
  }

  private registerYjsEvents(): void {
    if (!this.ytext) return;

    this.ytext.observe(() => {
      if (this.updating) return;

      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!view || view.file !== this.file) return;

      this.updating = true;
      const newContent = this.ytext!.toString();
      view.editor.setValue(newContent);
      this.scheduleSave(newContent);
      this.updating = false;
    });
  }

  private scheduleSave(content: string): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = window.setTimeout(async () => {
      this.saveTimer = null;
      if (!this.file) return;
      try {
        await this.plugin.app.vault.modify(this.file, content);
      } catch {
        // file might have been deleted
      }
    }, SAVE_DEBOUNCE_MS);
  }

  disconnect(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.provider) {
      this.provider.disconnect();
      this.provider.destroy();
    }
    if (this.doc) {
      this.doc.destroy();
    }
    this.provider = null;
    this.doc = null;
    this.ytext = null;
    this.file = null;
    this.updating = false;
  }

  private get app(): App {
    return this.plugin.app;
  }
}

export default class SyncNodePlugin extends Plugin {
  settings: SyncNodeSettings;
  syncManager: YjsSyncManager;

  private createHandler: (...args: unknown[]) => void;
  private renameHandler: (...args: unknown[]) => void;
  private deleteHandler: (...args: unknown[]) => void;

  async onload() {
    await this.loadSettings();

    this.syncManager = new YjsSyncManager(this);

    this.addSettingTab(new SyncNodeSettingTab(this.app, this));

    this.addCommand({
      id: "syncnode-login",
      name: "SyncNode: Login / Register",
      callback: () => new AuthModal(this.app, this).open(),
    });

    this.addCommand({
      id: "syncnode-logout",
      name: "SyncNode: Logout",
      callback: () => this.logout(),
    });

    this.addCommand({
      id: "syncnode-sync-note",
      name: "SyncNode: Upload current note to server",
      callback: () => this.syncCurrentNote(),
    });

    this.addCommand({
      id: "syncnode-unsync-note",
      name: "SyncNode: Remove sync linkage from current note",
      callback: () => this.unsyncCurrentNote(),
    });

    this.addCommand({
      id: "syncnode-list-notes",
      name: "SyncNode: List synced notes",
      callback: () => this.listSyncedNotes(),
    });

    this.addCommand({
      id: "syncnode-sync-all",
      name: "SyncNode: Sync all notes to server",
      callback: () => this.syncAllNotes(),
    });

    this.createHandler = this.onFileCreate.bind(this);
    this.renameHandler = this.onFileRename.bind(this);
    this.deleteHandler = this.onFileDelete.bind(this);
    this.registerEvent(this.app.vault.on("create", this.createHandler));
    this.registerEvent(this.app.vault.on("rename", this.renameHandler));
    this.registerEvent(this.app.vault.on("delete", this.deleteHandler));
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => this.onActiveLeafChange())
    );
  }

  onunload() {
    this.app.vault.off("create", this.createHandler);
    this.app.vault.off("rename", this.renameHandler);
    this.app.vault.off("delete", this.deleteHandler);
    this.syncManager.disconnect();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  isAuthenticated(): boolean {
    return !!this.settings.accessToken && !!this.settings.serverUrl;
  }

  async logout() {
    if (this.settings.refreshToken) {
      try {
        await this.apiPost("/v1/auth/logout", {
          refresh_token: this.settings.refreshToken,
        });
      } catch {
        // ignore
      }
    }
    this.settings.accessToken = "";
    this.settings.refreshToken = "";
    await this.saveSettings();
    new Notice("SyncNode: logged out.");
  }

  async onActiveLeafChange(): Promise<void> {
    if (!this.isAuthenticated()) return;

    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") {
      this.syncManager.disconnect();
      return;
    }

    if (this.syncManager.activeFile === file) return;

    const cache = this.app.metadataCache.getFileCache(file);
    const noteId = cache?.frontmatter?.[FM_KEY];
    if (typeof noteId !== "string") {
      this.syncManager.disconnect();
      return;
    }

    try {
      await this.syncManager.connect(file, noteId);
    } catch {
      // silent
    }
  }

  async onFileCreate(file: TFile) {
    if (!this.settings.autoSync || !this.isAuthenticated()) return;
    if (file.extension !== "md") return;

    const content = await this.app.vault.read(file);
    if (getNoteIdFromFrontmatter(content)) return;

    try {
      const result = await this.apiPost<{ id: string }>(
        "/v1/notes",
        { path: file.path }
      );
      const newContent = setFrontmatterField(content, FM_KEY, result.id);
      await this.app.vault.modify(file, newContent);

      // upload actual file content to server
      await this.uploadNoteContent(result.id, content);
    } catch {
      // silent
    }
  }

  async onFileRename(file: TFile, oldPath: string) {
    if (!this.settings.autoSync || !this.isAuthenticated()) return;
    if (file.extension !== "md") return;

    const cache = this.app.metadataCache.getFileCache(file);
    const noteId = cache?.frontmatter?.[FM_KEY];
    if (typeof noteId !== "string") return;

    try {
      await this.apiPatch(`/v1/notes/${noteId}`, { path: file.path });
    } catch {
      // silent
    }
  }

  async onFileDelete(file: TFile) {
    if (!this.settings.autoSync || !this.isAuthenticated()) return;
    if (file.extension !== "md") return;

    const syncedFiles = this.getSyncedFiles();
    const noteId = syncedFiles.get(file.path);
    if (!noteId) return;

    try {
      await this.apiDelete(`/v1/notes/${noteId}`);
    } catch {
      // silent
    }
  }

  getSyncedFiles(): Map<string, string> {
    const map = new Map<string, string>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      const cache = this.app.metadataCache.getFileCache(file);
      const fm = cache?.frontmatter;
      if (fm && fm[FM_KEY] && typeof fm[FM_KEY] === "string") {
        map.set(file.path, fm[FM_KEY] as string);
      }
    }
    return map;
  }

  async syncCurrentNote(): Promise<void> {
    if (!this.isAuthenticated()) {
      new Notice("SyncNode: login first.");
      return;
    }

    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("SyncNode: no active file.");
      return;
    }

    const content = await this.app.vault.read(file);
    const existingId = getNoteIdFromFrontmatter(content);
    if (existingId) {
      new Notice(`SyncNode: already synced (${existingId.slice(0, 8)}...).`);
      return;
    }

    try {
      const result = await this.apiPost<{ id: string }>(
        "/v1/notes",
        { path: file.path }
      );

      const newContent = setFrontmatterField(content, FM_KEY, result.id);
      await this.app.vault.modify(file, newContent);

      await this.uploadNoteContent(result.id, content);
      new Notice(`SyncNode: note synced (${result.id.slice(0, 8)}...).`);
    } catch {
      new Notice("SyncNode: sync failed.");
    }
  }

  async unsyncCurrentNote(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("SyncNode: no active file.");
      return;
    }

    const content = await this.app.vault.read(file);
    const existingId = getNoteIdFromFrontmatter(content);
    if (!existingId) {
      new Notice("SyncNode: note is not synced.");
      return;
    }

    try {
      await this.apiDelete(`/v1/notes/${existingId}`);
      new Notice("SyncNode: note unsynced.");
    } catch {
      new Notice("SyncNode: failed to remove note from server.");
    }

    const newContent = removeFrontmatterField(content, FM_KEY);
    await this.app.vault.modify(file, newContent);
  }

  async syncAllNotes(): Promise<void> {
    if (!this.isAuthenticated()) {
      new Notice("SyncNode: login first.");
      return;
    }

    let synced = 0;
    const files = this.app.vault.getMarkdownFiles();

    for (const file of files) {
      const content = await this.app.vault.read(file);
      if (getNoteIdFromFrontmatter(content)) continue;

      try {
        const result = await this.apiPost<{ id: string }>(
          "/v1/notes",
          { path: file.path }
        );

        const newContent = setFrontmatterField(content, FM_KEY, result.id);
        await this.app.vault.modify(file, newContent);

        await this.uploadNoteContent(result.id, content);
        synced++;
      } catch {
        // skip
      }
    }

    new Notice(`SyncNode: synced ${synced} note(s).`);
  }

  async uploadNoteContent(noteId: string, content: string): Promise<void> {
    await this.apiPut(`/v1/notes/${noteId}/content`, {
      content,
      updated_at: new Date().toISOString(),
    });
  }

  async listSyncedNotes(): Promise<void> {
    if (!this.isAuthenticated()) {
      new Notice("SyncNode: login first.");
      return;
    }

    try {
      const notes = await this.apiGet<
        { id: string; path: string; updated_at: string }[]
      >("/v1/notes");

      new SyncedNotesModal(this.app, notes).open();
    } catch {
      new Notice("SyncNode: failed to fetch notes.");
    }
  }

  async apiPost<T>(path: string, body: unknown): Promise<T> {
    const url = `${this.settings.serverUrl.replace(/\/+$/, "")}${path}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.settings.accessToken) {
      headers["Authorization"] = `Bearer ${this.settings.accessToken}`;
    }
    const resp = await requestUrl({
      url,
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return resp.json as T;
  }

  async apiGet<T>(path: string): Promise<T> {
    const url = `${this.settings.serverUrl.replace(/\/+$/, "")}${path}`;
    const headers: Record<string, string> = {};
    if (this.settings.accessToken) {
      headers["Authorization"] = `Bearer ${this.settings.accessToken}`;
    }
    const resp = await requestUrl({ url, method: "GET", headers });
    return resp.json as T;
  }

  async apiPatch<T>(path: string, body: unknown): Promise<T> {
    const url = `${this.settings.serverUrl.replace(/\/+$/, "")}${path}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.settings.accessToken) {
      headers["Authorization"] = `Bearer ${this.settings.accessToken}`;
    }
    const resp = await requestUrl({
      url,
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });
    return resp.json as T;
  }

  async apiPut<T>(path: string, body: unknown): Promise<T> {
    const url = `${this.settings.serverUrl.replace(/\/+$/, "")}${path}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.settings.accessToken) {
      headers["Authorization"] = `Bearer ${this.settings.accessToken}`;
    }
    const resp = await requestUrl({
      url,
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
    return resp.json as T;
  }

  async apiDelete<T>(path: string): Promise<T> {
    const url = `${this.settings.serverUrl.replace(/\/+$/, "")}${path}`;
    const headers: Record<string, string> = {};
    if (this.settings.accessToken) {
      headers["Authorization"] = `Bearer ${this.settings.accessToken}`;
    }
    const resp = await requestUrl({ url, method: "DELETE", headers });
    return resp.json as T;
  }

  async tryRefreshToken(): Promise<boolean> {
    if (!this.settings.refreshToken) return false;
    try {
      const result = await this.apiPost<{
        access_token: string;
        refresh_token: string;
      }>("/v1/auth/refresh", {
        refresh_token: this.settings.refreshToken,
      });
      this.settings.accessToken = result.access_token;
      this.settings.refreshToken = result.refresh_token;
      await this.saveSettings();
      return true;
    } catch {
      await this.logout();
      return false;
    }
  }
}

class AuthModal extends Modal {
  plugin: SyncNodePlugin;

  constructor(app: App, plugin: SyncNodePlugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "SyncNode — Login / Register" });

    const serverUrlInput = new Setting(contentEl)
      .setName("Server URL")
      .setDesc("e.g. http://localhost:8001/SyncNode")
      .addText((text) =>
        text
          .setPlaceholder("http://localhost:8001/SyncNode")
          .setValue(this.plugin.settings.serverUrl)
          .onChange((v) => (this.plugin.settings.serverUrl = v))
      );

    const loginInput = new Setting(contentEl)
      .setName("Username")
      .addText((text) => text.setPlaceholder("username").setValue(""));

    const passwordInput = new Setting(contentEl)
      .setName("Password")
      .addText((text) => ((text.setPlaceholder("password"), text.inputEl.type = "password")));

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Login").onClick(async () => {
          const usernameComp = loginInput.components[0] as TextComponent;
          const passwordComp = passwordInput.components[0] as TextComponent;
          await this.handleAuth("login", usernameComp.getValue(), passwordComp.getValue());
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Register").onClick(async () => {
          const usernameComp = loginInput.components[0] as TextComponent;
          const passwordComp = passwordInput.components[0] as TextComponent;
          await this.handleAuth("register", usernameComp.getValue(), passwordComp.getValue());
        })
      );
  }

  async handleAuth(
    action: "login" | "register",
    name: string,
    password: string
  ) {
    if (!name || !password) {
      new Notice("Username and password are required.");
      return;
    }
    if (!this.plugin.settings.serverUrl) {
      new Notice("Server URL is required.");
      return;
    }

    try {
      const body = { name, password };
      const path = action === "login" ? "/v1/auth/login" : "/v1/auth/register";
      const result = await this.plugin.apiPost<{
        access_token: string;
        refresh_token: string;
      }>(path, body);

      this.plugin.settings.accessToken = result.access_token;
      this.plugin.settings.refreshToken = result.refresh_token;
      await this.plugin.saveSettings();
      new Notice(`SyncNode: ${action} successful.`);
      this.close();
    } catch {
      new Notice(`SyncNode: ${action} failed — check credentials or server URL.`);
    }
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}

class SyncedNotesModal extends Modal {
  notes: { id: string; path: string; updated_at: string }[];

  constructor(
    app: App,
    notes: { id: string; path: string; updated_at: string }[]
  ) {
    super(app);
    this.notes = notes;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "SyncNode — Synced Notes" });

    if (this.notes.length === 0) {
      contentEl.createEl("p", { text: "No synced notes." });
      return;
    }

    const list = contentEl.createEl("ul");
    for (const note of this.notes) {
      const item = list.createEl("li");
      item.createEl("strong", { text: note.path });
      item.createEl("br");
      item.createEl("span", {
        text: `ID: ${note.id.slice(0, 8)}... | Updated: ${note.updated_at}`,
      });
    }
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}

class SyncNodeSettingTab extends PluginSettingTab {
  plugin: SyncNodePlugin;

  constructor(app: App, plugin: SyncNodePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "SyncNode Settings" });

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("SyncNode backend address (e.g. http://localhost:8001/SyncNode)")
      .addText((text) =>
        text
          .setPlaceholder("http://localhost:8001/SyncNode")
          .setValue(this.plugin.settings.serverUrl)
          .onChange(async (value) => {
            this.plugin.settings.serverUrl = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Authenticated")
      .setDesc(
        this.plugin.isAuthenticated()
          ? "Logged in to SyncNode"
          : "Not logged in. Use command 'SyncNode: Login / Register'."
      );

    new Setting(containerEl)
      .setName("Auto-sync on rename/delete")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoSync)
          .onChange(async (value) => {
            this.plugin.settings.autoSync = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).addButton((btn) =>
      btn
        .setButtonText("Logout")
        .setDisabled(!this.plugin.isAuthenticated())
        .onClick(async () => {
          await this.plugin.logout();
          this.display();
        })
    );
  }
}
