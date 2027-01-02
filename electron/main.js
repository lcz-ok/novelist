// Electron 主进程 —— 将小说器包装为 Windows / Linux / Mac 桌面应用
const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: '小说器',
    backgroundColor: '#0f1115',
    icon: path.join(__dirname, '..', 'assets', 'icon-256.png'),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
    },
  });
  win.loadFile('index.html');
  // 外部链接用系统浏览器打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
