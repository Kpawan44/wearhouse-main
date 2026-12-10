const { app, BrowserWindow, Menu, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');

/**
 * Desktop shell for StockFlow.
 *
 * On the local-server setup this window loads the app from the warehouse
 * server, so the app and the API share an origin and no server address has to
 * be configured on this device. If the server cannot be reached it falls back
 * to the bundled copy of the app, which still opens and lets the operator type
 * the server address on the sign-in screen.
 */

const CONFIG_PATH = path.join(app.getPath('userData'), 'server.json');

function readConfiguredServer() {
  // Precedence: environment variable, then a saved config file, then the local
  // machine — which is the common case, since the desktop app usually runs on
  // the same PC as the server.
  if (process.env.STOCKFLOW_SERVER) return process.env.STOCKFLOW_SERVER.replace(/\/+$/, '');
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (saved?.url) return String(saved.url).replace(/\/+$/, '');
    }
  } catch {
    /* fall through to the default */
  }
  return 'http://localhost:4000';
}

/** Returns true when the server answers its health endpoint. */
function probeServer(baseUrl, timeoutMs = 2500) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    try {
      const url = new URL('/api/health', baseUrl);
      const req = http.get(
        { hostname: url.hostname, port: url.port || 80, path: url.pathname, timeout: timeoutMs },
        res => {
          res.resume();
          done(res.statusCode === 200);
        }
      );
      req.on('error', () => done(false));
      req.on('timeout', () => {
        req.destroy();
        done(false);
      });
    } catch {
      done(false);
    }
  });
}

async function createWindow() {
  const mainWindow = new BrowserWindow({
    width: 1366,
    height: 850,
    minWidth: 1024,
    minHeight: 700,
    title: 'StockFlow - Enterprise Warehouse & Inventory ERP',
    icon: path.join(__dirname, '../dist/assets/stockflow_logo_1783944743908-CgKOd-om.jpg'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      // webSecurity stays on. The previous build disabled it, which switched
      // off the same-origin policy for the whole window; it is not needed now
      // that the app is served over HTTP by the warehouse server.
      webSecurity: true
    }
  });

  Menu.setApplicationMenu(null);

  const serverUrl = readConfiguredServer();
  const serverUp = await probeServer(serverUrl);

  if (serverUp) {
    await mainWindow.loadURL(serverUrl);
  } else {
    // Bundled fallback: the app opens offline from its cached mirror, and the
    // operator can point it at the right server from the sign-in screen.
    const indexPath = path.join(__dirname, '../dist/index.html');
    if (fs.existsSync(indexPath)) {
      await mainWindow.loadFile(indexPath);
      mainWindow.webContents.once('did-finish-load', () => {
        dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Warehouse server not reachable',
          message: `Could not reach the StockFlow server at ${serverUrl}.`,
          detail:
            'The app has opened with the data already stored on this PC.\n\n' +
            'If the server runs on another machine, enter its address at the bottom of the ' +
            'sign-in screen — for example http://192.168.1.50:4000.\n\n' +
            'Otherwise check that the StockFlow server service is running on this PC.',
          buttons: ['OK']
        });
      });
    } else {
      // Developer convenience only.
      await mainWindow.loadURL('http://localhost:3000').catch(() => {
        dialog.showErrorBox(
          'StockFlow could not start',
          'The app has not been built yet. Run "npm run build" in the project folder.'
        );
      });
    }
  }

  mainWindow.maximize();
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});
