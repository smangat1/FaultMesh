const { app, BrowserWindow, Menu, shell, ipcMain, dialog } = require('electron');
const path = require('path');
const { resolveBackend } = require('./backend.cjs');
const { attachSpectateBridge } = require('./spectate-main.cjs');

let mainWindow = null;
let spectateBridge = null;

function createWindow(command) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    title: 'FaultMesh — Session Review',
    backgroundColor: '#0e1117',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'spectate-preload.cjs'),
    },
    show: false,
  });

  const indexPath = path.join(__dirname, '../dist/index.html');
  spectateBridge = attachSpectateBridge({
    ipcMain,
    dialog,
    window: mainWindow,
    indexPath,
    command,
    projectLinksPath: path.join(app.getPath('userData'), 'replay-project-links.json'),
  });
  mainWindow.once('closed', () => {
    spectateBridge?.dispose('window_closed');
    spectateBridge = null;
    mainWindow = null;
  });
  mainWindow.loadFile(indexPath).catch((err) => {
    console.error('Failed to load FaultMesh desktop app:', err);
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http:') || url.startsWith('https:')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Native application menu
  const template = [
    ...(process.platform === 'darwin'
      ? [
          {
            label: 'FaultMesh',
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(process.platform === 'darwin'
          ? [{ type: 'separator' }, { role: 'front' }]
          : [{ role: 'close' }]),
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

app.whenReady().then(() => {
  let command;
  try {
    command = resolveBackend();
  } catch (error) {
    console.error(error.message);
    dialog.showErrorBox('FaultMesh backend unavailable', error.message);
    app.exit(1);
    return;
  }
  createWindow(command);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(command);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  spectateBridge?.dispose('app_quit');
  spectateBridge = null;
});
