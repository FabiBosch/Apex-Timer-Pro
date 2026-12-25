const { app, BrowserWindow, ipcMain } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const { startLocalServer } = require('./local-server');

// Umgeht ERR_HTTP2_SERVER_REFUSED_STREAM beim Auto-Update-Check — tritt bei
// manchen VPN-Tunneln/Netzwerkadaptern (z.B. NordLynx/WireGuard) auf, wenn
// Chromiums HTTP/2-Verbindung zu GitHub durch den Tunnel läuft. Erzwingt
// HTTP/1.1 für alle Electron-Netzwerkanfragen — muss vor app.whenReady()
// gesetzt werden. Betrifft nur ausgehende Internet-Verbindungen (Updater),
// nicht die lokale Sync (die läuft separat über Node's http/https-Module
// in local-server.js).
app.commandLine.appendSwitch('disable-http2');

// Der Update-Check läuft komplett unsichtbar im Hintergrund (kein Fenster,
// keine Konsole in der installierten App) — ohne Log lässt sich ein
// Fehlschlag nicht diagnostizieren. Einfache Textdatei statt zusätzlicher
// Logging-Dependency, reicht für dieses Ein-Nutzer-Projekt völlig aus.
var updateLogPath = path.join(app.getPath('userData'), 'update-log.txt');
function logUpdate(line) {
  try {
    fs.appendFileSync(updateLogPath, '[' + new Date().toISOString() + '] ' + line + '\n');
  } catch (e) {}
}
// Update-Status zusätzlich an die Oberfläche melden (Hinweis unten rechts in
// der App, siehe docs/index.html: _apexUpdateUI). Der letzte Stand wird
// gemerkt und nach dem Laden der Seite erneut gesendet, weil der Check
// direkt beim Start läuft und Ereignisse sonst vor dem Seitenaufbau verloren
// gingen.
var mainWin = null;
var updateState = null;
function sendUpdateState(state) {
  updateState = state;
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('apex:update-status', state);
}
// Kurzer, verständlicher Fehlertext für die Oberfläche. Die Rohmeldung von
// electron-updater enthält z.B. bei GitHubs Rate-Limit (429) die komplette
// HTML-Fehlerseite samt Headern — die gehört nur ins Log, nicht in die App.
function friendlyUpdateError(err) {
  var msg = String((err && err.message) || err || '');
  if (/\b429\b|Too Many Requests|rate limit/i.test(msg)) {
    return 'GitHub meldet vorübergehend zu viele Anfragen. Bitte in einigen Minuten erneut versuchen (kann bis zu einer Stunde dauern).';
  }
  if (/ENOTFOUND|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK|ERR_CONNECTION/i.test(msg)) {
    return 'Keine Verbindung zu GitHub. Bitte Internetverbindung prüfen.';
  }
  if (/\b404\b/.test(msg)) return 'Update-Informationen auf GitHub nicht gefunden.';
  var first = msg.split('\n')[0].replace(/<[^>]*>/g, '').trim();
  return first.length > 160 ? first.slice(0, 157) + '…' : (first || 'Unbekannter Fehler.');
}
autoUpdater.on('checking-for-update', () => logUpdate('Suche nach Updates… (aktuelle Version: ' + app.getVersion() + ')'));
autoUpdater.on('update-available', (info) => {
  logUpdate('Update verfügbar: ' + info.version);
  sendUpdateState({ status: 'available', version: info.version, percent: 0 });
});
autoUpdater.on('update-not-available', (info) => logUpdate('Kein Update verfügbar, neueste Version: ' + info.version));
autoUpdater.on('error', (err) => {
  logUpdate('FEHLER: ' + (err && (err.stack || err.message) || err));
  // Nur melden, wenn gerade ein Download lief — ein fehlgeschlagener Check
  // (z.B. offline) soll keinen Hinweis erzeugen.
  if (updateState && (updateState.status === 'available' || updateState.status === 'downloading')) {
    sendUpdateState({ status: 'error', version: updateState.version, message: friendlyUpdateError(err) });
  }
});
autoUpdater.on('download-progress', (p) => {
  logUpdate('Download läuft: ' + Math.round(p.percent) + '%');
  sendUpdateState({ status: 'downloading', version: updateState && updateState.version, percent: Math.round(p.percent) });
});
autoUpdater.on('update-downloaded', (info) => {
  logUpdate('Update heruntergeladen (' + info.version + ') — wird beim nächsten Neustart installiert.');
  sendUpdateState({ status: 'downloaded', version: info.version, percent: 100 });
});
// Manuelle Update-Prüfung (Button in Einstellungen → UPDATES). Ignoriert den
// Mindestabstand des automatischen Checks beim Start, da bewusst ausgelöst.
// Findet sie ein Update, startet der Download automatisch, und der Hinweis
// unten rechts zeigt den Fortschritt (über die Ereignisse oben).
ipcMain.handle('apex:app-version', () => app.getVersion());
ipcMain.handle('apex:update-check', async () => {
  if (!app.isPackaged) return { status: 'dev' };
  // Läuft schon ein Download oder ist das Update schon da → aktuellen Stand melden
  if (updateState && updateState.status !== 'error') return updateState;
  try {
    markUpdateChecked();
    logUpdate('Manuelle Update-Prüfung');
    const r = await autoUpdater.checkForUpdates();
    const latest = r && r.updateInfo && r.updateInfo.version;
    const available = r && (typeof r.isUpdateAvailable === 'boolean' ? r.isUpdateAvailable : (latest && latest !== app.getVersion()));
    return available ? { status: 'available', version: latest, percent: 0 } : { status: 'none', version: latest || app.getVersion() };
  } catch (e) {
    logUpdate('FEHLER (manuelle Prüfung): ' + (e && (e.stack || e.message) || e));
    return { status: 'error', message: friendlyUpdateError(e) };
  }
});
// "Jetzt neu starten" im Update-Hinweis: App beenden und Update sofort installieren.
ipcMain.on('apex:update-install-now', () => {
  if (updateState && updateState.status === 'downloaded') autoUpdater.quitAndInstall();
});

