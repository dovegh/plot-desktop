// Plot desktop: the Plot editor in its own window, plus a local MCP server so Claude
// Desktop / Claude Code (and other MCP clients) can design in the open file.

const { app, BrowserWindow, shell, ipcMain, Menu, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { createMcpServer } = require('./mcp-server.cjs');

const APP_URL = process.env.PLOT_URL || 'https://useplot.vercel.app';
const MCP_PORT = Number(process.env.PLOT_MCP_PORT || 7331);
const VERSION = app.getVersion();

let win = null;
/** A plot:// address waiting for a window to show it (a link clicked before Plot was running). */
let pending = null;

// Links shared out of Plot are ordinary https addresses, so they work for anyone. On a computer
// with the app installed, the web page offers to hand the link over to it, and it arrives here
// as plot://open?file=…&page=… — the same query, routed to the window instead of a browser tab.
const SCHEME = 'plot';
if (process.defaultApp) {
  // Running from source (electron .): register this checkout, not the bare executable.
  if (process.argv.length >= 2) app.setAsDefaultProtocolClient(SCHEME, process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient(SCHEME);
}

const linkIn = (argv) => (argv || []).find((a) => typeof a === 'string' && a.startsWith(`${SCHEME}://`)) || null;

/** plot://open?file=X&page=Y → the same file and page on the site the window shows. */
function toAppUrl(link) {
  try {
    const u = new URL(link);
    const target = new URL(APP_URL);
    u.searchParams.forEach((v, k) => target.searchParams.set(k, v));
    return target.toString();
  } catch {
    return null; // not an address we can make sense of
  }
}

function routeLink(link) {
  const url = toAppUrl(link);
  if (!url) return;
  if (win && !win.isDestroyed()) void win.loadURL(url);
  else pending = url; // no window yet: start() picks it up
}

// macOS delivers these as an event; Windows and Linux put them in the next launch's arguments.
app.on('open-url', (e, url) => {
  e.preventDefault();
  routeLink(url);
  void show();
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Only one Plot runs, and every later double-click goes through here. It must always end with
  // a window on screen: if the first run got as far as holding this lock but never managed to
  // open one, a second click used to do nothing at all, and Plot looked like it would not start.
  app.on('second-instance', (_e, argv) => {
    const link = linkIn(argv);
    if (link) routeLink(link);
    void show();
  });
  app.whenReady().then(() => show());
}

let opening = null;

/** Bring Plot's window up — raising the one that exists, or building it if there is none. */
async function show() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }
  opening ??= start()
    .catch((e) => {
      // Never sit here alive and invisible: that holds the single-instance lock, so every
      // attempt to open Plot after it would quit on the spot with nothing to show for it.
      dialog.showErrorBox('Plot could not start', `${(e && e.message) || e}

Try opening Plot again. If it keeps happening, restart the computer.`);
      app.quit();
    })
    .finally(() => {
      opening = null;
    });
  return opening;
}

function stdioScriptPath() {
  // Packaged: resources/mcp-stdio.cjs; in development: next to this file.
  const packaged = path.join(process.resourcesPath, 'mcp-stdio.cjs');
  return fs.existsSync(packaged) ? packaged : path.join(__dirname, 'mcp-stdio.cjs');
}

function claudeConfigPath() {
  const base = process.platform === 'win32' ? process.env.APPDATA : process.platform === 'darwin' ? path.join(app.getPath('home'), 'Library', 'Application Support') : path.join(app.getPath('home'), '.config');
  return path.join(base, 'Claude', 'claude_desktop_config.json');
}

/**
 * Every settings file Claude Desktop may read. Claude from the Microsoft Store keeps its own copy
 * inside its app package (LocalCache), which hides the normal one once it exists: update both.
 */
function claudeConfigPaths() {
  const out = [claudeConfigPath()];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const pkgs = path.join(process.env.LOCALAPPDATA, 'Packages');
    try {
      for (const d of fs.readdirSync(pkgs)) {
        if (!/^(AnthropicPBC\.)?Claude_/i.test(d)) continue;
        // Only a copy Claude already made: a new one would hide the person's other settings.
        const f = path.join(pkgs, d, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json');
        if (fs.existsSync(f)) out.push(f);
      }
    } catch {
      // No Store apps folder.
    }
  }
  return out;
}

function addPlotTo(file, entry) {
  let cfg = {};
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    cfg = raw.trim() ? JSON.parse(raw) : {};
    fs.writeFileSync(file + '.backup-before-plot', raw);
  } else fs.mkdirSync(path.dirname(file), { recursive: true });
  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers.plot = entry;
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
}

