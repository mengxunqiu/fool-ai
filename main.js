'use strict';

const { app, BrowserWindow, Tray, Menu, globalShortcut, shell, nativeImage, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');

const PORT = 8765;
const URL_BASE = 'http://127.0.0.1:' + PORT + '/';

app.setAppUserModelId('com.fool.ai');

let win = null;
let tray = null;
let quitting = false;
let serverStarted = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', function () {
    showWindow();
  });
  bootstrap();
}

function userHome() {
  return app.getPath('userData');
}

function defaultWorkspace() {
  try {
    const cfgFile = path.join(app.getPath('userData'), 'config.json');
    const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    if (c && typeof c.workspace === 'string' && c.workspace.trim()) {
      return path.resolve(c.workspace);
    }
  } catch (e) {}
  return path.join(app.getPath('documents'), '愚者工作区');
}

function startupEnabled() {
  try {
    return app.getLoginItemSettings().openAtLogin === true;
  } catch (e) {
    return false;
  }
}

function bootstrap() {
  const home = userHome();
  const ws = defaultWorkspace();
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
  } catch (e) {}

  process.env.FOOL_HOME = home;
  process.env.FOOL_WORKSPACE = ws;
  process.env.FOOL_KEEPALIVE = '1';
  process.env.FOOL_PUBLIC = app.isPackaged
    ? path.join(process.resourcesPath, 'public')
    : path.join(__dirname, '愚者', 'public');
  process.env.FOOL_WHISPER = app.isPackaged
    ? path.join(process.resourcesPath, 'whisper')
    : path.join(__dirname, 'whisper');

  try {
    require(path.join(__dirname, '愚者', 'server.js'));
    serverStarted = true;
  } catch (e) {
    dialog.showErrorBox('愚者启动失败', '内置服务无法启动：\n' + (e && e.message));
  }

  app.whenReady().then(function () {
    try {
      const ses = require('electron').session.defaultSession;
      ses.setPermissionRequestHandler(function (wc, permission, callback) {
        if (permission === 'media' || permission === 'microphone' || permission === 'audioCapture') return callback(true);
        callback(false);
      });
      if (ses.setPermissionCheckHandler) {
        ses.setPermissionCheckHandler(function (wc, permission) {
          return permission === 'media' || permission === 'microphone' || permission === 'audioCapture';
        });
      }
    } catch (e) {}
    createWindow();
    createTray();
    registerShortcut();
    installAppMenu();
    setTimeout(checkEngine, 2500);
    if (startupEnabled()) {
      app.setLoginItemSettings({ openAtLogin: true });
    }
  });

  app.on('window-all-closed', function () {
    // 常驻托盘，不退出
  });

  app.on('before-quit', function () {
    quitting = true;
    globalShortcut.unregisterAll();
  });

  app.on('activate', function () {
    showWindow();
  });
}

function ping(cb) {
  const req = http.get(URL_BASE + 'api/ping', function (res) {
    res.resume();
    cb(res.statusCode === 200);
  });
  req.on('error', function () { cb(false); });
  req.setTimeout(1000, function () { req.destroy(); cb(false); });
}

function waitServer(tries, cb) {
  if (!serverStarted) { cb(); return; }
  ping(function (ok) {
    if (ok || tries <= 0) { cb(); return; }
    setTimeout(function () { waitServer(tries - 1, cb); }, 250);
  });
}

