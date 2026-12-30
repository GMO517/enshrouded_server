const { app, BrowserWindow, ipcMain, dialog, Tray } = require('electron');
const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

const DIR_FILE = () => path.join(app.getPath('userData'), 'server-dir.txt');
const PATHS_FILE = () => path.join(app.getPath('userData'), 'paths.json');
function loadPaths() { try { return JSON.parse(fs.readFileSync(PATHS_FILE(), 'utf8')); } catch { return {}; } }
function savePaths() { fs.writeFileSync(PATHS_FILE(), JSON.stringify({ server: SERVER_DIR, steamcmd: STEAMCMD_DIR })); }
function loadDir() {
  if (process.env.ENSHROUDED_DIR) return process.env.ENSHROUDED_DIR;
  if (loadPaths().server) return loadPaths().server;
  try { return fs.readFileSync(DIR_FILE(), 'utf8').trim(); } catch { return 'F:/enshrouded_server'; }
}
let SERVER_DIR = 'F:/enshrouded_server', STEAMCMD_DIR = '';
const APP_ID = '2278520'; // Enshrouded Dedicated Server
const EXE = () => path.join(SERVER_DIR, 'enshrouded_server.exe');
const CFG = () => path.join(SERVER_DIR, 'enshrouded_server.json');

let forceClose = false, win, proc = null, state = 'stopped', installing = null;
let cycling = false, quitting = false; // cycling:每日自動重啟並更新進行中
let players = new Map(); // index -> name
let pendingIdx = null;

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }
function setState(s) { state = s; send('state', s); }
function pushPlayers() { send('players', [...players.values()]); }

function handleLine(line) {
  send('log', line);
  let m;
  if (/Switching state from LoadEcsScene to Run/.test(line)) { setState('running'); }
  else if (/Internal Error|Invalid Server Configuration/.test(line)) send('error', line);
  else if ((m = line.match(/Player '(\d+)\(\d+\)' logged in/))) pendingIdx = m[1];
  else if ((m = line.match(/Player '(.+)' logged in with Permissions/)) && pendingIdx !== null) {
    players.set(pendingIdx, m[1]); pendingIdx = null; pushPlayers();
  } else if ((m = line.match(/Player removed\. Player handle: (\d+)\(/))) {
    players.delete(m[1]); pushPlayers();
  }
}

function start() {
  if (proc || installing) return;
  if (!fs.existsSync(EXE())) return send('error', '找不到 ' + EXE() + '(請到「伺服器設定」選擇資料夾)');
  players.clear(); pushPlayers(); setState('starting');
  const failed = e => { proc = null; setState('stopped'); send('error', '無法啟動伺服器:' + e.message + '(遊戲檔可能不完整,請重新更新)'); };
  try { proc = spawn(EXE(), [], { cwd: SERVER_DIR, windowsHide: true }); } catch (e) { return failed(e); } // 執行檔損壞時會直接丟例外
  proc.on('error', failed);
  let buf = '';
  const onData = d => {
    buf += d.toString('utf8');
    const lines = buf.split(/\r?\n/); buf = lines.pop();
    lines.forEach(l => l.trim() && handleLine(l));
  };
  proc.stdout.on('data', onData); proc.stderr.on('data', onData);
  proc.on('exit', () => { proc = null; players.clear(); pushPlayers(); setState('stopped'); });
}

function stop() {
  if (!proc) return;
  setState('stopping');
  const target = proc, pid = proc.pid;
  // 一般 taskkill 對它無效;送 Ctrl+Break 才會觸發正常關閉並存檔(已實測)
  execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(__dirname, 'ctrlc.ps1').replace('app.asar', 'app.asar.unpacked'), '-ProcId', String(pid)], { windowsHide: true }, () => {});
  setTimeout(() => {
    if (proc === target) execFile('taskkill', ['/PID', String(pid), '/F'], () => {}); // 已經重新開服的話就不能再殺
  }, 30000);
}

function createWindow() {
  win = new BrowserWindow({
    width: 980, height: 760, minWidth: 760, minHeight: 560, icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true }
  });
  win.setMenuBarVisibility(false);
  // 伺服器執行中或正在安裝時,關視窗會連帶中斷,先確認以防手滑
  win.on('close', e => {
    if (forceClose || (!proc && !installing && !cycling)) return;
    e.preventDefault();
    send('confirm-close', proc ? 'server' : 'install');
  });
  win.loadFile('index.html');
}