// Verhindert, dass wiederholte Neustarts (z.B. beim Testen) den Update-Check
// zu oft auslösen und GitHubs Secondary-Rate-Limit (429 "Too many requests")
// treffen — die blockt danach bis zu einer Stunde JEDEN weiteren Versuch,
// auch legitime. Mindestabstand zwischen zwei Checks, persistiert über
// App-Neustarts hinweg in einer eigenen State-Datei (userData).
var updateStatePath = path.join(app.getPath('userData'), 'update-check-state.json');
var UPDATE_CHECK_MIN_INTERVAL_MS = 5 * 60 * 1000;

function shouldCheckForUpdates() {
  try {
    var state = JSON.parse(fs.readFileSync(updateStatePath, 'utf8'));
    return (Date.now() - (state.lastCheckedAt || 0)) >= UPDATE_CHECK_MIN_INTERVAL_MS;
  } catch (e) {
    return true; // keine/kaputte State-Datei -> darf prüfen
  }
}

function markUpdateChecked() {
  try {
    fs.writeFileSync(updateStatePath, JSON.stringify({ lastCheckedAt: Date.now() }));
  } catch (e) {}
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'docs', 'icon-512.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  win.loadFile(path.join(__dirname, 'docs', 'index.html'));
  mainWin = win;
  win.webContents.on('did-finish-load', () => {
    if (updateState) win.webContents.send('apex:update-status', updateState);
  });

  // Nur zum Testen des Update-Hinweises in der Entwicklerversion (npm start),
  // dort sucht electron-updater nicht nach Updates: mit der Umgebungsvariable
  // APEX_SIMULATE_UPDATE=1 wird ein Download-Ablauf vorgespielt.
  if (!app.isPackaged && process.env.APEX_SIMULATE_UPDATE) {
    win.webContents.once('did-finish-load', () => {
      var pct = 0;
      setTimeout(() => {
        sendUpdateState({ status: 'available', version: '9.9.9', percent: 0 });
        var t = setInterval(() => {
          pct += 10;
          if (pct < 100) { sendUpdateState({ status: 'downloading', version: '9.9.9', percent: pct }); return; }
          clearInterval(t);
          sendUpdateState({ status: 'downloaded', version: '9.9.9', percent: 100 });
        }, 700);
      }, 2000);
    });
  }

  // F11 = echtes Vollbild ohne Fensterrahmen/Titelleiste (win.setFullScreen,
  // nicht die DOM-Fullscreen-API) — muss im Main-Prozess behandelt werden,
  // da nur dieser die BrowserWindow-Fensterdekoration steuern kann.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    }
  });

  // Cast-Fenster (Zweitbildschirm, docs/index.html: apexCastToggle()):
  // window.open() aus dem Renderer erzeugt in Electron bereits ein eigenes,
  // frei verschiebbares/skalierbares BrowserWindow — hier wird das nur
  // explizit abgesichert (volle Fensterdekoration, vollbildfähig, kein
  // Parent-Bezug, der das Verschieben auf einen zweiten Monitor einschränken
  // könnte) und F12 als eigener, NUR für dieses Fenster geltender
  // Vollbild-Shortcut ergänzt (analog zu F11 oben fürs Hauptfenster, aber
  // unabhängig davon, da eigenes BrowserWindow mit eigenem Fokus).
  win.webContents.setWindowOpenHandler((details) => {
    if (details.frameName === 'apexCastWindow') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1920,
          height: 1080,
          frame: true,
          resizable: true,
          movable: true,
          fullscreenable: true,
          autoHideMenuBar: true,
          parent: undefined,
          webPreferences: { contextIsolation: true, nodeIntegration: false }
        }
      };
    }
    return { action: 'allow' };
  });
  win.webContents.on('did-create-window', (childWindow, details) => {
    if (details.frameName !== 'apexCastWindow') return;
    childWindow.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') {
        childWindow.setFullScreen(!childWindow.isFullScreen());
        event.preventDefault();
      }
    });
  });

  // Lokaler Sync-Server fürs iPad im selben WLAN — läuft unabhängig vom
  // GitHub-Pages/Dropbox-Pfad, siehe local-server.js.
  startLocalServer(win).then((info) => {
    var payload = { ip: info.ip, port: info.port, candidates: info.candidates, protocol: info.protocol, certPort: info.certPort, caReinstallNeeded: info.caReinstallNeeded };
    win.webContents.send('apex:server-info', payload);
    win.webContents.once('did-finish-load', () => {
      win.webContents.send('apex:server-info', payload);
    });
  }).catch((err) => {
    console.error('Lokaler Sync-Server konnte nicht gestartet werden:', err);
  });

  return win;
}

app.whenReady().then(() => {
  createWindow();

  // Nach Updates suchen, sobald die App gestartet ist
  if (shouldCheckForUpdates()) {
    markUpdateChecked();
    autoUpdater.checkForUpdatesAndNotify();
  } else {
    logUpdate('Update-Check übersprungen (letzter Check < 1h her)');
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});