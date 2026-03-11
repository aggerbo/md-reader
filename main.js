const { app, BrowserWindow, Menu, dialog, ipcMain, shell } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

app.setName('MD Reader');
const APP_ICON_PATH = path.join(__dirname, 'assets', 'icon.png');

const FILE_FILTERS = [
  { name: 'Markdown Files', extensions: ['md', 'markdown', 'mdown', 'mkd', 'txt'] },
  { name: 'All Files', extensions: ['*'] }
];

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

let mainWindow = null;
const pendingOpenRequests = [];

function sendCommandToRenderer(command) {
  const targetWindow = BrowserWindow.getFocusedWindow() || mainWindow;
  if (!targetWindow || targetWindow.isDestroyed()) {
    return;
  }

  targetWindow.webContents.send('app:command', command);
}

function sendSidebarContextCommand(webContents, command, payload = {}) {
  if (!webContents || webContents.isDestroyed()) {
    return;
  }

  webContents.send('sidebar:context-command', { command, ...payload });
}

function revealInFinder(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return;
  }

  const resolvedPath = path.resolve(filePath);

  if (process.platform === 'darwin') {
    execFile('open', ['-R', resolvedPath], (error) => {
      if (error) {
        shell.showItemInFolder(resolvedPath);
      }
    });
    return;
  }

  shell.showItemInFolder(resolvedPath);
}

function createAppMenu() {
  const isMac = process.platform === 'darwin';

  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }]
          }
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New',
          accelerator: 'CmdOrCtrl+N',
          click: () => sendCommandToRenderer('new-file')
        },
        {
          label: 'Open...',
          accelerator: 'CmdOrCtrl+O',
          click: () => sendCommandToRenderer('open-file')
        },
        {
          label: 'Save',
          accelerator: 'CmdOrCtrl+S',
          click: () => sendCommandToRenderer('save-file')
        },
        {
          label: 'Save As...',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => sendCommandToRenderer('save-file-as')
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...(isMac
          ? [{ role: 'pasteAndMatchStyle' }, { role: 'delete' }, { role: 'selectAll' }]
          : [{ role: 'delete' }, { type: 'separator' }, { role: 'selectAll' }])
      ]
    },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }]
    },
    {
      label: 'Window',
      submenu: isMac ? [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }] : [{ role: 'minimize' }, { role: 'close' }]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Check Updates',
          accelerator: 'CmdOrCtrl+U',
          click: () => sendCommandToRenderer('check-updates')
        }
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function readTextFile(filePath) {
  try {
    const content = await fs.readFile(filePath, 'utf8');
    return { ok: true, filePath, content };
  } catch (error) {
    return { ok: false, canceled: false, error: error.message };
  }
}

function flushPendingOpenRequests() {
  if (!mainWindow) {
    return;
  }

  while (pendingOpenRequests.length > 0) {
    const nextPath = pendingOpenRequests.shift();
    mainWindow.webContents.send('file:open-request', nextPath);
  }
}

function queueOpenRequest(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return;
  }

  const resolvedPath = path.resolve(filePath);

  if (!mainWindow || mainWindow.webContents.isLoadingMainFrame()) {
    pendingOpenRequests.push(resolvedPath);
    return;
  }

  mainWindow.webContents.send('file:open-request', resolvedPath);

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  mainWindow.focus();
}