const ND = 1e9 * 60; // 奈秒/分
function validate(c) {
  const errs = [];
  if (!c.name || !String(c.name).trim()) errs.push('伺服器名稱不能空白');
  if (!(c.slotCount >= 1 && c.slotCount <= 16)) errs.push('人數必須是 1~16');
  // 以下兩條是伺服器啟動時實際會報錯的規則(Internal Error 輸出)
  const groups = c.userGroups || [];
  if (!groups.length) errs.push('至少要有一個身分組');
  const names = groups.map(g => String(g.name || '').trim());
  if (names.some(n => !n)) errs.push('身分組名稱不能空白');
  if (new Set(names).size !== names.length) errs.push('身分組名稱不能重複');
  const filled = groups.map(g => g.password || '').filter(Boolean);
  if (new Set(filled).size !== filled.length) errs.push('各群組的密碼不能重複');
  if (groups.length - filled.length > 1) errs.push('最多只能有一個群組不設密碼');
  if ((c.bannedAccounts || []).some(b => !String(b.accountIDHash || '').trim())) errs.push('黑名單項目的帳號雜湊不能空白');
  for (const [k, v] of Object.entries(c.gameSettings || {}))
    if (typeof v === 'number' && !(v >= 0)) errs.push(k + ' 不能是負數');
  return errs;
}
const PERMS = ['canKickBan', 'canAccessInventories', 'canEditWorld', 'canEditBase', 'canExtendBase'];
// 「沒密碼的群組權限不能比有密碼的高」:精確比較方式未知,所以只警告、不擋存檔
function warnings(c) {
  const groups = c.userGroups || [];
  const open = groups.find(g => !g.password);
  if (!open) return [];
  const w = [];
  for (const g of groups.filter(x => x.password)) {
    const extra = PERMS.filter(p => open[p] && !g[p]);
    if (extra.length) w.push('「' + open.name + '」沒有密碼,但權限比有密碼的「' + g.name + '」多,伺服器可能拒絕啟動');
  }
  return w;
}
// ---------- 讀設定檔 ----------
// 把 JSON 語法錯誤換成看得懂的說明。不附原文片段,以免截圖時露出密碼
function jsonHint(text, e) {
  if (!text.trim()) return '檔案是空的。請啟動一次伺服器讓它重新產生設定檔,或從 config-backups 還原';
  if (!/^\s*[{[/]/.test(text)) return '內容不是設定檔,可能被其他文字蓋掉了。請從 config-backups 還原,或到「伺服器設定」按「產生乾淨設定檔」';
  const at = i => '第 ' + text.slice(0, i).split('\n').length + ' 行';
  const esc = /(?:^|[^\\])(?:\\\\)*\\(?!["\\/bfnrtu])/.exec(text);
  if (esc) return at(esc.index + esc[0].length) + '有單獨的反斜線「\\」。路徑請改用正斜線,例如 "./savegame"';
  const bare = text.replace(/"(?:\\.|[^"\\\n])*"/g, s => '"' + '_'.repeat(s.length - 2) + '"'); // 遮掉字串內容再找語法問題
  let m;
  if ((m = /\/\/|\/\*/.exec(bare))) return at(m.index) + '有註解,JSON 不允許註解,請刪除';
  if ((m = /,\s*[}\]]/.exec(bare))) return at(m.index) + '結尾多了一個逗號,請刪除';
  if ((m = /position (\d+)/.exec(e.message))) return at(+m[1]) + '附近有錯,請檢查是否少了逗號、引號或括號';
  return '請檢查是否少了逗號、引號或括號';
}
function readConfig() {
  const file = CFG();
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) {
    if (e.code !== 'ENOENT') throw new Error('無法讀取 ' + file + '(' + (e.code || e.message) + '),請檢查檔案權限或是否被其他程式占用');
    let sub = [];
    try { sub = fs.readdirSync(SERVER_DIR, { withFileTypes: true }).filter(d => d.isDirectory() && fs.existsSync(path.join(SERVER_DIR, d.name, 'enshrouded_server.json'))); } catch {}
    const err = new Error('找不到設定檔:' + file + '\n' + (sub.length
      ? '在子資料夾找到了設定檔,請改選:' + path.join(SERVER_DIR, sub[0].name)
      : '請確認伺服器資料夾是否選對;剛安裝的伺服器要先啟動一次才會產生設定檔'));
    err.code = 'ENOENT';
    throw err;
  }
  if ((buf[0] === 0xFF && buf[1] === 0xFE) || (buf[0] === 0xFE && buf[1] === 0xFF) || buf.subarray(0, 64).includes(0))
    throw new Error('設定檔編碼不對(看起來是 UTF-16)。請用記事本開啟,另存新檔時把編碼選為 UTF-8');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } // 會自動略過 BOM
  catch { throw new Error('設定檔編碼不是 UTF-8。請用記事本開啟,另存新檔時把編碼選為 UTF-8'); }
  let c;
  try { c = JSON.parse(text); } catch (e) { throw new Error('設定檔的 JSON 格式有錯:' + jsonHint(text, e)); }
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('設定檔內容不對:最外層必須是 { }');
  return c;
}
const DEFAULT_GS = {
  playerHealthFactor: 1, playerManaFactor: 1, playerStaminaFactor: 1, playerBodyHeatFactor: 1, playerDivingTimeFactor: 1,
  enableDurability: true, enableStarvingDebuff: false, foodBuffDurationFactor: 1, fromHungerToStarving: 600000000000,
  shroudTimeFactor: 1, tombstoneMode: 'AddBackpackMaterials', enableGliderTurbulences: true, weatherFrequency: 'Normal',
  fishingDifficulty: 'Normal', miningDamageFactor: 1, plantGrowthSpeedFactor: 1, resourceDropStackAmountFactor: 1,
  factoryProductionSpeedFactor: 1, perkUpgradeRecyclingFactor: 0.5, perkCostFactor: 1, experienceCombatFactor: 1,
  experienceMiningFactor: 1, experienceExplorationQuestsFactor: 1, randomSpawnerAmount: 'Normal', aggroPoolAmount: 'Normal',
  enemyDamageFactor: 1, enemyHealthFactor: 1, enemyStaminaFactor: 1, enemyPerceptionRangeFactor: 1, bossDamageFactor: 1,
  bossHealthFactor: 1, threatBonus: 1, pacifyAllEnemies: false, tamingStartleRepercussion: 'LoseSomeProgress',
  dayTimeDuration: 1800000000000, nightTimeDuration: 720000000000, curseModifier: 'Normal', flameLevelFogRemoval: 11
};
const randomPw = () => require('crypto').randomBytes(9).toString('base64url');
// 補上介面需要、但檔案裡沒有的欄位,回傳補了什麼。只改記憶體,使用者按儲存才會寫入檔案
function fillMissing(c) {
  const notes = [];
  if (typeof c.name !== 'string') { c.name = 'Enshrouded Server'; notes.push('伺服器名稱'); }
  if (c.slotCount === undefined) { c.slotCount = 16; notes.push('最大人數'); }
  if (!c.gameSettingsPreset) { c.gameSettingsPreset = 'Default'; notes.push('難度預設'); }
  if (!c.gameSettings || typeof c.gameSettings !== 'object' || Array.isArray(c.gameSettings)) { c.gameSettings = { ...DEFAULT_GS }; notes.push('遊戲設定(gameSettings)'); }
  if (!Array.isArray(c.userGroups)) {
    const old = typeof c.password === 'string' && c.password; // 舊版只有一個伺服器密碼,轉成 Friend 身分組
    const g = (name, password, admin) => ({ name, password, canKickBan: admin, canAccessInventories: true, canEditWorld: true, canEditBase: true, canExtendBase: admin, reservedSlots: 0 });
    c.userGroups = [g('Admin', randomPw(), true), g('Friend', old || randomPw(), false)];
    delete c.password; // 留著的話,伺服器可能再建一個相同密碼的群組
    notes.push(old ? '身分組(舊密碼已轉給 Friend,Admin 為隨機密碼)' : '身分組(Admin、Friend,皆為隨機密碼)');
  }
  if (!Array.isArray(c.bannedAccounts)) c.bannedAccounts = [];
  return notes;
}
let loadedMtime = 0; // 載入時檔案的修改時間,存檔前比對以偵測外部修改
const mtimeOf = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
ipcMain.handle('get-config', () => {
  try {
    const mtime = mtimeOf(CFG()), config = readConfig(), filled = fillMissing(config);
    loadedMtime = mtime;
    return { ok: true, dir: SERVER_DIR, config, filled, running: !!proc };
  } catch (e) { return { ok: false, dir: SERVER_DIR, error: '讀取設定檔失敗:' + e.message }; }
});
function backup(file) {
  const dir = path.join(SERVER_DIR, 'config-backups');
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  fs.copyFileSync(file, path.join(dir, 'enshrouded_server-' + ts + '.json'));
  fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().reverse().slice(20)
    .forEach(f => fs.unlinkSync(path.join(dir, f)));
}
// 備份舊檔後寫入設定檔
function writeConfig(c) {
  const file = CFG(), tmp = file + '.tmp';
  try {
    if (fs.existsSync(file)) backup(file);
    fs.writeFileSync(tmp, JSON.stringify(c, null, '	'), { encoding: 'utf8' }); // UTF-8 無 BOM
    JSON.parse(fs.readFileSync(tmp, 'utf8')); // 重新解析驗證
    fs.renameSync(tmp, file); // 先寫暫存檔再改名,原檔不會寫到一半
    loadedMtime = mtimeOf(file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}
// 產生乾淨的設定檔。舊檔讀得到就沿用存檔資料夾,否則伺服器會找不到原本的世界而另開新的
ipcMain.handle('reset-config', () => {
  if (busy()) return busy();
  let old = {};
  try { old = readConfig(); } catch {}
  const c = {
    name: 'Enshrouded Server', saveDirectory: typeof old.saveDirectory === 'string' && old.saveDirectory.trim() ? old.saveDirectory : './savegame',
    logDirectory: './logs', ip: '0.0.0.0', queryPort: 15637, slotCount: 16, tags: [],
    voiceChatMode: 'Proximity', enableVoiceChat: false, enableTextChat: false
  };
  fillMissing(c);
  try { writeConfig(c); return { ok: true, saveDirectory: c.saveDirectory }; }
  catch (e) { return { ok: false, error: '產生失敗,原設定檔未變動:' + e.message }; }
});
ipcMain.handle('save-config', (_e, { config: c, force }) => {
  if (proc) return { ok: false, errors: ['伺服器執行中不能存設定(關閉時會被覆蓋),請先關閉伺服器'] };
  const errs = validate(c);
  if (errs.length) return { ok: false, errors: errs };
  if (!force && mtimeOf(CFG()) !== loadedMtime) return { ok: false, conflict: true };
  try {
    writeConfig(c);
    return { ok: true, warnings: warnings(c) };
  } catch (e) {
    return { ok: false, errors: ['儲存失敗,原設定檔未變動:' + e.message] };
  }
});
// 目前版本:遊戲版本來自伺服器啟動時寫的記錄檔,Steam build 與更新時間來自安裝記錄(appmanifest)
function serverVersion() {
  const v = { game: '', build: '', updated: 0, stale: false };
  try {
    const t = fs.readFileSync(path.join(SERVER_DIR, 'steamapps', 'appmanifest_' + APP_ID + '.acf'), 'utf8');
    v.build = (/"buildid"\s+"(\d+)"/i.exec(t) || [])[1] || '';
    v.updated = Number((/"LastUpdated"\s+"(\d+)"/i.exec(t) || [])[1] || 0) * 1000;
  } catch {}
  let fd;
  try {
    let dir = './logs';
    try { const c = readConfig(); if (typeof c.logDirectory === 'string' && c.logDirectory.trim()) dir = c.logDirectory; } catch {}
    fd = fs.openSync(path.resolve(SERVER_DIR, dir, 'enshrouded_server.log'), 'r');
    const buf = Buffer.alloc(262144), n = fs.readSync(fd, buf, 0, buf.length, 0); // 版本寫在開頭附近,不必讀完整個記錄
    v.game = (/Game Version \(SVN\):\s*(\d+)/i.exec(buf.toString('utf8', 0, n)) || [])[1] || '';
    v.stale = !!v.game && v.updated > fs.fstatSync(fd).mtimeMs; // 記錄比更新還舊:是更新前的版本
  } catch {} finally { if (fd !== undefined) fs.closeSync(fd); }
  return v;
}
ipcMain.handle('get-paths', () => ({ version: serverVersion(), server: SERVER_DIR, steamcmd: STEAMCMD_DIR, installed: fs.existsSync(EXE()), installing: !!installing }));
async function pick(title) {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title });
  return r.canceled ? null : r.filePaths[0];
}
ipcMain.handle('choose-dir', async () => {
  if (proc || installing || cycling) return { ok: false };
  const d = await pick('選擇遊戲伺服器要放的資料夾');
  if (!d) return { ok: false };
  SERVER_DIR = d; savePaths();
  return { ok: true };
});
ipcMain.handle('choose-steamcmd', async () => {
  if (installing) return { ok: false };
  const d = await pick('選擇 SteamCMD 所在的資料夾');
  if (!d) return { ok: false };
  if (!fs.existsSync(path.join(d, 'steamcmd.exe'))) return { ok: false, error: '該資料夾內沒有 steamcmd.exe' };
  STEAMCMD_DIR = d; savePaths();
  return { ok: true };
});
// 安裝與更新用同一條指令:app_update 會補齊缺的檔案、更新到最新版,不動存檔與設定檔
const steamcmdExe = () => STEAMCMD_DIR && fs.existsSync(path.join(STEAMCMD_DIR, 'steamcmd.exe')) ? path.join(STEAMCMD_DIR, 'steamcmd.exe') : '';
// 執行 SteamCMD,結束後回傳代碼(0 = 成功,-1 = 無法執行)
const runUpdate = (onLine = () => {}) => new Promise(res => {
  let p;
  try { // 資料夾建不起來或 steamcmd.exe 損壞時會直接丟例外,當成更新失敗處理
    fs.mkdirSync(SERVER_DIR, { recursive: true });
    p = installing = spawn(steamcmdExe(), ['+force_install_dir', SERVER_DIR, '+login', 'anonymous', '+app_update', APP_ID, 'validate', '+quit'], { cwd: STEAMCMD_DIR, windowsHide: true });
  } catch (e) { send('log', '無法安裝或更新:' + e.message); return res(-1); }
  send('installing', true);
  const onData = d => d.toString('utf8').split(/[\r\n]+/).filter(l => l.trim()).forEach(l => { send('log', l); onLine(l); });
  p.stdout.on('data', onData); p.stderr.on('data', onData);
  const done = (code, text) => { if (installing !== p) return; installing = null; send('log', text); send('installing', false); res(code); };
  p.on('error', e => done(-1, '無法執行 SteamCMD:' + e.message));
  p.on('exit', code => done(code === null ? -1 : code, 'SteamCMD 結束,代碼 ' + code + (code === 0 ? '(完成)' : '(失敗;第一次執行常會先自我更新,可再按一次)')));
});
ipcMain.handle('install-server', () => {
  if (proc || installing || cycling) return { ok: false, error: '伺服器執行中或正在安裝' };
  if (!steamcmdExe()) return { ok: false, error: '請先選擇 SteamCMD 資料夾' };
  runUpdate();
  return { ok: true };
});

