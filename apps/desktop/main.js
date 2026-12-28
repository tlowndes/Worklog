const { app, BrowserWindow, Menu, shell } = require('electron');
const path = require('path');

const SETUP_PAGE = path.join(__dirname, '..', 'shared', 'index.html');

function openSetup(win, change) {
  win.loadFile(SETUP_PAGE, change ? { search: 'change=1' } : {});
}

function createWindow() {
  const win = new BrowserWindow({ width: 1200, height: 800, title: 'Worklog' });

  // Links to other sites open in the normal browser, not inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    {
      label: 'Worklog',
      submenu: [
        { label: 'Change server address…', click: () => openSetup(win, true) },
      ],
    },
  ]));

  openSetup(win, false);
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