/** Add Plot to Claude Desktop's MCP servers (keeps a backup of each old settings file). */
function connectClaude() {
  const entry = {
    command: process.execPath,
    args: [stdioScriptPath()],
    env: { ELECTRON_RUN_AS_NODE: '1', PLOT_APP_PATH: process.execPath, PLOT_MCP_PORT: String(MCP_PORT) },
  };
  const done = [];
  const errors = [];
  for (const file of claudeConfigPaths()) {
    try {
      addPlotTo(file, entry);
      done.push(file);
    } catch (e) {
      errors.push(`${file}: ${e.message}`);
    }
  }
  if (!done.length) return { ok: false, message: `Couldn't save Claude's settings (${errors.join('; ')}). Nothing was changed.` };
  return { ok: true, message: `Plot was added to Claude Desktop. Quit Claude completely (${process.platform === 'darwin' ? 'Cmd+Q' : 'right-click its icon by the clock → Quit'}) and open it again, then ask Claude to design something in Plot.`, path: done[0] };
}

// Plot's menus in the Mac menu bar. Shortcuts are shown but not taken over (registerAccelerator:
// false): the keys still reach the page, so typing in a text box keeps its own Cmd+Z, Cmd+A…
// Cut, Copy and Paste stay the system's, which is what makes those keys work in text boxes.
const ROLES = { 'edit.cut': 'cut', 'edit.copy': 'copy', 'edit.paste': 'paste' };
function macMenu(menus) {
  const send = (id) => win && win.webContents.send('plot:menu', id);
  const plot = Array.isArray(menus)
    ? menus.map((m) => ({
        label: String(m.label),
        submenu: (m.items || []).map((it) => {
          if (it === 'sep') return { type: 'separator' };
          if (ROLES[it.id]) return { role: ROLES[it.id], label: String(it.label) };
          const item = { label: String(it.label), enabled: it.enabled !== false, click: () => send(String(it.id)) };
          if (it.accel) Object.assign(item, { accelerator: String(it.accel), registerAccelerator: false });
          if (typeof it.checked === 'boolean') Object.assign(item, { type: 'checkbox', checked: it.checked });
          return item;
        }),
      }))
    : [{ label: 'Edit', submenu: [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }] }];
  const win2 = plot.findIndex((m) => m.label === 'Window');
  if (win2 >= 0) plot[win2].submenu.push({ type: 'separator' }, { role: 'minimize' }, { role: 'zoom' }, { role: 'togglefullscreen' }, { type: 'separator' }, { role: 'front' });
  else plot.push({ role: 'windowMenu' });
  return Menu.buildFromTemplate([{ role: 'appMenu' }, ...plot]);
}