// ---------- 每日自動重啟並更新 ----------
const SCHED_FILE = () => path.join(app.getPath('userData'), 'schedule.json');
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
let sched = { enabled: false, time: '05:00', last: '', notice: null }, nextAt = 0; // notice:{ text, start },留到使用者按掉
let phase = '', stall = null, stallStart = false, answerStall = () => {}; // stall:{ since, until },更新卡住、等使用者選擇
function nextRun(time, from) {
  const [h, m] = time.split(':').map(Number), d = new Date(from);
  d.setHours(h, m, 0, 0);
  if (d <= from) d.setDate(d.getDate() + 1);
  return +d;
}
const schedInfo = () => ({ ...sched, next: sched.enabled ? nextAt : 0, cycling, phase, stall, stallStart, steamcmd: !!steamcmdExe() });
const pushSched = () => send('schedule', schedInfo());
function saveSched() {
  try { fs.writeFileSync(SCHED_FILE(), JSON.stringify(sched)); } catch (e) { send('log', '無法儲存排程:' + e.message); }
  send('schedule', schedInfo());
}
function schedResult(text) {
  sched.last = new Date().toLocaleString('zh-TW', { hour12: false }) + ' ' + text;
  send('log', '[自動重啟] ' + text);
  saveSched();
}
async function waitFor(ok, ms) {
  for (const end = Date.now() + ms; !ok(); await new Promise(r => setTimeout(r, 250))) if (Date.now() > end) return false;
  return true;
}
// 提醒使用者:系統通知 + 視窗浮上來並閃爍(不搶鍵盤焦點)
// 用系統匣氣泡而不用 Notification:後者需要開始選單捷徑,免安裝版沒有
let tray = null;
function clearAlert() { if (tray) { tray.destroy(); tray = null; } if (win && !win.isDestroyed()) win.flashFrame(false); }
function alertUser(title, content) {
  if (quitting || !win || win.isDestroyed()) return;
  clearAlert();
  const open = () => { if (win.isMinimized()) win.restore(); win.show(); win.focus(); };
  try {
    tray = new Tray(path.join(__dirname, 'build', 'icon.png'));
    tray.on('click', open); tray.on('balloon-click', open);
    tray.displayBalloon({ title, content, iconType: 'warning' });
  } catch (e) { send('log', '無法顯示系統通知:' + e.message); }
  if (win.isMinimized()) win.restore();
  win.showInactive(); win.moveTop(); win.flashFrame(true);
}
const STALL_MS = 600000, ANSWER_MS = 300000, IO_MS = 60000, IO_MIN = 1048576;
// 行程累計讀寫量。下載與驗證都會讀寫磁碟,但輸出文字可能很久才出現一次,不能只看文字
const readIo = pid => new Promise(res => execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command',
  `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; [string]($p.ReadTransferCount+$p.WriteTransferCount)`],
  { windowsHide: true, timeout: 30000 }, (e, out) => res(e ? 0 : Number(out) || 0)));