function createWindow() {
  if (win && !win.isDestroyed()) { showWindow(); return; }

  win = new BrowserWindow({
    width: 1040,
    height: 800,
    minWidth: 780,
    minHeight: 560,
    show: false,
    backgroundColor: '#0d0d12',
    title: '愚者',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });

  win.on('close', function (e) {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });

  win.webContents.setWindowOpenHandler(function (info) {
    if (/^https?:\/\//i.test(info.url)) shell.openExternal(info.url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', function (e, url) {
    if (url.indexOf(URL_BASE) !== 0) {
      e.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  waitServer(80, function () {
    if (!win || win.isDestroyed()) return;
    win.loadURL(URL_BASE);
    win.once('ready-to-show', function () {
      win.show();
      win.focus();
    });
  });
}

function trayImage() {
  const ico = path.join(__dirname, 'build', 'icon.ico');
  const png = path.join(__dirname, '愚者', 'public', 'icon.png');
  let img = null;
  try { img = nativeImage.createFromPath(ico); } catch (e) {}
  if (!img || img.isEmpty()) {
    try { img = nativeImage.createFromPath(png); } catch (e) {}
  }
  if (img && !img.isEmpty()) return img.resize({ width: 16, height: 16 });
  return null;
}

function createTray() {
  const img = trayImage();
  if (!img) return;
  try {
    tray = new Tray(img);
  } catch (e) {
    return;
  }
  tray.setToolTip('愚者 — 住在你电脑里的 AI');
  refreshTrayMenu();
  tray.on('click', function () { toggleWindow(); });
  tray.on('double-click', function () { showWindow(); });
}

function refreshTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: '打开愚者', click: function () { showWindow(); } },
    { label: '显示/隐藏  (Ctrl+Alt+空格)', click: function () { toggleWindow(); } },
    { type: 'separator' },
    {
      label: '开机自动启动',
      type: 'checkbox',
      checked: startupEnabled(),
      click: function (item) {
        app.setLoginItemSettings({ openAtLogin: item.checked });
        refreshTrayMenu();
      }
    },
    { label: '打开工作区文件夹', click: function () { shell.openPath(defaultWorkspace()); } },
    { label: '重新加载界面', click: function () { if (win && !win.isDestroyed()) win.reload(); } },
    { type: 'separator' },
    { label: '退出愚者', click: function () { quitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
}

function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function toggleWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isVisible() && !win.isMinimized()) win.hide();
  else showWindow();
}

function registerShortcut() {
  try {
    const ok = globalShortcut.register('Control+Alt+Space', function () { toggleWindow(); });
    if (!ok) globalShortcut.register('Control+Alt+F', function () { toggleWindow(); });
  } catch (e) {}
}

function installAppMenu() {
  Menu.setApplicationMenu(null);
}

ipcMain.handle('fool:getPath', function (e, file) {
  try {
    const { webUtils } = require('electron');
    return webUtils.getPathForFile(file);
  } catch (err) {
    return '';
  }
});

ipcMain.handle('fool:chooseFolder', async function () {
  const r = await dialog.showOpenDialog(win, {
    title: '选择工作区文件夹',
    properties: ['openDirectory', 'createDirectory']
  });
  if (r.canceled || !r.filePaths.length) return '';
  return r.filePaths[0];
});

ipcMain.handle('fool:openPath', function (e, p) {
  return shell.openPath(p);
});

ipcMain.handle('fool:quit', function () {
  quitting = true;
  app.quit();
  return true;
});

function findEngine() {
  const cands = [
    process.env.CLAUDE_BIN,
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    path.join(app.getPath('home'), '.local', 'bin', 'claude.exe')
  ].filter(Boolean);
  for (const c of cands) {
    try { if (fs.existsSync(c)) return c; } catch (e) {}
  }
  try {
    const { execSync } = require('child_process');
    const out = execSync('where.exe claude', { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString().trim().split(/\r?\n/)[0];
    if (out && fs.existsSync(out)) return out;
  } catch (e) {}
  return '';
}

function checkEngine() {
  if (findEngine()) return;
  dialog.showMessageBox({
    type: 'warning',
    title: '还差一个 AI 引擎',
    message: '没有找到 Claude Code',
    detail: '愚者需要 Claude Code 作为 AI 引擎，它负责和模型通信。\n\n安装方法：\n1. 先装 Node.js：https://nodejs.org\n2. 打开 PowerShell 运行：\nnpm install -g @anthropic-ai/claude-code\n\n装好后重新打开愚者即可。',
    buttons: ['打开安装文档', '我知道了'],
    defaultId: 1,
    cancelId: 1
  }).then(function (r) {
    if (r.response === 0) shell.openExternal('https://docs.claude.com/en/docs/claude-code/setup');
  });
}