/** After Effects on this computer (newest first), or null. */
function findAfterEffects() {
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map((p) => path.join(p, 'Adobe'));
    const found = [];
    for (const root of roots) {
      try {
        for (const d of fs.readdirSync(root)) {
          const exe = path.join(root, d, 'Support Files', 'AfterFX.exe');
          if (/^Adobe After Effects/i.test(d) && fs.existsSync(exe)) found.push(exe);
        }
      } catch {
        // No Adobe folder here.
      }
    }
    return found.sort().reverse()[0] ?? null;
  }
  if (process.platform === 'darwin') {
    try {
      const apps = fs.readdirSync('/Applications').filter((d) => /^Adobe After Effects/i.test(d)).sort().reverse();
      return apps[0] ? apps[0] : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Run a script Plot made in After Effects (it opens if it isn't running). */
function runAfterEffects(script, name) {
  const ae = findAfterEffects();
  if (!ae) return { ok: false, message: "After Effects isn't installed on this computer, so the script was downloaded instead." };
  const file = path.join(app.getPath('temp'), `plot-${Date.now()}-${name.replace(/[^\w-]+/g, '_').slice(0, 40)}.jsx`);
  fs.writeFileSync(file, script, 'utf8');
  const { spawn } = require('child_process');
  if (process.platform === 'win32') {
    spawn(ae, ['-r', file], { detached: true, stdio: 'ignore' }).unref();
  } else {
    const appName = ae.replace(/\.app$/, '');
    spawn('osascript', ['-e', `tell application "${appName}" to activate`, '-e', `tell application "${appName}" to DoScriptFile "${file}"`], { detached: true, stdio: 'ignore' }).unref();
  }
  return { ok: true };
}

// ---- updating the app itself -------------------------------------------------------------------
//
// Nearly everything in Plot is the website this window shows, and that updates the moment a new
// version is published. This file and its neighbours are the exception: the part that opens the
// window, runs the Claude connection and receives plot:// links. Until 1.0.11 the only way to
// change them was to download and run the installer again. Now the app looks for a newer release
// on GitHub, downloads it in the background, and puts it in place when you restart.
//
// Windows only. A Mac app may only replace itself if it is signed with an Apple Developer ID,
// and Plot's Mac build is not, so on a Mac a new shell still comes from the download page.
let updateReady = null;
/** On a Mac: the .dmg to fetch for the waiting version (see macUpdates). */
let macDownload = null;
/** A Mac update was downloaded on request: open the disk image when it lands. */
let openWhenDownloaded = null;

/**
 * A Mac can't swap itself (see above), so it does the next best thing: finds the newer release,
 * and on "Download" fetches the right .dmg for this Mac and opens it. All that is left is to drag
 * Plot into Applications.
 */
function macUpdates() {
  const { macUpdate } = require('./update-check.cjs');
  const check = async () => {
    const found = await macUpdate(VERSION, process.arch);
    if (!found) return;
    updateReady = found.version;
    macDownload = found;
    if (win && !win.isDestroyed()) win.webContents.send('plot:shell-update', { version: found.version, manual: true });
  };
  void check();
  setInterval(() => void check(), 6 * 60 * 60 * 1000);

  for (const ch of ['plot:update-status', 'plot:install-update']) ipcMain.removeHandler(ch);
  ipcMain.handle('plot:update-status', () => ({ ready: updateReady, manual: true }));
  ipcMain.handle('plot:install-update', () => {
    if (!macDownload || !win || win.isDestroyed()) return false;
    openWhenDownloaded = macDownload.name;
    win.webContents.downloadURL(macDownload.url);
    return true;
  });
}

function startUpdates() {
  if (!app.isPackaged) return;
  if (process.platform === 'darwin') return macUpdates();
  if (process.platform !== 'win32') return;
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch {
    return; // a build without the updater: nothing to do
  }
  autoUpdater.autoDownload = true;
  // Downloaded and not installed by the time you quit: it goes in then, on its own.
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-downloaded', (info) => {
    updateReady = info.version;
    if (win && !win.isDestroyed()) win.webContents.send('plot:shell-update', { version: info.version });
  });
  // Offline, GitHub down, a release still being built: none of that is the person's problem.
  autoUpdater.on('error', () => {});
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, 6 * 60 * 60 * 1000);

  for (const ch of ['plot:update-status', 'plot:install-update']) ipcMain.removeHandler(ch);
  // The page may load after the download finished, so it can also ask.
  ipcMain.handle('plot:update-status', () => ({ ready: updateReady }));
  ipcMain.handle('plot:install-update', () => {
    if (!updateReady) return false;
    // Let the page's own "save first" finish answering before the app goes away.
    setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return true;
  });
}