// 更新並監看是否卡住。回傳 0 = 成功、'skip' = 使用者跳過、'timeout' = 卡住沒人回應、其他 = SteamCMD 失敗代碼
async function cycleUpdate() {
  for (let retried = false; ;) {
    let action = '', progressAt = Date.now(), ioAt = 0, ioBase = 0;
    const seen = new Set();
    const progress = () => { progressAt = Date.now(); };
    const abort = a => { action = a; stall = null; clearAlert(); pushSched(); if (installing) installing.kill(); };
    answerStall = a => {
      if (!stall) return;
      if (a === 'wait') { progress(); stall = null; clearAlert(); pushSched(); }
      else if (a === 'skip' || a === 'retry') abort(a);
    };
    const timer = setInterval(() => {
      const now = Date.now(), p = installing;
      if (!p || action) return;
      if (now - ioAt >= IO_MS) {
        ioAt = now;
        readIo(p.pid).then(n => { if (n - ioBase >= IO_MIN) { ioBase = n; progress(); } });
      }
      if (stall) {
        if (progressAt > stall.since) { stall = null; clearAlert(); pushSched(); } // 自己恢復了
        else if (now > stall.until) abort('timeout');
      } else if (now - progressAt > STALL_MS) {
        stall = { since: now, until: now + ANSWER_MS };
        pushSched();
        alertUser('伺服器更新好像卡住了', '已經 10 分鐘沒有進展,伺服器目前是關閉的。5 分鐘內沒有選擇,會自動中止更新。');
      }
    }, 1000);
    const code = await runUpdate(l => {
      if (!seen.has(l)) { seen.add(l); progress(); } // 一直重複同一行不算進展
      const m = /progress:\s*(\d+)/.exec(l), t = '更新中' + (m ? ' ' + m[1] + '%' : '…');
      if (m && t !== phase) { phase = t; pushSched(); }
    });
    clearInterval(timer); stall = null; clearAlert();
    if (!code || quitting) return code;
    if (action === 'retry') { retried = false; continue; }
    if (action) return action;
    if (retried) return code;
    retried = true; // SteamCMD 自我更新後常要再跑一次
  }
}
// 關服 → 更新 → 開服。原本沒在執行就只更新;更新失敗仍會嘗試開服,不讓伺服器一直停著
async function runCycle(forceStart = false) {
  if (cycling) return;
  if (installing) return schedResult('略過:正在手動安裝或更新');
  cycling = true;
  const wasRunning = forceStart || (!!proc && state !== 'stopping'), msg = [];
  stallStart = wasRunning;
  const setPhase = p => { phase = p; pushSched(); };
  let result, notice = '';
  send('log', '[自動重啟] 開始'); setPhase('關服中…');
  try {
    if (proc) {
      if (state !== 'stopping') stop();
      if (!await waitFor(() => !proc, 90000)) { result = notice = '失敗:伺服器無法關閉,沒有更新'; return; }
    }
    if (quitting) return;
    let code = 0;
    if (!steamcmdExe()) msg.push('沒有更新(未選擇 SteamCMD 資料夾)');
    else {
      setPhase('更新中…');
      code = await cycleUpdate();
      msg.push(!code ? '更新完成' : code === 'skip' ? '已跳過更新' : code === 'timeout' ? '更新卡住,已自動中止' : '更新失敗(代碼 ' + code + ')');
    }
    if (quitting) return;
    let up = true;
    if (!wasRunning) msg.push('伺服器原本沒有執行,所以沒有開服');
    else {
      setPhase('開服中…');
      start();
      await waitFor(() => state === 'running' || !proc, 600000);
      up = state === 'running';
      msg.push(up ? (code ? '已用現有檔案重新開服' : '已重新開服') : proc ? '已啟動伺服器,但 10 分鐘內沒有進入執行狀態' : '開服失敗,請查看記錄');
    }
    result = msg.join(',');
    if (!up) notice = result + (code ? '。遊戲檔可能不完整,重新更新可以修復。' : '。');
    else if (code && code !== 'skip') notice = result + '。伺服器可能還是舊版本。';
  } catch (e) { result = notice = '失敗:' + e.message; }
  finally {
    cycling = false; phase = '';
    if (result) {
      sched.notice = notice && !quitting ? { text: notice, start: wasRunning } : null;
      schedResult(result);
      if (sched.notice) alertUser('自動重啟並更新沒有順利完成', notice);
    } else pushSched();
  }
}
function schedTick() {
  const now = Date.now();
  if (!sched.enabled || now < nextAt) return;
  const late = now - nextAt;
  nextAt = nextRun(sched.time, new Date(now));
  if (late > 600000) schedResult('略過:排定時間電腦在睡眠或沒有回應'); // 不在醒來後的任意時間突然重啟
  else runCycle();
}
function loadSched() {
  try {
    const s = JSON.parse(fs.readFileSync(SCHED_FILE(), 'utf8'));
    if (TIME_RE.test(s.time)) sched = { enabled: s.enabled === true, time: s.time.slice(0, 2) + ':00', last: String(s.last || ''), notice: s.notice && typeof s.notice.text === 'string' ? { text: s.notice.text, start: s.notice.start === true } : null }; // 介面只能選整點,舊版存的分鐘歸零
  } catch {}
  nextAt = nextRun(sched.time, new Date());
  setInterval(schedTick, 5000);
}
ipcMain.handle('get-schedule', schedInfo);
ipcMain.handle('set-schedule', (_e, s) => {
  if (!TIME_RE.test(s.time)) return { error: '時間格式不正確' };
  sched.enabled = !!s.enabled; sched.time = s.time;
  nextAt = nextRun(sched.time, new Date());
  saveSched();
  return schedInfo();
});