async function queueLaunchFiles(argv) {
  const argOffset = app.isPackaged ? 1 : 2;
  const candidates = argv.slice(argOffset).filter((value) => value && !value.startsWith('-'));

  for (const candidate of candidates) {
    const resolvedPath = path.resolve(candidate);

    try {
      const stats = await fs.stat(resolvedPath);
      if (stats.isFile()) {
        queueOpenRequest(resolvedPath);
      }
    } catch {
      // Ignore non-file launch arguments.
    }
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 760,
    minWidth: 760,
    minHeight: 520,
    title: 'MD Reader',
    icon: APP_ICON_PATH,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  mainWindow.loadFile('index.html');

  mainWindow.webContents.on('did-finish-load', () => {
    flushPendingOpenRequests();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.on('second-instance', async (_event, commandLine) => {
  await queueLaunchFiles(commandLine);
});

ipcMain.handle('file:open', async () => {
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: FILE_FILTERS
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }

    return readTextFile(result.filePaths[0]);
  } catch (error) {
    return { ok: false, canceled: false, error: error.message };
  }
});

ipcMain.handle('file:openPath', async (_event, filePath) => {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, canceled: false, error: 'Invalid file path.' };
  }

  try {
    const stats = await fs.stat(filePath);
    if (!stats.isFile()) {
      return { ok: false, canceled: false, error: 'Dropped path is not a file.' };
    }
  } catch (error) {
    return { ok: false, canceled: false, error: error.message };
  }

  return readTextFile(filePath);
});

ipcMain.handle('file:save', async (_event, payload) => {
  try {
    const { filePath, content, saveAs } = payload;
    let targetPath = filePath;

    if (!targetPath || saveAs) {
      const result = await dialog.showSaveDialog(mainWindow, {
        defaultPath: targetPath || 'untitled.md',
        filters: FILE_FILTERS
      });

      if (result.canceled || !result.filePath) {
        return { ok: false, canceled: true };
      }

      targetPath = result.filePath;
    }

    await fs.writeFile(targetPath, content, 'utf8');
    return { ok: true, filePath: targetPath };
  } catch (error) {
    return { ok: false, canceled: false, error: error.message };
  }
});

ipcMain.handle('app:checkForUpdates', () => {
  return {
    ok: true,
    version: app.getVersion(),
    message: app.isPackaged
      ? 'No auto-updater is configured yet for this build.'
      : 'You are running a local development build. Starting the app does not reinstall it.'
  };
});

ipcMain.on('sidebar:showContextMenu', (event, payload) => {
  const targetWindow = BrowserWindow.fromWebContents(event.sender);
  if (!targetWindow || !payload || typeof payload !== 'object') {
    return;
  }

  const kind = payload.kind;
  const menuTemplate = [];

  if (kind === 'open-doc' && typeof payload.docId === 'string') {
    menuTemplate.push({
      label: payload.isPinned ? 'Unpin from Top' : 'Pin to Top',
      click: () => sendSidebarContextCommand(event.sender, 'toggle-pin', { docId: payload.docId })
    });

    menuTemplate.push({
      label: 'Copy for Basecamp',
      click: () => sendSidebarContextCommand(event.sender, 'copy-basecamp-doc', { docId: payload.docId })
    });

    if (typeof payload.filePath === 'string' && payload.filePath.length > 0) {
      menuTemplate.push({
        label: 'Reveal in Finder',
        click: () => revealInFinder(payload.filePath)
      });
    }

    menuTemplate.push({ type: 'separator' });
    menuTemplate.push({
      label: 'Remove from List',
      click: () => sendSidebarContextCommand(event.sender, 'close-doc', { docId: payload.docId })
    });
  }

  if (kind === 'history-file' && typeof payload.filePath === 'string' && payload.filePath.length > 0) {
    menuTemplate.push({
      label: 'Open',
      click: () => sendSidebarContextCommand(event.sender, 'open-history-file', { filePath: payload.filePath })
    });

    menuTemplate.push({
      label: 'Reveal in Finder',
      click: () => revealInFinder(payload.filePath)
    });
  }

  if (menuTemplate.length === 0) {
    return;
  }

  Menu.buildFromTemplate(menuTemplate).popup({
    window: targetWindow
  });
});

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  queueOpenRequest(filePath);
});

app.whenReady().then(async () => {
  createAppMenu();

  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(APP_ICON_PATH);
  }

  createWindow();
  await queueLaunchFiles(process.argv);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