async function start() {
  // Claude's connection is worth having, but not worth the app for: if it cannot start, Plot
  // still opens and says so once the window is up.
  let started = { ok: false };
  try {
    started = await createMcpServer({ port: MCP_PORT, getWindow: () => win, version: VERSION }).start();
  } catch (e) {
    started = { ok: false, error: (e && e.message) || String(e) };
  }

  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Plot',
    icon: path.join(__dirname, 'build', 'icon.png'),
    backgroundColor: '#0e0f12',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      // The preload runs sandboxed and cannot ask the app its version, so it is handed over here.
      additionalArguments: [`--plot-version=${VERSION}`],
      contextIsolation: true,
      sandbox: true,
    },
  });
  // On a Mac, Plot's menus fill the menu bar (sent by the page); until they arrive, a basic one.
  // Elsewhere Plot shows the same menus from its own logo button.
  Menu.setApplicationMenu(process.platform === 'darwin' ? macMenu(null) : null);

  // Links to other sites open in the normal browser; sign-in redirects stay in the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(APP_URL)) {
      void shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    const ok = url.startsWith(APP_URL) || url.startsWith('file:') || /supabase\.co\/auth/.test(url) || /accounts\.google\.com|appleid\.apple\.com/.test(url);
    if (!ok) {
      e.preventDefault();
      void shell.openExternal(url);
    }
  });
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMain) => {
    if (isMain && code !== -3) void win.loadFile(path.join(__dirname, 'offline.html'), { query: { url: APP_URL } });
  });
  // Downloads (exports, After Effects scripts) go straight to the Downloads folder, and the page
  // says where; without this a download could wait on a dialog the user never saw.
  win.webContents.session.on('will-download', (_e, item) => {
    const dir = app.getPath('downloads');
    const ext = path.extname(item.getFilename());
    const base = path.basename(item.getFilename(), ext);
    let file = path.join(dir, item.getFilename());
    for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${base} (${i})${ext}`);
    item.setSavePath(file);
    item.once('done', (_ev, state) => {
      if (win && !win.isDestroyed()) win.webContents.send('plot:downloaded', { name: path.basename(file), ok: state === 'completed' });
      // The Mac update someone asked for: open the disk image so the next step is in front of them.
      if (state === 'completed' && openWhenDownloaded && item.getFilename() === openWhenDownloaded) {
        openWhenDownloaded = null;
        void shell.openPath(file);
      }
    });
  });
  // Settings like the theme live in the page's storage, which Electron writes to disk lazily:
  // write it out before the window goes, so nothing changed just before quitting is lost.
  win.on('close', () => {
    try {
      win.webContents.session.flushStorageData();
    } catch {
      /* already gone */
    }
  });
  win.on('closed', () => (win = null));

  // Registering the same channel twice throws, and start() can run a second time if a window
  // ever has to be rebuilt — so clear each one first. They are replaced, never doubled.
  for (const ch of ['plot:connect-claude', 'plot:run-ae', 'plot:retry', 'plot:info']) ipcMain.removeHandler(ch);
  ipcMain.removeAllListeners('plot:set-menu');
  ipcMain.handle('plot:connect-claude', () => connectClaude());
  ipcMain.handle('plot:run-ae', (e, script, name) => (win && e.sender === win.webContents ? runAfterEffects(String(script ?? ''), String(name ?? 'Plot')) : { ok: false }));
  ipcMain.on('plot:set-menu', (e, menus) => {
    if (process.platform === 'darwin' && win && e.sender === win.webContents) Menu.setApplicationMenu(macMenu(menus));
  });
  ipcMain.handle('plot:retry', () => win && win.loadURL(APP_URL));
  ipcMain.handle('plot:info', () => ({ version: VERSION, mcpPort: MCP_PORT, mcpRunning: started.ok, configPath: claudeConfigPath() }));

  // A page that will not load is already handled by did-fail-load, which puts up the offline
  // screen; the rejection here is only the fetch itself and must not abandon the rest of start().
  startUpdates();

  // Opened by clicking a plot:// link while Plot was not running: go straight there.
  const cold = linkIn(process.argv);
  const firstUrl = (cold && toAppUrl(cold)) || pending || APP_URL;
  pending = null;
  try {
    await win.loadURL(firstUrl);
  } catch {
    /* the offline screen has it */
  }

  if (!started.ok) {
    void dialog.showMessageBox(win, {
      type: 'warning',
      message: 'The AI connection (MCP) couldn’t start',
      detail: `Port ${MCP_PORT} is in use, maybe by another copy of Plot. Plot works normally, but Claude can't reach it until you close the other program and restart Plot.`,
    });
  }
}

app.on('before-quit', () => {
  try {
    require('electron').session.defaultSession.flushStorageData();
  } catch {
    /* nothing to write */
  }
});
app.on('window-all-closed', () => app.quit());