ipcMain.on('stall-answer', (_e, a) => answerStall(a));
ipcMain.on('notice-answer', (_e, a) => {
  const n = sched.notice;
  if (!n || cycling) return;
  sched.notice = null; clearAlert(); saveSched();
  if (a === 'retry') runCycle(n.start);
});

// ---------- 地圖備份 ----------
// 存檔位置以設定檔的 saveDirectory 為準(代管商常用別的資料夾);沒有設定檔時用官方預設值。
// 設定檔讀不了就丟出錯誤,不猜位置,以免備份或還原到錯的世界
function saveDir() {
  let c = {};
  try { c = readConfig(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const dir = path.resolve(SERVER_DIR, typeof c.saveDirectory === 'string' && c.saveDirectory.trim() ? c.saveDirectory : './savegame');
  // 還原會清空這個資料夾,所以它不能包含伺服器或備份,也不能在備份裡面
  const inside = (child, parent) => { const r = path.relative(parent, child); return !r || (r.split(path.sep)[0] !== '..' && !path.isAbsolute(r)); };
  if (inside(path.resolve(SERVER_DIR), dir) || inside(path.resolve(BAK()), dir) || inside(dir, path.resolve(BAK())))
    throw new Error('設定檔的 saveDirectory 指向 ' + dir + ',不能當作存檔資料夾,請改成獨立的資料夾,例如 "./savegame"');
  return dir;
}
const BAK = () => path.join(SERVER_DIR, 'world-backups');
const bakPath = n => path.join(BAK(), path.basename(n)); // basename 防止路徑跳脫
const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()); };
function dirSize(d) { return fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? dirSize(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0); }
const busy = () => proc || installing || cycling ? { ok: false, error: '伺服器執行中或正在安裝,請先關閉' } : null;
ipcMain.handle('backup-list', () => {
  try {
    return { ok: true, items: fs.readdirSync(BAK(), { withFileTypes: true }).filter(e => e.isDirectory())
      .map(e => { const p = path.join(BAK(), e.name); return { name: e.name, time: fs.statSync(p).mtimeMs, size: dirSize(p) }; })
      .sort((a, b) => b.time - a.time) };
  } catch { return { ok: true, items: [] }; }
});
ipcMain.handle('save-dir', () => { try { return { ok: true, dir: saveDir() }; } catch (e) { return { ok: false, error: e.message }; } });
ipcMain.handle('backup-create', () => {
  if (busy()) return busy();
  try {
    const save = saveDir();
    if (!fs.existsSync(save)) return { ok: false, error: '找不到存檔資料夾:' + save + '(位置由設定檔的 saveDirectory 決定)' };
    fs.cpSync(save, path.join(BAK(), stamp()), { recursive: true });
    return { ok: true };
  } catch (e) { return { ok: false, error: '備份失敗:' + e.message }; }
});
ipcMain.handle('backup-restore', (_e, name) => {
  if (busy()) return busy();
  const src = bakPath(name);
  if (!fs.existsSync(src)) return { ok: false, error: '找不到這份備份' };
  try {
    const save = saveDir();
    if (fs.existsSync(save)) fs.cpSync(save, path.join(BAK(), stamp() + '-還原前自動備份'), { recursive: true }); // 還原會蓋掉現有存檔,先留一份
    fs.rmSync(save, { recursive: true, force: true });
    fs.cpSync(src, save, { recursive: true });
    return { ok: true };
  } catch (e) { return { ok: false, error: '還原失敗:' + e.message }; }
});
ipcMain.handle('backup-delete', (_e, name) => {
  try { fs.rmSync(bakPath(name), { recursive: true }); return { ok: true }; }
  catch (e) { return { ok: false, error: '刪除失敗:' + e.message }; }
});
// ---------- 連線資訊與防火牆 ----------
const RULE = 'EnshroudedServerTool'; // 不含空白,傳給 netsh 時不必處理引號
function queryPort() {
  try { return readConfig().queryPort || 15637; } catch { return 15637; }
}
// 執行 PowerShell 並取回一個物件。用 base64 傳回,避免中文因主控台編碼變成亂碼
const psJson = script => new Promise(res => execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command',
  `$ErrorActionPreference='Stop'; $o=try{ ${script} }catch{ $x=$_.Exception; while($x.InnerException){$x=$x.InnerException}; @{error=$x.Message;code=$x.NativeErrorCode} }; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json $o -Compress)))`],
  { windowsHide: true }, (e, out) => {
    try { res(JSON.parse(Buffer.from(out.trim(), 'base64').toString('utf8'))); } catch { res({ error: e ? e.message.split('\n').pop() : '沒有回應' }); }
  }));
// 逐一檢查目前使用中的網路類型(網域/私人/公用)。用 COM 讀規則不到一秒;Get-NetFirewall* 規則多時要將近一分鐘。
// 封鎖規則優先於允許規則;限定其他程式、服務或商店 App 的規則對伺服器無效,不算(商店 App 的規則常沒有 LocalAppPackageId,但一定有 LocalUserOwner)
const FW_CHECK = `
  $port=[int]'__PORT__'; $exe='__EXE__'; $fw=New-Object -ComObject HNetCfg.FwPolicy2;
  function Test-Any($r){ (!$r.RemoteAddresses -or $r.RemoteAddresses -eq '*') -and (!$r.LocalAddresses -or $r.LocalAddresses -eq '*') -and (!$r.InterfaceTypes -or $r.InterfaceTypes -eq 'All') };
  function Test-Port($s){ if(!$s -or $s -eq '*'){return $true}; foreach($x in $s -split ','){ $a=$x.Trim() -split '-'; if($a[0] -match '^[0-9]+$' -and $port -ge [int]$a[0] -and $port -le [int]$a[-1]){return $true} }; $false };
  $rules=@($fw.Rules|Where-Object{ $_.Enabled -and $_.Direction -eq 1 -and $_.Protocol -in 17,256 -and !$_.ServiceName -and !$_.LocalAppPackageId -and !$_.LocalUserOwner -and (!$_.RemotePorts -or $_.RemotePorts -eq '*') -and (!$_.ApplicationName -or [Environment]::ExpandEnvironmentVariables($_.ApplicationName).Replace('/','\\') -eq $exe) -and (Test-Port $_.LocalPorts) });
  $names=@{1='網域';2='私人';4='公用'}; $open=@(); $closed=@(); $blocked=@(); $limited=$false; $by=@();
  foreach($p in 1,2,4){ if(!($fw.CurrentProfileTypes -band $p)){continue};
    if(!$fw.FirewallEnabled($p)){$open+=$names[$p];continue};
    if($fw.BlockAllInboundTraffic($p)){$blocked+=$names[$p];$by+='封鎖所有連入連線';continue};
    $r=@($rules|Where-Object{$_.Profiles -band $p});
    $b=@($r|Where-Object{$_.Action -eq 0 -and (Test-Any $_)}); if($b.Count){$blocked+=$names[$p];$by+=$b|ForEach-Object{$_.Name};continue};
    $a=@($r|Where-Object{$_.Action -eq 1}); if($a.Count -or $fw.DefaultInboundAction($p) -eq 1){$open+=$names[$p]}else{$closed+=$names[$p]};
    if($a.Count -and !@($a|Where-Object{Test-Any $_}).Count){$limited=$true} };
  $other=@(try{Get-CimInstance -Namespace root/SecurityCenter2 -ClassName FirewallProduct|ForEach-Object{$_.displayName}}catch{});
  @{port=$port;open=$open;closed=$closed;blocked=$blocked;by=@($by|Select-Object -Unique);limited=$limited;other=$other}`;
const checkFw = () => psJson(FW_CHECK.replace('__PORT__', Number(queryPort()) || 0).replace('__EXE__', () => path.resolve(EXE()).replace(/['‘’‚‛]/g, '$&$&')));
// 遊戲內「搜尋 IPv4」可用的位址:本機、區網、Radmin 等虛擬網路(公網 IP 實測搜不到,所以不列)
ipcMain.handle('get-net', () => {
  const port = queryPort(), list = [{ label: '本機', addr: '127.0.0.1:' + port }];
  for (const [name, ifs] of Object.entries(require('os').networkInterfaces()))
    for (const i of ifs) if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
      list.push({ label: /radmin/i.test(name) ? 'Radmin VPN' : /tailscale/i.test(name) ? 'Tailscale' : '區網', addr: i.address + ':' + port });
  return list;
});
ipcMain.handle('check-firewall', checkFw);
// 建立規則需要系統管理員權限,會跳出 UAC 視窗。直接提權執行 netsh,失敗時把原因傳回介面
ipcMain.handle('add-firewall', async () => {
  const port = Number(queryPort());
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: '設定檔的 queryPort 不是有效的連接埠' };
  const args = 'advfirewall firewall add rule name=' + RULE + ' dir=in action=allow protocol=UDP localport=' + port + ' profile=any';
  const manual = '可以用系統管理員身分開啟命令提示字元,手動執行:\nnetsh ' + args;
  const r = await psJson(`$p=Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\netsh.exe') -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '${args}'; @{exit=$p.ExitCode}`);
  if (r.code === 1223) return { error: '已取消系統管理員授權,沒有建立規則' };
  if (r.error) return { error: '無法建立規則:' + r.error + '\n' + manual };
  if (r.exit) return { error: 'netsh 建立規則失敗(代碼 ' + r.exit + ')。' + manual };
  return checkFw();
});

ipcMain.on('force-close', () => { forceClose = true; win.close(); });
ipcMain.on('start', () => { if (!cycling) start(); }); // 自動重啟進行中會自己開服
ipcMain.on('stop', stop);
ipcMain.handle('get-state', () => ({ state, players: [...players.values()] }));

app.whenReady().then(() => {
  SERVER_DIR = loadDir(); STEAMCMD_DIR = loadPaths().steamcmd || '';
  loadSched();
  createWindow();
  if (process.argv.includes('--autostart')) win.webContents.once('did-finish-load', start);
});
app.on('before-quit', () => { quitting = true; clearAlert(); if (installing) installing.kill(); });
app.on('before-quit', e => { if (proc) { e.preventDefault(); stop(); proc.once('exit', () => app.quit()); } });
app.on('window-all-closed', () => app.quit());
