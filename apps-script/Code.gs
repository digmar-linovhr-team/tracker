/**
 * Project Tracker — backend Google Apps Script
 * Spreadsheet: "KPI dan Tracker"
 *
 * Cara pasang: lihat README.md (bagian "1. Pasang backend di Google Sheets").
 * Ringkasnya: Extensions > Apps Script > tempel file ini > jalankan setup dari
 * menu "Project Tracker" di spreadsheet > Deploy sebagai Web app.
 */

// ===================== Konfigurasi =====================
var CFG = {
  USERS_SHEET: 'Users',
  MAIN_SHEET: 'Main Project',
  LOG_SHEET: 'Activity Log',
  BRIEF_SHEET: 'Briefs',
  SCHED_SHEET: 'Jadwal', SREQ_SHEET: 'Pengajuan Jadwal', HOLIDAY_SHEET: 'Libur', LEAVE_SHEET: 'Cuti', COMMENT_SHEET: 'Komentar',
  BACKLINK_SHEET: 'Backlink',   // salinan malam koleksi backlinks (Firebase)
  // --- Firebase (migrasi dari Google Sheets) ---
  FB_PROJECT: 'linovhr-tracker',
  FB_API_KEY: 'AIzaSyCZsmvY7DAFhSWYYkI5qDXHlAYO3eNCips',
  FB_EMAIL_DOMAIN: 'linovhr-tracker.firebaseapp.com',   // email sintetis akun login: <username>@domain
  FS_BASE: 'https://firestore.googleapis.com/v1',
  AUTH_BASE: 'https://identitytoolkit.googleapis.com',
  REPORT_TO: 'digmar@linovhr.com',   // penerima laporan mingguan (Senin) & bulanan (tanggal 1)
  DAILY_HOUR: 6,                     // jam tugas harian otomatis: task berulang & laporan
  BRIEF_FOLDER: 'Brief Artikel',   // folder Google Drive untuk ekspor brief ke Google Doc
  TOKEN_DAYS: 14,
  HASH_ROUNDS: 300,
  MAX_LOGIN_FAIL: 5,
  LOCK_MINUTES: 15,
  // --- Notifikasi (aktif setelah menu "2. Aktifkan Calendar & email") ---
  CAL_NAME: 'Project Tracker',
  SEND_INVITES: false,      // true = kirim email undangan Calendar setiap event dibuat/diubah
  START_EVENT_MIN: 30,      // durasi blok event "mulai" di Calendar
  DUE_EVENT_MIN: 30,        // durasi blok event "deadline" (berakhir tepat di jam deadline)
  EMAIL_DUE_HOURS: 24,      // email pengingat dikirim saat deadline tinggal ≤ 24 jam
  DIGEST_HOUR: 7            // jam ringkasan pagi (Senin–Jumat)
};

var TASK_HEADERS = ['Code', 'Task', 'Start Date', 'End Date', 'Status',
  'Start Time', 'End Time', 'Priority', 'Task ID', 'Started At', 'Done At', 'Notes',
  'Cal Start ID', 'Cal Due ID', 'Cal Sync', 'Reminded', 'Review At', 'Result', 'Result Note',
  'Type', 'Stage', 'Live URL', 'AI Check URL', 'Stage Log', 'Repeat', 'Repeat Of', 'Output Kind', 'Industry'];
var USER_HEADERS = ['Username', 'Name', 'Role', 'Sheet Name', 'Password Hash',
  'Salt', 'Must Change', 'Active', 'Created At', 'Email', 'Position',
  'Reports To', 'Division', 'Skills', 'Joined', 'Org Only', 'WFO Exempt', 'Onboard'];
var MAIN_HEADERS = ['Code', 'Project', 'PIC', 'Start', 'End', 'Priority', 'Status'];
var LOG_HEADERS = ['Timestamp', 'User', 'Action', 'Task ID', 'Detail'];
var BACKLINK_HEADERS = ['ID', 'Status', 'Tanggal Tayang', 'Brand', 'Jenis', 'Domain', 'URL Sumber', 'URL Tujuan', 'Anchor', 'DR', 'Link', 'Cara Dapat', 'PIC', 'Catatan',
  'Created By', 'Created At', 'Updated At', 'Updated By'];
var BRIEF_HEADERS = ['Brief ID', 'Task ID', 'Owner', 'Created By', 'Type', 'Status', 'Keyword', 'Title',
  'Data', 'Doc URL', 'Created At', 'Updated At', 'Updated By', 'Status At'];

// Cache sederhana per eksekusi: tab Users & peta kolom cukup dibaca sekali per permintaan.
var MEMO_ = { users: null, cols: {} };
function resetMemo_() { MEMO_ = { users: null, cols: {} }; }
function invalidateUsers_() {
  MEMO_.users = null; delete MEMO_.cols[CFG.USERS_SHEET];
  try { CacheService.getScriptCache().remove(USERS_CACHE_KEY); } catch (e) { /* abaikan */ }
}
var USERS_CACHE_KEY = 'users_v1';   // tab Users di-cache 60 detik: tiap permintaan tidak perlu membaca sheet lagi

var STATUSES = ['Backlog', 'On-Progress', 'Review', 'Hold', 'Done', 'Recurring'];
var PRIORITIES = ['High', 'Medium', 'Low'];

// ===================== Menu & setup =====================
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Project Tracker')
    .addItem('1. Setup / perbarui struktur', 'setup')
    .addItem('2. Aktifkan Calendar & email pengingat', 'installNotifications')
    .addSeparator()
    .addItem('Sinkronkan Calendar sekarang', 'runReminders')
    .addItem('Matikan Calendar & email pengingat', 'disableNotifications')
    .addItem('Reset password pengguna…', 'menuResetPassword')
    .addSeparator()
    .addItem('Aktifkan push deadline (Firebase)', 'installPushDeadlines')
    .addItem('Pindahkan otomatisasi ke Firebase (peralihan)', 'fbCutover')
    .addItem('Kembalikan otomatisasi ke Sheets (mundur)', 'fbRollback')
    .addItem('Salin data Firebase ke Sheets sekarang', 'runNightlyBackup')
    .addItem('Salin data ke Firebase (migrasi)', 'migrateToFirestore')
    .addItem('Salin ulang dari nol ke Firebase (peralihan)', 'migrateFresh')
    .addToUi();
}

/**
 * Menyiapkan struktur tanpa menghapus data:
 * - menambah kolom baru (Start Time, End Time, Priority, Task ID, Started At, Done At, Notes)
 *   di akhir setiap tab orang
 * - membuat tab Users & Activity Log
 * - membuat akun untuk setiap tab orang + akun admin, dengan password sementara
 */
function setup() {
  resetMemo_();
  var ss = SpreadsheetApp.getActive();
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SECRET')) {
    props.setProperty('SECRET', Utilities.getUuid() + Utilities.getUuid());
  }

  var users = getOrCreateSheet_(CFG.USERS_SHEET, USER_HEADERS);
  ensureHeaders_(users, USER_HEADERS);
  ensureHeaders_(getOrCreateSheet_(CFG.LOG_SHEET, LOG_HEADERS), LOG_HEADERS);
  ensureHeaders_(getOrCreateSheet_(CFG.MAIN_SHEET, MAIN_HEADERS), MAIN_HEADERS);
  ensureHeaders_(getOrCreateSheet_(CFG.BRIEF_SHEET, BRIEF_HEADERS), BRIEF_HEADERS);

  var existing = {};
  readUsers_().forEach(function (u) { existing[u.username] = u; });
  var created = [];

  var system = [CFG.USERS_SHEET, CFG.MAIN_SHEET, CFG.LOG_SHEET, CFG.BRIEF_SHEET, CFG.SCHED_SHEET, CFG.SREQ_SHEET, CFG.HOLIDAY_SHEET, CFG.LEAVE_SHEET, CFG.COMMENT_SHEET];
  var seenIds = {}, fixedVal = [];
  ss.getSheets().forEach(function (sh) {
    var name = sh.getName();
    if (system.indexOf(name) >= 0 || name.charAt(0) === '_' || /^\(arsip\)/i.test(name)) return;
    ensureHeaders_(sh, TASK_HEADERS);
    assignMissingIds_(sh, seenIds);
    try { if (fixStatusValidation_(sh)) fixedVal.push(name); } catch (e) { Logger.log('validasi ' + name + ': ' + e); }
    var uname = slug_(name);
    var taken = readUsers_().some(function (u) { return u.sheetName === name; });
    if (!existing[uname] && !taken) {
      var pw = tempPassword_();
      appendUser_(uname, name, 'member', name, pw);
      created.push([uname, name, 'member', pw]);
    }
  });

  ensureSyncTrigger_();

  if (!existing['admin']) {
    var apw = tempPassword_();
    appendUser_('admin', 'Administrator', 'admin', '', apw);
    created.push(['admin', 'Administrator', 'admin', apw]);
  }

  var html = '<div style="font-family:Arial;font-size:13px">' +
    '<p>Struktur sudah siap.</p>' +
    '<p><b>Pemasangan pertama:</b> Deploy &gt; New deployment &gt; Web app (Execute as: <b>Me</b>, Who has access: <b>Anyone</b>), lalu salin URL-nya ke aplikasi.</p>' +
    '<p><b>Memperbarui Code.gs:</b> Deploy &gt; Manage deployments &gt; ✏️ &gt; Version: <b>New version</b> &gt; Deploy. Jangan buat New deployment — URL aplikasi akan berganti.</p>';
  if (created.length) {
    html += '<p><b>Akun baru (password sementara, wajib diganti saat login pertama).</b><br>' +
      'Salin sekarang — password tidak ditampilkan lagi.</p>' +
      '<table border="1" cellpadding="5" style="border-collapse:collapse">' +
      '<tr><th>Username</th><th>Nama</th><th>Role</th><th>Password sementara</th></tr>';
    created.forEach(function (r) {
      html += '<tr><td>' + esc_(r[0]) + '</td><td>' + esc_(r[1]) + '</td><td>' + r[2] +
        '</td><td><code>' + esc_(r[3]) + '</code></td></tr>';
    });
    html += '</table>';
  } else {
    html += '<p>Tidak ada akun baru yang dibuat.</p>';
  }
  if (fixedVal.length) html += '<p>Dropdown Status dilengkapi (Review, Hold, Recurring) di tab: ' + esc_(fixedVal.join(', ')) + '.</p>';
  var dups = Object.keys(seenIds).filter(function (k) { return seenIds[k].length > 1; });
  if (dups.length) {
    html += '<p style="color:#a32d2d"><b>Task ID ganda (' + dups.length + ')</b> — biasanya baris yang disalin. Hapus baris salinannya, atau kosongkan sel Task ID-nya lalu jalankan Setup lagi:</p><ul>' +
      dups.slice(0, 20).map(function (k) { return '<li><code>' + esc_(k) + '</code>: ' + esc_(seenIds[k].join(', ')) + '</li>'; }).join('') + '</ul>';
  }
  html += '</div>';
  dataCacheClear_();
  try {
    SpreadsheetApp.getUi().showModalDialog(
      HtmlService.createHtmlOutput(html).setWidth(560).setHeight(420), 'Project Tracker');
  } catch (e) {
    Logger.log(JSON.stringify(created));
  }
}

function menuResetPassword() {
  var ui = SpreadsheetApp.getUi();
  var res = ui.prompt('Reset password', 'Username yang direset:', ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  var pw = resetPassword_(res.getResponseText().trim().toLowerCase());
  ui.alert('Password sementara baru: ' + pw + '\nPengguna wajib menggantinya saat login.');
}

// ===================== HTTP =====================
function doGet() {
  resetMemo_();
  return json_({ ok: true, app: 'project-tracker', version: 51 });
}

function doPost(e) {
  resetMemo_();
  var body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'Request tidak valid' });
  }
  try {
    return json_({ ok: true, data: route_(body) });
  } catch (err) {
    var msg = String(err && err.message || err);
    return json_({ ok: false, error: msg, code: msg === 'UNAUTHORIZED' ? 'UNAUTHORIZED' : undefined });
  } finally {
    if (READ_ACTIONS.indexOf(body.action) < 0) {
      try { SpreadsheetApp.flush(); } catch (e) { /* abaikan */ }
      dataCacheClear_();   // ada perubahan → data bacaan dimuat ulang
    }
  }
}

function route_(b) {
  var a = b.action;
  if (a === 'ping') return { ok: true };
  rememberAppUrl_(b.appUrl);
  if (a === 'login') return login_(b.username, b.password);
  if (a === 'fbLogin') return fbLogin_(b.username, b.password);
  if (String(a).indexOf('fb:') === 0) return fbRoute_(a.slice(3), b);

  var me = auth_(b.token);
  if (a === 'changePassword') return changePassword_(me, b.oldPassword, b.newPassword);
  if (me.mustChange) throw new Error('Ganti password terlebih dahulu');

  switch (a) {
    case 'me': return publicUser_(me);
    case 'myTasks': {
      var mt = me.sheetName ? withLeaves_(myTasks_(me)) : [];
      return { tasks: mt, projects: cachedProjects_(), me: publicUser_(me), briefs: cachedBriefs_(), onboarding: onboardInfo_(me, mt), comments: cachedCommentCounts_() };
    }
    case 'briefs': return { briefs: cachedBriefs_() };
    case 'getBrief': return { brief: findBrief_(b.briefId).brief };
    case 'saveBrief': return saveBrief_(me, b.brief);
    case 'saveSocialBrief': return saveSocialBrief_(me, b.brief);
    case 'saveRequest': return saveRequest_(me, b.brief);
    case 'requestAction': return requestAction_(me, b.briefId, b.act, b.payload || {});
    case 'deleteBrief': return deleteBrief_(me, b.briefId);
    case 'exportBriefDoc': return exportBriefDoc_(me, b.briefId);
    case 'updateStatus': return updateStatus_(me, b.taskId, b.status, b.owner);
    case 'advanceStage': return advanceStage_(me, b.taskId, b.step, b.url);
    case 'setMyEmail': return setMyEmail_(me, b.email);
    case 'setMySkills': return setMySkills_(me, b.skills);
    case 'schedule': return schedule_(me, b.week);
    case 'schedChoose': return schedChoose_(me, b.week, b.day, b.days);
    case 'schedRequest': return schedRequest_(me, b.req);
    case 'setResults': return setResults_(me, b.taskId, b.results, b.note);
    case 'teamTasks': return teamTasks_();
    case 'leaveRequest': return leaveRequest_(me, b.leave || {});
    case 'leaveCancel': return leaveCancel_(me, b.id);
    case 'onboardStep': return onboardStep_(me, b.step);
    case 'comments': return commentsOf_(me, b.taskId);
    case 'commentAdd': return commentAdd_(me, b.taskId, b.text, b.mentions);
    case 'commentEdit': return commentEdit_(me, b.id, b.text);
    case 'commentDelete': return commentDelete_(me, b.id);
  }

  if (me.role !== 'admin') throw new Error('Hanya admin yang boleh melakukan ini');
  switch (a) {
    case 'getAll': return getAll_();
    case 'saveTask': return saveTask_(me, b.task);
    case 'bulkSetType': return bulkSetType_(me, b.taskIds, b.type);
    case 'deleteTask': return deleteTask_(me, b.taskId);
    case 'saveProject': return saveProject_(me, b.project);
    case 'deleteProject': return deleteProject_(me, b.row, b.code);
    case 'saveUser': return saveUser_(me, b.user);
    case 'resetPassword': return { password: resetPassword_(b.username) };
    case 'deleteUser': return deleteUser_(me, b.username, b.confirm);
    case 'reviewTask': return reviewTask_(me, b.taskId, b.decision, b.reason, b.owner);
    case 'schedSet': return schedSet_(me, b.username, b.week, b.days);
    case 'schedDecide': return schedDecide_(me, b.id, b.decision, b.note);
    case 'schedHoliday': return schedHoliday_(me, b.date, b.name, b.remove);
    case 'leaveDecide': return leaveDecide_(me, b.id, b.decision, b.note);
    case 'sendReport': return sendTeamReport_(b.kind === 'month' ? 'month' : 'week', new Date());
    case 'reviewQueue': return { tasks: cachedTasks_().filter(function (t) { return t.status === 'Review' && t.type !== 'Request'; }) };
  }
  throw new Error('Aksi tidak dikenal: ' + a);
}

// ===================== Auth =====================
function login_(username, password) {
  username = String(username || '').trim().toLowerCase();
  var cache = CacheService.getScriptCache();
  var failKey = 'fail_' + username;
  var fails = Number(cache.get(failKey) || 0);
  if (fails >= CFG.MAX_LOGIN_FAIL) {
    throw new Error('Terlalu banyak percobaan. Coba lagi dalam ' + CFG.LOCK_MINUTES + ' menit.');
  }
  var u = findUser_(username);
  if (!u || !u.active || u.orgOnly || hash_(String(password || ''), u.salt) !== u.hash) {
    cache.put(failKey, String(fails + 1), CFG.LOCK_MINUTES * 60);
    throw new Error('Username atau password salah');
  }
  cache.remove(failKey);
  return { token: makeToken_(u.username), user: publicUser_(u) };
}

function changePassword_(me, oldPw, newPw) {
  if (hash_(String(oldPw || ''), me.salt) !== me.hash) throw new Error('Password lama salah');
  newPw = String(newPw || '');
  if (newPw.length < 8) throw new Error('Password baru minimal 8 karakter');
  var lock = lock_(20000);
  try {
    var sh = sheet_(CFG.USERS_SHEET), col = colMap_(sh), salt = Utilities.getUuid();
    sh.getRange(me.row, col['salt'] + 1).setValue(salt);
    sh.getRange(me.row, col['password hash'] + 1).setValue(hash_(newPw, salt));
    sh.getRange(me.row, col['must change'] + 1).setValue(false);
    invalidateUsers_();
  } finally { unlock_(lock); }
  me.mustChange = false;
  return { user: publicUser_(me) };
}

function makeToken_(username) {
  var exp = Date.now() + CFG.TOKEN_DAYS * 864e5;
  var payload = username + '|' + exp;
  return Utilities.base64EncodeWebSafe(payload) + '.' + sign_(payload);
}

function auth_(token) {
  if (!token) throw new Error('UNAUTHORIZED');
  var parts = String(token).split('.');
  if (parts.length !== 2) throw new Error('UNAUTHORIZED');
  var payload;
  try { payload = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString(); }
  catch (e) { throw new Error('UNAUTHORIZED'); }
  if (sign_(payload) !== parts[1]) throw new Error('UNAUTHORIZED');
  var p = payload.split('|');
  if (Number(p[1]) < Date.now()) throw new Error('UNAUTHORIZED');
  var u = findUser_(p[0]);
  if (!u || !u.active || u.orgOnly) throw new Error('UNAUTHORIZED');
  return u;
}

function sign_(payload) {
  var secret = PropertiesService.getScriptProperties().getProperty('SECRET');
  if (!secret) throw new Error('Backend belum di-setup. Jalankan menu Project Tracker > Setup.');
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, secret));
}

function hash_(password, salt) {
  var h = salt + '::' + password;
  for (var i = 0; i < CFG.HASH_ROUNDS; i++) {
    h = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h + password, Utilities.Charset.UTF_8));
  }
  return h;
}

function tempPassword_() {
  var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  var s = '';
  for (var i = 0; i < 10; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}

// ===================== Users =====================
function readUsers_() {
  if (MEMO_.users) return MEMO_.users;
  try {
    var hit = CacheService.getScriptCache().get(USERS_CACHE_KEY);
    if (hit) { MEMO_.users = JSON.parse(hit); return MEMO_.users; }
  } catch (e) { /* cache tidak tersedia → baca sheet */ }
  var sh = sheet_(CFG.USERS_SHEET);
  if (!sh || sh.getLastRow() < 2) return [];
  var col = colMap_(sh);
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  var out = [];
  vals.forEach(function (r, i) {
    var username = String(r[col['username']] || '').trim().toLowerCase();
    if (!username) return;
    out.push({
      row: i + 2,
      username: username,
      name: String(r[col['name']] || username),
      role: String(r[col['role']] || 'member').toLowerCase() === 'admin' ? 'admin' : 'member',
      sheetName: String(r[col['sheet name']] || ''),
      hash: String(r[col['password hash']] || ''),
      salt: String(r[col['salt']] || ''),
      mustChange: bool_(r[col['must change']]),
      active: r[col['active']] === '' ? true : bool_(r[col['active']]),
      email: col['email'] === undefined ? '' : String(r[col['email']] || '').trim(),
      position: col['position'] === undefined ? '' : String(r[col['position']] || '').trim(),
      reportsTo: col['reports to'] === undefined ? '' : String(r[col['reports to']] || '').trim().toLowerCase(),
      division: col['division'] === undefined ? '' : String(r[col['division']] || '').trim(),
      skills: col['skills'] === undefined ? '' : String(r[col['skills']] || '').trim().replace(/^'(?=[=+\-@])/, ''),
      joined: col['joined'] === undefined ? '' : normMonth_(r[col['joined']]),
      orgOnly: col['org only'] === undefined ? false : bool_(r[col['org only']]),
      wfoExempt: col['wfo exempt'] === undefined ? false : bool_(r[col['wfo exempt']]),
      onboard: col['onboard'] === undefined ? '' : String(r[col['onboard']] || '').trim()
    });
  });
  MEMO_.users = out;
  try { CacheService.getScriptCache().put(USERS_CACHE_KEY, JSON.stringify(out), 60); } catch (e) { /* terlalu besar → lewati */ }
  return out;
}

function findUser_(username) {
  return readUsers_().filter(function (u) { return u.username === username; })[0] || null;
}

function publicUser_(u) {
  return { username: u.username, name: u.name, role: u.role, sheetName: u.sheetName,
    mustChange: u.mustChange, active: u.active, email: u.email || '', position: u.position || '',
    reportsTo: u.reportsTo || '', division: u.division || '', skills: u.skills || '', joined: u.joined || '', orgOnly: !!u.orgOnly, wfoExempt: !!u.wfoExempt, onboard: u.onboard || '' };
}
/** Data struktur tim untuk semua anggota (tanpa email/akun). */
function orgUser_(u) {
  return { username: u.username, name: u.name, position: u.position || '', reportsTo: u.reportsTo || '', division: u.division || '',
    skills: u.skills || '', joined: u.joined || '', orgOnly: !!u.orgOnly, hasTasks: !!u.sheetName, role: u.role };
}
function normMonth_(v) {
  if (isDate_(v)) return Utilities.formatDate(v, tz_(), 'yyyy-MM');
  var m = String(v || '').trim().replace(/^'/, '').match(/^(\d{4})-(\d{1,2})/);
  return m ? m[1] + '-' + pad_(m[2]) : '';
}
/** Atasan harus pengguna yang ada, bukan diri sendiri, dan tidak membuat struktur berputar. */
function checkReportsTo_(username, boss) {
  if (!boss) return '';
  boss = String(boss).toLowerCase();
  if (boss === username) throw new Error('Atasan tidak boleh diri sendiri');
  var users = readUsers_(), by = {};
  users.forEach(function (u) { by[u.username] = u; });
  if (!by[boss]) throw new Error('Atasan tidak ditemukan');
  var cur = boss, seen = {};
  while (cur && by[cur] && !seen[cur]) {
    if (cur === username) throw new Error('Struktur berputar: ' + by[boss].name + ' sudah berada di bawah orang ini.');
    seen[cur] = true; cur = by[cur].reportsTo;
  }
  return boss;
}
function cleanSkills_(v) { return safeCell_(String(v || '').replace(/\s+/g, ' ').trim().slice(0, 120)); }
function orgFields_(username, data) {
  var o = {};
  if (data.reportsTo !== undefined) o['reports to'] = checkReportsTo_(username, data.reportsTo);
  if (data.division !== undefined) o['division'] = safeCell_(String(data.division).trim().slice(0, 60));
  if (data.skills !== undefined) o['skills'] = cleanSkills_(data.skills);
  if (data.joined !== undefined) o['joined'] = /^\d{4}-\d{2}$/.test(String(data.joined)) ? "'" + data.joined : '';
  return o;
}
function setMySkills_(me, skills) {
  var lock = lock_(20000);
  try {
    var sh = sheet_(CFG.USERS_SHEET);
    ensureHeaders_(sh, USER_HEADERS);
    writeObj_(sh, me.row, { 'skills': cleanSkills_(skills) });
    invalidateUsers_();
    return { user: publicUser_(findUser_(me.username)) };
  } finally { unlock_(lock); }
}

function appendUser_(username, name, role, sheetName, password) {
  var salt = Utilities.getUuid();
  appendObj_(sheet_(CFG.USERS_SHEET), {
    'username': username, 'name': name, 'role': role, 'sheet name': sheetName,
    'password hash': hash_(password, salt), 'salt': salt, 'must change': true,
    'active': true, 'created at': new Date()
  });
  invalidateUsers_();
}

/** Hapus akun secara permanen. Hanya akun yang sudah dinonaktifkan; tab task diarsipkan (diganti nama & disembunyikan), bukan dihapus. */
function deleteUser_(me, username, confirm) {
  username = String(username || '').trim().toLowerCase();
  var lock = lock_(20000);
  try {
    invalidateUsers_();
    var u = findUser_(username);
    if (!u) throw new Error('Pengguna tidak ditemukan');
    if (u.username === me.username) throw new Error('Anda tidak bisa menghapus akun sendiri');
    if (u.active) throw new Error('Nonaktifkan akun ini dulu sebelum menghapusnya');
    var ss = SpreadsheetApp.getActive(), tab = u.sheetName ? ss.getSheetByName(u.sheetName) : null, taskCount = 0, archived = '';
    if (tab && tab.getLastRow() > 1) {
      taskCount = tab.getRange(2, 1, tab.getLastRow() - 1, tab.getLastColumn()).getValues()
        .filter(function (r) { return r.some(function (c) { return String(c).trim() !== ''; }); }).length;
    }
    if (taskCount && String(confirm || '').trim().toLowerCase() !== u.username) {
      throw new Error('Ketik username "' + u.username + '" untuk mengonfirmasi penghapusan');
    }
    var shared = u.sheetName && readUsers_().some(function (x) { return x.username !== u.username && x.sheetName === u.sheetName; });
    if (tab && !shared) {
      if (taskCount) {
        var base = '(arsip) ' + u.sheetName, name = base, n = 2;
        while (ss.getSheetByName(name)) name = base + ' ' + (n++);
        tab.setName(name.slice(0, 99)); tab.hideSheet(); archived = tab.getName();
      } else if (ss.getSheets().length > 1) {
        ss.deleteSheet(tab);
      }
    }
    var sh = sheet_(CFG.USERS_SHEET), col = colMap_(sh);
    if (col['reports to'] !== undefined) {
      readUsers_().forEach(function (x) {
        if (x.reportsTo === u.username) sh.getRange(x.row, col['reports to'] + 1).setValue('');
      });
    }
    sh.deleteRow(u.row);
    invalidateUsers_();
    dataCacheClear_();
    log_(me, 'delete-user', '', u.username + (archived ? ' → ' + archived : ''));
    return { ok: true, username: u.username, archived: archived, tasks: taskCount };
  } finally { unlock_(lock); }
}

function resetPassword_(username) {
  var u = findUser_(String(username || '').toLowerCase());
  if (!u) throw new Error('Pengguna tidak ditemukan');
  var pw = tempPassword_(), salt = Utilities.getUuid();
  var sh = sheet_(CFG.USERS_SHEET), col = colMap_(sh);
  sh.getRange(u.row, col['salt'] + 1).setValue(salt);
  sh.getRange(u.row, col['password hash'] + 1).setValue(hash_(pw, salt));
  sh.getRange(u.row, col['must change'] + 1).setValue(true);
  invalidateUsers_();
  CacheService.getScriptCache().remove('fail_' + u.username);
  return pw;
}

function saveUser_(me, data) {
  data = data || {};
  var username = slug_(data.username || data.name || '');
  if (!username) throw new Error('Username wajib diisi');
  var role = data.role === 'admin' ? 'admin' : 'member';
  var lock = lock_(20000);
  try {
    ensureHeaders_(sheet_(CFG.USERS_SHEET), USER_HEADERS);
    var existing = findUser_(username);
    var sh = sheet_(CFG.USERS_SHEET), col = colMap_(sh);
    if (existing) {
      if (existing.username === me.username && (role !== 'admin' || data.active === false)) {
        throw new Error('Anda tidak bisa menurunkan role atau menonaktifkan akun sendiri');
      }
      sh.getRange(existing.row, col['name'] + 1).setValue(data.name || existing.name);
      sh.getRange(existing.row, col['role'] + 1).setValue(role);
      sh.getRange(existing.row, col['active'] + 1).setValue(data.active !== false);
      if (data.email !== undefined) sh.getRange(existing.row, col['email'] + 1).setValue(cleanEmail_(data.email));
      if (data.position !== undefined) sh.getRange(existing.row, col['position'] + 1).setValue(String(data.position).trim().slice(0, 80));
      var of = orgFields_(username, data);
      if (data.wfoExempt !== undefined) of['wfo exempt'] = !!data.wfoExempt;
      if (data.orgOnly !== undefined) {
        if (data.orgOnly && existing.username === me.username) throw new Error('Akun Anda sendiri tidak bisa dijadikan "tanpa akun"');
        of['org only'] = !!data.orgOnly;
      }
      if (Object.keys(of).length) writeObj_(sh, existing.row, of);
      if (data.hasTasks && !existing.sheetName && !data.orgOnly) {
        var sn = ensurePersonSheet_(data.name || existing.name);
        sh.getRange(existing.row, col['sheet name'] + 1).setValue(sn);
      }
      invalidateUsers_();
      invalidateUsers_();
      log_(me, 'update-user', '', username);
      return { user: publicUser_(findUser_(username)) };
    }
    var ofNew = orgFields_(username, data);
    var orgOnly = !!data.orgOnly;
    var sheetName = data.hasTasks === false || orgOnly ? '' : ensurePersonSheet_(data.name || username);
    var pw = tempPassword_();
    appendUser_(username, data.name || username, orgOnly ? 'member' : role, sheetName, pw);
    var nu = findUser_(username), ucol = colMap_(sh);
    if (orgOnly) ofNew['org only'] = true;
    if (data.wfoExempt) ofNew['wfo exempt'] = true;
    if (!orgOnly) ofNew['onboard'] = 'pending';
    if (Object.keys(ofNew).length) writeObj_(sh, nu.row, ofNew);
    if (data.email) sh.getRange(nu.row, ucol['email'] + 1).setValue(cleanEmail_(data.email));
    if (data.position) sh.getRange(nu.row, ucol['position'] + 1).setValue(String(data.position).trim().slice(0, 80));
    invalidateUsers_();
    log_(me, 'create-user', '', username);
    return orgOnly ? { user: publicUser_(findUser_(username)) } : { user: publicUser_(findUser_(username)), password: pw };
  } finally { unlock_(lock); }
}

function ensurePersonSheet_(name) {
  var ss = SpreadsheetApp.getActive();
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  ensureHeaders_(sh, TASK_HEADERS);
  return sh.getName();
}

// ===================== Projects =====================
function readProjects_() {
  var sh = sheet_(CFG.MAIN_SHEET);
  if (!sh || sh.getLastRow() < 2) return [];
  var col = colMap_(sh);
  var rng = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn());
  var vals = rng.getValues(), disp = rng.getDisplayValues();
  var out = [];
  vals.forEach(function (r, i) {
    var code = String(r[col['code']] || '').trim();
    var name = String(r[col['project']] || '').trim();
    if (!code && !name) return;
    out.push({
      row: i + 2, code: code, project: name,
      pic: String(r[col['pic']] || ''),
      start: normDate_(r[col['start']]), startRaw: disp[i][col['start']],
      end: normDate_(r[col['end']]), endRaw: disp[i][col['end']],
      priority: String(r[col['priority']] || ''),
      status: String(r[col['status']] || '')
    });
  });
  return out;
}

function saveProject_(me, p) {
  p = p || {};
  if (!String(p.project || '').trim()) throw new Error('Nama project wajib diisi');
  var lock = lock_(20000);
  try {
    var sh = sheet_(CFG.MAIN_SHEET), col = colMap_(sh);
    var obj = {
      'code': p.code || '', 'project': p.project, 'pic': p.pic || '',
      'start': toDateCell_(p.start), 'end': toDateCell_(p.end),
      'priority': p.priority || 'Medium', 'status': p.status || 'Backlog'
    };
    var row;
    if (p.row) {
      row = Number(p.row);
      var cur = String(sh.getRange(row, col['code'] + 1).getValue()).trim();
      if (cur !== String(p.originalCode || '').trim()) {
        throw new Error('Data project berubah di spreadsheet. Muat ulang lalu coba lagi.');
      }
      writeObj_(sh, row, obj);
    } else {
      row = appendObj_(sh, obj);
    }
    formatDateCells_(sh, row, [col['start'], col['end']]);
    log_(me, p.row ? 'update-project' : 'create-project', '', (p.code || '') + ' ' + p.project);
    return { ok: true };
  } finally { unlock_(lock); }
}

// ---------- Status project mengikuti task ----------
/** Status baru project dari status task-task-nya; null = biarkan.
 *  1 task: status project = status task. Banyak task: Done bila semua Done; dibuka lagi → On-Progress. */
function projectStatusFor_(statuses, current) {
  if (!statuses || !statuses.length) return null;
  if (statuses.length === 1) return STATUSES.indexOf(statuses[0]) >= 0 ? statuses[0] : null;
  if (statuses.every(function (x) { return x === 'Done'; })) return 'Done';
  return current === 'Done' ? 'On-Progress' : null;
}

/** { code: [status task, ...] } dari semua tab orang — hanya membaca kolom yang perlu. */
function taskStatusByCode_() {
  var out = {};
  personSheets_().forEach(function (p) {
    var sh = p.sheet, col = colMap_(sh);
    if (sh.getLastRow() < 2 || col['code'] === undefined || col['status'] === undefined || col['task'] === undefined) return;
    var a = Math.min(col['code'], col['status'], col['task']), b = Math.max(col['code'], col['status'], col['task']);
    sh.getRange(2, a + 1, sh.getLastRow() - 1, b - a + 1).getValues().forEach(function (r) {
      var c = String(r[col['code'] - a] || '').trim(), t = String(r[col['task'] - a] || '').trim();
      if (!c || !t) return;
      (out[c] = out[c] || []).push(String(r[col['status'] - a] || '').trim() || 'Backlog');
    });
  });
  return out;
}

/** Catat code project yang perlu disinkronkan; diproses trigger 1 menit (processProjectSync) supaya simpan task tetap cepat. */
function queueProjectSync_(codes) {
  try {
    var list = (codes || []).map(function (c) { return String(c || '').trim(); }).filter(String);
    if (!list.length) return;
    var props = PropertiesService.getScriptProperties();
    var cur = JSON.parse(props.getProperty('PROJ_SYNC') || '[]');
    list.forEach(function (c) { if (cur.indexOf(c) < 0) cur.push(c); });
    props.setProperty('PROJ_SYNC', JSON.stringify(cur.slice(-200)));
  } catch (e) { Logger.log('queueProjectSync_: ' + e); }
}

/** Trigger tiap 1 menit: sinkronkan status project yang antre. Tidak melakukan apa-apa bila antrean kosong. */
function processProjectSync() {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('PROJ_SYNC')) return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    resetMemo_();
    var codes = JSON.parse(props.getProperty('PROJ_SYNC') || '[]');
    props.deleteProperty('PROJ_SYNC');
    if (codes.length && syncProjectStatus_(codes).length) dataCacheClear_();
  } finally { unlock_(lock); }
}

function ensureSyncTrigger_() {
  try {
    var has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'processProjectSync'; });
    if (!has) ScriptApp.newTrigger('processProjectSync').timeBased().everyMinutes(1).create();
  } catch (e) { Logger.log('ensureSyncTrigger_: ' + e); }
}

/** Perbarui kolom Status di Main Project. codes = daftar code yang berubah, atau null untuk semua. */
function syncProjectStatus_(codes) {
  try {
    var want = codes ? codes.map(function (c) { return String(c || '').trim(); }).filter(String) : null;
    if (want && !want.length) return [];
    var sh = sheet_(CFG.MAIN_SHEET);
    if (!sh || sh.getLastRow() < 2) return [];
    var col = colMap_(sh);
    if (col['code'] === undefined || col['status'] === undefined) return [];
    var by = taskStatusByCode_(), changed = [];
    var vals = sh.getRange(2, 1, sh.getLastRow() - 1, Math.max(col['code'], col['status']) + 1).getValues();
    vals.forEach(function (r, i) {
      var c = String(r[col['code']] || '').trim();
      if (!c || (want && want.indexOf(c) < 0)) return;
      var cur = String(r[col['status']] || '').trim(), next = projectStatusFor_(by[c], cur);
      if (next && next !== cur) { sh.getRange(i + 2, col['status'] + 1).setValue(next); changed.push({ code: c, status: next }); }
    });
    return changed;
  } catch (e) { Logger.log('syncProjectStatus_: ' + e); return []; }
}

function deleteProject_(me, row, code) {
  var lock = lock_(20000);
  try {
    var sh = sheet_(CFG.MAIN_SHEET), col = colMap_(sh);
    var cur = String(sh.getRange(Number(row), col['code'] + 1).getValue()).trim();
    if (cur !== String(code || '').trim()) throw new Error('Data project berubah. Muat ulang lalu coba lagi.');
    sh.deleteRow(Number(row));
    log_(me, 'delete-project', '', code);
    return { ok: true };
  } finally { unlock_(lock); }
}

// ===================== Tasks =====================
function personSheets_() {
  var ss = SpreadsheetApp.getActive();
  var seen = {}, out = [];
  readUsers_().forEach(function (u) {
    if (!u.sheetName || seen[u.sheetName]) return;
    var sh = ss.getSheetByName(u.sheetName);
    if (sh) { seen[u.sheetName] = 1; out.push({ sheet: sh, user: u }); }
  });
  return out;
}

// ---------- cache data bacaan (dibuang otomatis setiap ada perubahan) ----------
var READ_ACTIONS = ['ping', 'login', 'me', 'myTasks', 'sendReport', 'comments', 'briefs', 'getBrief', 'teamTasks', 'getAll', 'reviewQueue', 'schedule'];
var DATA_TTL = 90;   // detik; perubahan langsung di spreadsheet terlihat paling lambat 1,5 menit
function dataCache_() { try { return CacheService.getScriptCache(); } catch (e) { return null; } }
function dataVer_(c) { return (c && c.get('d_ver')) || '0'; }
/** Ganti nomor versi → semua data bacaan lama tidak dipakai lagi. */
function dataCacheClear_() { var c = dataCache_(); if (c) c.put('d_ver', String(Date.now()) + Math.random().toString(36).slice(2, 6), 21600); }
function cacheGetJson_(c, key) {
  var n = Number(c.get(key) || 0); if (!n) return null;
  var keys = []; for (var i = 0; i < n; i++) keys.push(key + '_' + i);
  var parts = c.getAll(keys), out = '';
  for (var j = 0; j < n; j++) { if (parts[keys[j]] === undefined || parts[keys[j]] === null) return null; out += parts[keys[j]]; }
  try { return JSON.parse(out); } catch (e) { return null; }
}
function cachePutJson_(c, key, obj) {
  var json = JSON.stringify(obj), size = 40000, n = Math.ceil(json.length / size) || 1;
  if (n > 40) return;   // terlalu besar untuk cache
  var map = {};
  for (var i = 0; i < n; i++) map[key + '_' + i] = json.slice(i * size, (i + 1) * size);
  try { c.putAll(map, DATA_TTL); c.put(key, String(n), DATA_TTL); } catch (e) { /* lewati */ }
}
/** Baca dari cache; bila tidak ada, hitung lalu simpan — hanya bila tidak ada perubahan selama menghitung. */
function cached_(name, compute) {
  var c = dataCache_(); if (!c) return compute();
  var ver = dataVer_(c), key = 'd_' + name + '_' + ver;
  var hit = cacheGetJson_(c, key);
  if (hit) return hit;
  var val = compute();
  if (dataVer_(c) === ver) cachePutJson_(c, key, val);
  return val;
}
function cachedTasks_() { return cached_('tasks', allTasks_); }
function cachedProjects_() { return cached_('projects', readProjects_); }
function cachedBriefs_() { return cached_('briefs', function () { return readBriefs_().map(briefSummary_); }); }
/** Tugas milik sendiri: pakai cache semua task bila ada, kalau tidak baca tab sendiri saja (lebih ringan). */
function myTasks_(me) {
  var c = dataCache_();
  var hit = c && cacheGetJson_(c, 'd_tasks_' + dataVer_(c));
  return hit ? hit.filter(function (t) { return t.owner === me.username; }) : readTasksOf_(me);
}

function readTasksOf_(user) {
  var sh = SpreadsheetApp.getActive().getSheetByName(user.sheetName);
  return sh ? readTaskSheet_(sh, user) : [];
}

function readTaskSheet_(sh, user) {
  if (sh.getLastRow() < 2) return [];
  var col = colMap_(sh);
  if (col['task'] === undefined) return [];
  var rng = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn());
  var vals = rng.getValues(), disp = rng.getDisplayValues();
  var out = [];
  vals.forEach(function (r, i) {
    var t = rowTask_(r, disp[i], col, sh, user, i + 2);
    if (t) out.push(t);
  });
  return out;
}

function rowTask_(r, disp, col, sh, user, row) {
  var title = String(r[col['task']] || '').trim();
  if (!title) return null;
  var g = function (k) { return col[k] === undefined ? '' : r[col[k]]; };
  var d = function (k) { return col[k] === undefined || !disp ? '' : disp[col[k]]; };
  return {
    id: String(g('task id') || ''),
    owner: user.username, ownerName: user.name, sheet: sh.getName(), row: row,
    code: String(g('code') || '').trim(),
    task: title,
    startDate: normDate_(g('start date')), startRaw: d('start date'),
    endDate: normDate_(g('end date')), endRaw: d('end date'),
    startTime: normTime_(g('start time')), endTime: normTime_(g('end time')),
    status: (function (v) { v = String(v || 'Backlog').trim(); return /^on[\s-]?hold$/i.test(v) ? 'Hold' : v; })(g('status')),
    priority: String(g('priority') || '').trim(),
    startedAt: normStamp_(g('started at')),
    doneAt: normStamp_(g('done at')),
    reviewAt: normStamp_(g('review at')),
    notes: String(g('notes') || ''),
    results: parseResults_(g('result')),
    resultNote: String(g('result note') || '').replace(/^'(?=[=+\-@])/, ''),
    type: typeName_(g('type')),
    stage: Number(g('stage')) || 0,
    liveUrl: String(g('live url') || ''), aiCheckUrl: String(g('ai check url') || ''),
    stageLog: parseStageLog_(g('stage log')),
    repeat: normRepeat_(g('repeat')), repeatOf: String(g('repeat of') || ''),
    outKind: String(g('output kind') || '').trim(), industry: String(g('industry') || '').trim()
  };
}

function allTasks_() {
  var tasks = [];
  personSheets_().forEach(function (p) { tasks = tasks.concat(readTaskSheet_(p.sheet, p.user)); });
  return tasks;
}

/** Data baca-saja untuk menu Tim: semua task + nama & jabatan (tanpa email/akun). */
function teamTasks_() {
  var users = readUsers_().filter(function (u) { return u.sheetName && u.active; })
    .map(function (u) { return { username: u.username, name: u.name, position: u.position || '' }; });
  var org = readUsers_().filter(function (u) { return u.active; }).map(orgUser_);
  return { tasks: withLeaves_(cachedTasks_()), users: users, projects: cachedProjects_(), briefs: cachedBriefs_(), org: org, comments: cachedCommentCounts_() };
}

function getAll_() {
  var tasks = cachedTasks_(), seen = {}, dup = {};
  tasks.forEach(function (t) { if (!t.id) return; if (seen[t.id]) dup[t.id] = true; seen[t.id] = true; });
  ensureDailyTrigger_();
  return { comments: cachedCommentCounts_(), dupIds: Object.keys(dup), tasks: withLeaves_(tasks), projects: cachedProjects_(), users: readUsers_().map(publicUser_),
    statuses: STATUSES, priorities: PRIORITIES, notifications: calEnabled_(), briefs: cachedBriefs_() };
}

/** Cari baris task berdasarkan Task ID. Member hanya boleh di tab miliknya. */
function locateTask_(me, taskId, owner) {
  if (!taskId) throw new Error('Task ID kosong');
  var list = me.role === 'admin' ? personSheets_()
    : personSheets_().filter(function (p) { return p.user.username === me.username; });
  if (owner) {   // admin: cari dulu di tab penanggung jawab yang terlihat di aplikasi (aman bila Task ID ganda di tab lain)
    owner = String(owner).toLowerCase();
    list = list.filter(function (p) { return p.user.username === owner; }).concat(list.filter(function (p) { return p.user.username !== owner; }));
  }
  var cache = null, key = 'loc_' + taskId;
  try { cache = CacheService.getScriptCache(); } catch (e) { cache = null; }
  var find = function (p) {
    var sh = p.sheet, col = colMap_(sh);
    if (col['task id'] === undefined || sh.getLastRow() < 2) return null;
    var cell = sh.getRange(2, col['task id'] + 1, sh.getLastRow() - 1, 1)
      .createTextFinder(String(taskId)).matchEntireCell(true).findNext();
    return cell ? { sheet: sh, row: cell.getRow(), col: col, user: p.user } : null;
  };
  // tab terakhir tempat task ini ditemukan dicoba lebih dulu (hemat 1 pencarian per tab orang)
  var hint = !owner && cache && cache.get(key);
  if (hint) {
    var hp = list.filter(function (p) { return p.sheet.getName() === hint; })[0];
    var hr = hp && find(hp);
    if (hr) return hr;
  }
  for (var i = 0; i < list.length; i++) {
    if (hint && list[i].sheet.getName() === hint) continue;
    var r = find(list[i]);
    if (r) { if (cache) cache.put(key, r.sheet.getName(), 21600); return r; }
  }
  throw new Error('Task tidak ditemukan (mungkin sudah dihapus). Muat ulang data.');
}

function updateStatus_(me, taskId, status, owner) {
  if (STATUSES.indexOf(status) < 0) throw new Error('Status tidak valid');
  var lock = lock_(20000);
  try {
    var loc = locateTask_(me, taskId, owner), sh = loc.sheet, col = loc.col, row = loc.row;
    var r = sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0];
    var prev = String(r[col['status']]), now = new Date(), ch = { 'status': status };
    if (isRequestRow_(r, col) && me.role !== 'admin') throw new Error('Task request mengikuti alurnya. Gunakan tombol di request (Terima / Ajukan hasil).');
    if (isArticleRow_(r, col)) {
      if (me.role !== 'admin') throw new Error('Task artikel mengikuti tahapnya. Gunakan tombol tahap di task (mis. Ajukan brief / Ajukan review artikel).');
      if (status === 'Done') { var tk = setStage_(sh, row, r, col, loc.user, me, 9); log_(me, 'status', taskId, prev + ' → Done'); return { task: tk }; }
      if (status === 'Review') {
        var cs = Number(r[col['stage']]) || 1, rs = REVIEW_NEXT[cs] ? cs : REVIEW_NEXT[cs + 1] ? cs + 1 : 0;
        if (!rs) throw new Error('Task artikel di tahap ini tidak bisa diajukan review. Ubah tahapnya lewat Edit task.');
        var tr = setStage_(sh, row, r, col, loc.user, me, rs); log_(me, 'status', taskId, prev + ' → Review (tahap ' + rs + ')'); return { task: tr };
      }
    }
    if (me.role !== 'admin') {
      if (status === 'Done') throw new Error('Hanya admin yang bisa menandai Done. Ajukan review agar diperiksa admin.');
      if (prev === 'Done') throw new Error('Task ini sudah disetujui admin. Minta admin untuk membukanya kembali.');
    }
    if (status === 'Review' && prev !== 'Review') ch['review at'] = now;
    if ((status === 'On-Progress' || status === 'Review') && !r[col['started at']]) ch['started at'] = now;
    if (status === 'Done') ch['done at'] = now;
    else if (r[col['done at']]) ch['done at'] = '';
    writeObj_(sh, row, ch);
    Object.keys(ch).forEach(function (k) { r[col[k]] = ch[k]; });
    log_(me, 'status', taskId, prev + ' → ' + status);
    if (prev !== status) sysNote_(taskId, me, { 'Review': 'mengajukan review', 'Done': 'menandai selesai (Done)', 'Hold': 'menunda task (Hold)', 'On-Progress': prev === 'Review' ? 'menarik kembali dari review' : 'mulai mengerjakan', 'Backlog': 'mengembalikan ke Backlog' }[status] || ('mengubah status → ' + status));
    // Calendar diperbarui oleh trigger berkala (perubahan terdeteksi otomatis), supaya simpan tetap cepat.
    var task = rowTask_(r, null, col, sh, loc.user, row);
    var brief = task.type === 'Sosmed' ? mirrorSocialBrief_(taskId, status, me) : task.type === 'Request' ? mirrorRequestBrief_(taskId, status) : null;
    queueProjectSync_([task.code]);
    return brief ? { task: task, brief: brief } : { task: task };
  } finally { unlock_(lock); }
}

function saveTask_(me, t) {
  t = t || {};
  if (!String(t.task || '').trim()) throw new Error('Nama task wajib diisi');
  var owner = findUser_(String(t.owner || '').toLowerCase());
  if (!owner) throw new Error('Penanggung jawab tidak ditemukan');
  if (!owner.sheetName) throw new Error(owner.name + ' belum punya tab task. Aktifkan "punya task" di menu Pengguna.');
  if (t.status && STATUSES.indexOf(t.status) < 0) throw new Error('Status tidak valid');

  var lock = lock_(20000);
  try {
    var ss = SpreadsheetApp.getActive();
    var target = ss.getSheetByName(owner.sheetName);
    ensureHeaders_(target, TASK_HEADERS);
    var obj = {
      'code': t.code || '', 'task': t.task,
      'start date': toDateCell_(t.startDate), 'end date': toDateCell_(t.endDate),
      'start time': t.startTime || '', 'end time': t.endTime || '',
      'status': t.status || 'Backlog', 'priority': t.priority || 'Medium',
      'notes': t.notes || ''
    };
    if (Array.isArray(t.results)) obj['result'] = serializeResults_(t.results);
    if (t.liveUrl !== undefined) {
      var lu = String(t.liveUrl || '').trim();
      if (lu && !/^https?:\/\/\S+$/i.test(lu)) throw new Error('URL live harus diawali http:// atau https://');
      obj['live url'] = lu.slice(0, 500);
    }
    if (t.outKind !== undefined) obj['output kind'] = String(t.outKind || '').trim().slice(0, 60);
    if (t.industry !== undefined) obj['industry'] = String(t.industry || '').trim().slice(0, 60);
    if (t.repeat !== undefined) obj['repeat'] = normRepeat_(t.repeat);
    if (t.repeatOf) obj['repeat of'] = String(t.repeatOf);
    if (t.resultNote !== undefined) obj['result note'] = cleanNote_(t.resultNote);
    var article = t.type === 'Artikel';
    if (t.type !== undefined) obj['type'] = article ? 'Artikel' : t.type === 'Sosmed' || t.type === 'Request' ? t.type : 'Non-artikel';
    var wantStage = article && Number(t.stage) >= 1 && Number(t.stage) <= 9 ? Number(t.stage) : 0;
    if (article) delete obj.status;   // status task artikel mengikuti tahap
    var id = t.id;
    if (obj.status === 'Review' && !t.reviewAt) obj['review at'] = new Date();
    var oldCode = '';
    if (id) {
      var loc = locateTask_(me, id);
      oldCode = String(loc.sheet.getRange(loc.row, loc.col['code'] + 1).getValue() || '').trim();
      if (loc.sheet.getName() !== target.getName()) {
        // pindah penanggung jawab: salin kolom yang tidak ada di form lalu hapus baris lama
        ['status', 'started at', 'done at', 'review at', 'result', 'result note', 'type', 'stage', 'live url', 'ai check url', 'stage log', 'output kind', 'industry'].forEach(function (k) {
          if (obj[k] === undefined && loc.col[k] !== undefined) obj[k] = loc.sheet.getRange(loc.row, loc.col[k] + 1).getValue();
        });
        obj['task id'] = id;
        trashRowEvents_(loc.sheet, loc.row);
        loc.sheet.deleteRow(loc.row);
        var nr = appendObj_(target, obj);
        formatTaskRow_(target, nr);
      } else {
        writeObj_(target, loc.row, obj);
        formatTaskRow_(target, loc.row);
      }
      if (!article) syncStamps_(target, findRowById_(target, id), obj.status, false);
      log_(me, 'update-task', id, t.task + ' → ' + owner.username);
    } else {
      id = newId_();
      obj['task id'] = id;
      if (obj.status === 'Done') obj['done at'] = new Date();
      if (obj.status === 'On-Progress') obj['started at'] = new Date();
      if (article) { obj.status = 'Backlog'; obj['stage'] = 1; obj['stage log'] = JSON.stringify([{ s: 1, t: new Date().toISOString(), by: me.username }]); }
      var row = appendObj_(target, obj);
      formatTaskRow_(target, row);
      log_(me, 'create-task', id, t.task + ' → ' + owner.username);
    }
    var savedRow = findRowById_(target, id);
    if (article && savedRow) {
      // task lama yang diubah menjadi artikel, atau admin mengoreksi tahap
      var tc = colMap_(target), rr = target.getRange(savedRow, 1, 1, target.getLastColumn()).getValues()[0];
      var cur = Number(rr[tc['stage']]) || 0;
      if (!cur) wantStage = wantStage || (String(rr[tc['status']]) === 'Done' ? 9 : String(rr[tc['status']]) === 'On-Progress' ? 2 : 1);
      if (wantStage && wantStage !== cur) setStage_(target, savedRow, rr, tc, owner, me, wantStage);
    }
    var saved = savedRow ? rowTask_(target.getRange(savedRow, 1, 1, target.getLastColumn()).getValues()[0], null, colMap_(target), target, owner, savedRow) : null;
    if (saved && saved.type === 'Sosmed' && t.id) mirrorSocialBrief_(id, saved.status, me);
    queueProjectSync_([obj.code, oldCode]);
    return { id: id, task: saved };
  } finally { unlock_(lock); }
}

// ---------- Result: link hasil kerja ----------
var MAX_RESULTS = 10;

/** Sel "Result": satu link per baris, format "Nama | URL" atau URL saja. */
function parseResults_(v) {
  return String(v || '').split(/\r?\n/).map(function (line) {
    line = line.trim();
    if (!line) return null;
    var i = line.lastIndexOf('|'), label = '', url = line;
    if (i >= 0) { label = line.slice(0, i).trim(); url = line.slice(i + 1).trim(); }
    if (!/^https?:\/\/\S+$/i.test(url)) {
      var m = line.match(/https?:\/\/\S+/i);   // isian manual di sheet yang formatnya bebas
      if (!m) return null;
      url = m[0]; label = line.replace(m[0], '').replace(/[|\-–:]+\s*$/, '').trim();
    }
    return { label: label.slice(0, 80), url: url };
  }).filter(Boolean).slice(0, MAX_RESULTS);
}

function serializeResults_(list) {
  if (!Array.isArray(list)) throw new Error('Format link tidak valid');
  var out = [];
  list.forEach(function (x) {
    var url = String(x && x.url || '').trim(), label = String(x && x.label || '').replace(/[|\r\n]+/g, ' ').trim().slice(0, 80);
    if (!url) return;
    if (!/^https?:\/\/\S+$/i.test(url) || url.length > 1500) throw new Error('Link tidak valid: ' + url.slice(0, 60) + ' (harus diawali http:// atau https://)');
    out.push(label ? label + ' | ' + url : url);
  });
  if (out.length > MAX_RESULTS) throw new Error('Maksimal ' + MAX_RESULTS + ' link per task');
  return out.join('\n');
}

function cleanNote_(v) {
  v = String(v || '').replace(/\r\n/g, '\n').trim();
  if (v.length > 2000) throw new Error('Keterangan hasil maksimal 2000 karakter');
  return /^[=+\-@]/.test(v) ? "'" + v : v;   // cegah dibaca sebagai rumus di Sheets
}

/** Pemilik task (atau admin) mengatur link & keterangan hasil kerja. Anggota tidak bisa mengubah task yang sudah Done. */
function setResults_(me, taskId, results, note) {
  var value = serializeResults_(results || []);
  var noteVal = note === undefined || note === null ? undefined : cleanNote_(note);
  var lock = lock_(20000);
  try {
    var loc = locateTask_(me, taskId), sh = loc.sheet, row = loc.row;
    ensureHeaders_(sh, TASK_HEADERS);
    var col = colMap_(sh);
    var r = sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0];
    if (me.role !== 'admin' && String(r[col['status']]).trim() === 'Done') throw new Error('Task ini sudah disetujui admin, link tidak bisa diubah lagi.');
    var ch = { 'result': value };
    if (noteVal !== undefined) ch['result note'] = noteVal;
    writeObj_(sh, row, ch);
    Object.keys(ch).forEach(function (k) { r[col[k]] = ch[k]; });
    log_(me, 'results', taskId, (results || []).length + ' link');
    return { task: rowTask_(r, null, col, sh, loc.user, row) };
  } finally { unlock_(lock); }
}

function resultsHtml_(t) {
  var note = t.resultNote ? '<div style="margin-top:6px;font-size:13px;color:#545a61;border-left:3px solid #c9d6e0;padding:2px 0 2px 8px;white-space:pre-wrap">' + esc_(String(t.resultNote).replace(/^'/, '')) + '</div>' : '';
  if (!t.results || !t.results.length) return note;
  return note + '<div style="margin-top:6px;font-size:13px">' + t.results.map(function (x) {
    return '<a href="' + esc_(x.url) + '" style="display:inline-block;margin:2px 6px 2px 0;padding:2px 9px;border:1px solid #c9d6e0;border-radius:999px;color:#255473;text-decoration:none">📎 ' + esc_(x.label || resultKind_(x.url)) + '</a>';
  }).join('') + '</div>';
}

function resultKind_(url) {
  var u = String(url).toLowerCase();
  if (u.indexOf('docs.google.com/document') >= 0) return 'Google Docs';
  if (u.indexOf('docs.google.com/spreadsheets') >= 0) return 'Google Sheets';
  if (u.indexOf('docs.google.com/presentation') >= 0) return 'Google Slides';
  if (u.indexOf('docs.google.com/forms') >= 0 || u.indexOf('forms.gle') >= 0) return 'Google Forms';
  if (u.indexOf('drive.google.com') >= 0) return 'Google Drive';
  if (u.indexOf('figma.com') >= 0) return 'Figma';
  if (u.indexOf('canva.com') >= 0) return 'Canva';
  return u.replace(/^https?:\/\/(www\.)?/, '').split('/')[0];
}

// ===================== Alur task Artikel (8 tahap) =====================
var STAGE_NAMES = ['', 'Ditugaskan', 'Menyusun brief', 'Review brief', 'Menulis artikel', 'Review artikel', 'Publish', 'Cek ulang dengan AI', 'Review cek AI', 'Selesai'];
var STAGE_STATUS = ['', 'Backlog', 'On-Progress', 'Review', 'On-Progress', 'Review', 'On-Progress', 'On-Progress', 'Review', 'Done'];
var REVIEW_NEXT = { 3: 4, 5: 6, 8: 9 }, REVIEW_BACK = { 3: 2, 5: 4, 8: 7 };
var REVIEW_LABEL = { 3: 'brief', 5: 'artikel', 8: 'hasil cek AI' };

function typeName_(v) {
  v = String(v || '');
  return /request/i.test(v) ? 'Request' : /sosmed|social/i.test(v) ? 'Sosmed' : /artikel/i.test(v) && !/non/i.test(v) ? 'Artikel' : 'Non-artikel';
}
function isRequestRow_(r, col) { return col['type'] !== undefined && typeName_(r[col['type']]) === 'Request'; }
function isSocialRow_(r, col) { return col['type'] !== undefined && typeName_(r[col['type']]) === 'Sosmed'; }
function isArticleRow_(r, col) {
  var v = col['type'] === undefined ? '' : String(r[col['type']] || '');
  return /artikel/i.test(v) && !/non/i.test(v);
}
function parseStageLog_(v) {
  if (!v) return [];
  try { var a = JSON.parse(String(v)); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}

/** Pindah tahap: catat riwayat (dasar KPI), set status & cap waktu, antrekan sinkron project. */
function setStage_(sh, row, r, col, user, me, stage, extra) {
  var now = new Date(), log = parseStageLog_(r[col['stage log']]);
  if (!log.length) {   // task lama yang baru dijadikan artikel: anggap mulai saat Started At (atau sekarang)
    var t0 = isDate_(r[col['started at']]) ? r[col['started at']] : now;
    log.push({ s: Number(r[col['stage']]) || 1, t: t0.toISOString() });
  }
  log.push({ s: stage, t: now.toISOString(), by: me.username });
  var ch = Object.assign({ 'stage': stage, 'status': STAGE_STATUS[stage], 'stage log': JSON.stringify(log.slice(-80)) }, extra || {});
  if (STAGE_STATUS[stage] === 'Review') ch['review at'] = now;
  if (stage >= 2 && !r[col['started at']]) ch['started at'] = now;
  if (stage === 9) ch['done at'] = now; else if (r[col['done at']]) ch['done at'] = '';
  writeObj_(sh, row, ch);
  Object.keys(ch).forEach(function (k) { if (col[k] !== undefined) r[col[k]] = ch[k]; });
  queueProjectSync_([String(r[col['code']] || '')]);
  return rowTask_(r, null, col, sh, user, row);
}

function briefRowOfTask_(taskId) {
  var sh = sheet_(CFG.BRIEF_SHEET);
  if (!sh || sh.getLastRow() < 2) return null;
  var col = colMap_(sh);
  var cell = sh.getRange(2, col['task id'] + 1, sh.getLastRow() - 1, 1).createTextFinder(String(taskId)).matchEntireCell(true).findNext();
  if (!cell) return null;
  var row = cell.getRow();
  return { sheet: sh, col: col, row: row, brief: rowBrief_(sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0], col, row) };
}
function setBriefStatus_(taskId, status) {
  var f = briefRowOfTask_(taskId);
  if (f) f.sheet.getRange(f.row, f.col['status'] + 1).setValue(status);
}

/** Admin: ubah jenis banyak task sekaligus (Artikel / Non-artikel). Tahap awal artikel ditebak dari status. */
function bulkSetType_(me, ids, type) {
  if (!Array.isArray(ids) || !ids.length) throw new Error('Pilih minimal satu task');
  if (ids.length > 300) throw new Error('Maksimal 300 task sekali ubah');
  if (['Artikel', 'Non-artikel', 'Sosmed', 'Request'].indexOf(type) < 0) throw new Error('Jenis task tidak valid');
  var article = type === 'Artikel';
  var lock = lock_(30000);
  try {
    var out = [], failed = [];
    ids.forEach(function (id) {
      try {
        var loc = locateTask_(me, id), sh = loc.sheet;
        ensureHeaders_(sh, TASK_HEADERS);
        var col = colMap_(sh), r = sh.getRange(loc.row, 1, 1, sh.getLastColumn()).getValues()[0];
        if (typeName_(r[col['type']]) === type) { out.push(rowTask_(r, null, col, sh, loc.user, loc.row)); return; }
        writeObj_(sh, loc.row, { 'type': type });
        r[col['type']] = type;
        var task;
        if (article && !(Number(r[col['stage']]) > 0)) {
          var st = String(r[col['status']]).trim();
          task = setStage_(sh, loc.row, r, col, loc.user, me, st === 'Done' ? 9 : st === 'On-Progress' || st === 'Review' ? 2 : 1);
        } else task = rowTask_(r, null, col, sh, loc.user, loc.row);
        out.push(task);
      } catch (e) { failed.push(id); }
    });
    log_(me, 'bulk-type', '', out.length + ' task → ' + type);
    return { tasks: out, failed: failed };
  } finally { unlock_(lock); }
}

/** Langkah anggota di task Artikel. step: start | submitBrief | submitArticle | publish | submitAiCheck */
function advanceStage_(me, taskId, step, url) {
  var lock = lock_(20000);
  try {
    var loc = locateTask_(me, taskId), sh = loc.sheet, row = loc.row;
    ensureHeaders_(sh, TASK_HEADERS);
    var col = colMap_(sh), r = sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0];
    if (!isArticleRow_(r, col)) throw new Error('Task ini bukan task artikel.');
    var stage = Number(r[col['stage']]) || 1, extra = {}, next;
    var need = function (want, what) { if (stage !== want) throw new Error('Task ini sedang di tahap "' + STAGE_NAMES[stage] + '", bukan tahap ' + what + '. Muat ulang data.'); };
    var cleanUrl = function (u, label) {
      u = String(u || '').trim();
      if (!/^https?:\/\/\S+$/i.test(u) || u.length > 1500) throw new Error(label + ' harus berupa link yang diawali http:// atau https://');
      return u;
    };
    if (step === 'start') { need(1, 'awal'); next = 2; }
    else if (step === 'submitBrief') {
      need(2, 'menyusun brief');
      var f = briefRowOfTask_(taskId);
      if (!f) throw new Error('Buat brief dulu sebelum diajukan.');
      var d = f.brief.data || {}, miss = [];
      if (!String(d.kwMain || '').trim()) miss.push('keyword utama');
      if (!String(d.h1 || '').trim()) miss.push('H1');
      if ((d.competitors || []).filter(function (c) { return c && String(c.url || '').trim(); }).length < MIN_COMPETITORS) miss.push('minimal ' + MIN_COMPETITORS + ' link kompetitor');
      if (!(d.sections || []).some(function (x) { return x && String(x.h2 || '').trim(); })) miss.push('minimal 1 H2');
      if (miss.length) throw new Error('Lengkapi brief dulu: ' + miss.join(', ') + '.');
      var briefLoc = f;
      next = 3;
    } else if (step === 'submitArticle') {
      need(4, 'menulis artikel');
      if (!parseResults_(r[col['result']]).length) throw new Error('Tambahkan link Docs artikel di "Hasil kerja" sebelum mengajukan review.');
      next = 5;
    } else if (step === 'publish') {
      need(6, 'publish'); extra['live url'] = cleanUrl(url, 'URL artikel yang sudah tayang'); next = 7;
    } else if (step === 'submitAiCheck') {
      need(7, 'cek ulang dengan AI'); extra['ai check url'] = cleanUrl(url, 'Link Docs hasil cek AI'); next = 8;
    } else throw new Error('Langkah tidak dikenal');
    var task = setStage_(sh, row, r, col, loc.user, me, next, extra);
    if (step === 'submitBrief') briefLoc.sheet.getRange(briefLoc.row, briefLoc.col['status'] + 1).setValue('Diajukan');   // setelah tahap benar-benar tersimpan
    log_(me, 'stage', taskId, stage + ' → ' + next);
    sysNote_(taskId, me, { start: 'mulai menyusun brief', submitBrief: 'mengajukan review brief', submitArticle: 'mengajukan review artikel', publish: 'mempublikasikan artikel', submitAiCheck: 'mengajukan review cek AI' }[step] || STAGE_NAMES[next]);
    return { task: task };
  } finally { unlock_(lock); }
}

/** Admin: setujui (Done) atau kembalikan (On-Progress + alasan di Catatan) task yang direview. */
function reviewTask_(me, taskId, decision, reason, owner) {
  if (decision !== 'approve' && decision !== 'return') throw new Error('Keputusan review tidak valid');
  var rq = briefRowOfTask_(taskId);
  if (rq && rq.brief.type === 'Request') return requestAction_(me, rq.brief.id, decision, { text: reason });
  var lock = lock_(20000);
  try {
    var loc = locateTask_(me, taskId, owner), sh = loc.sheet, col = loc.col, row = loc.row;
    var r = sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0];
    var now = new Date(), ch = {};
    if (isArticleRow_(r, col)) return reviewArticle_(me, loc, r, decision, reason);
    if (String(r[col['status']]).trim() !== 'Review') throw new Error('Task ini sudah tidak menunggu review (status sekarang: ' + (String(r[col['status']]).trim() || 'Backlog') + '). Data dimuat ulang.');
    if (decision === 'approve') {
      ch['status'] = 'Done'; ch['done at'] = now;
      if (!r[col['review at']]) ch['review at'] = now;
    } else {
      ch['status'] = 'On-Progress'; ch['done at'] = ''; ch['review at'] = '';
      reason = String(reason || '').trim().slice(0, 500);
      var stamp = Utilities.formatDate(now, tz_(), 'd MMM HH:mm');
      var line = '[Dikembalikan ' + stamp + ' oleh ' + me.name + ']' + (reason ? ' ' + reason : '');
      var old = String(r[col['notes']] || '').trim();
      ch['notes'] = old ? old + '\n' + line : line;
    }
    writeObj_(sh, row, ch);
    Object.keys(ch).forEach(function (k) { r[col[k]] = ch[k]; });
    log_(me, 'review-' + decision, taskId, reason || '');
    sysNote_(taskId, me, decision === 'approve' ? 'menyetujui · task selesai (Done)' : 'mengembalikan untuk diperbaiki' + (reason ? ': ' + reason : ''), decision === 'return' ? 'return' : 'approve');
    var task = rowTask_(r, null, col, sh, loc.user, row);
    if (decision === 'return' && loc.user.email && loc.user.active) {
      try {
        MailApp.sendEmail({
          to: loc.user.email, name: 'Project Tracker',
          subject: '↩️ Task dikembalikan: ' + shortTitle_(task.task),
          htmlBody: emailShell_('Halo ' + esc_(loc.user.name) + ',', 'Task berikut <b>dikembalikan</b> oleh ' + esc_(me.name) +
            ' untuk diperbaiki' + (reason ? ':<br><i>' + esc_(reason) + '</i>' : '.') + taskTableHtml_([task]))
        });
      } catch (e) { /* email tidak boleh menggagalkan keputusan */ }
    }
    var brief = null;
    if (task.type === 'Sosmed') {
      brief = mirrorSocialBrief_(taskId, task.status, me);
      if (brief && decision === 'approve') emailSocialDone_(me, brief, task);
    }
    queueProjectSync_([task.code]);
    return brief ? { task: task, brief: brief } : { task: task };
  } finally { unlock_(lock); }
}

/** Review admin untuk task Artikel di tahap 3 (brief), 5 (artikel), 8 (hasil cek AI). */
function reviewArticle_(me, loc, r, decision, reason) {
  var sh = loc.sheet, col = colMap_(sh), row = loc.row, stage = Number(r[col['stage']]) || 0, taskId = String(r[col['task id']]);
  // Status "Review" tapi tahap belum ikut naik (mis. status diubah langsung di spreadsheet): anggap sedang di tahap review berikutnya
  if (!REVIEW_NEXT[stage] && String(r[col['status']]).trim() === 'Review' && REVIEW_NEXT[stage + 1]) stage = stage + 1;
  if (!REVIEW_NEXT[stage]) throw new Error('Task ini sedang di tahap "' + (STAGE_NAMES[stage] || '-') + '", tidak ada yang perlu direview — mungkin sudah diputuskan sebelumnya. Data dimuat ulang.');
  var extra = {}, what = REVIEW_LABEL[stage], next;
  reason = String(reason || '').trim().slice(0, 500);
  if (decision === 'approve') {
    next = REVIEW_NEXT[stage];
    if (stage === 3) setBriefStatus_(taskId, 'Disetujui');
  } else {
    next = REVIEW_BACK[stage];
    var stamp = Utilities.formatDate(new Date(), tz_(), 'd MMM HH:mm');
    var line = '[' + what.charAt(0).toUpperCase() + what.slice(1) + ' dikembalikan ' + stamp + ' oleh ' + me.name + ']' + (reason ? ' ' + reason : '');
    var old = String(r[col['notes']] || '').trim();
    extra['notes'] = old ? old + '\n' + line : line;
    if (stage === 3) setBriefStatus_(taskId, 'Dikembalikan');
  }
  var task = setStage_(sh, row, r, col, loc.user, me, next, extra);
  log_(me, 'review-' + decision, taskId, what + (reason ? ': ' + reason : ''));
  sysNote_(taskId, me, decision === 'approve' ? 'menyetujui ' + what + (stage === 8 ? ' · artikel selesai' : ' · lanjut ' + STAGE_NAMES[next].toLowerCase()) : 'mengembalikan ' + what + (reason ? ': ' + reason : ''), decision === 'return' ? 'return' : 'approve');
  if (loc.user.email && loc.user.active) {
    var subj = decision === 'approve'
      ? (stage === 8 ? '✅ Artikel selesai: ' : '✅ ' + what.charAt(0).toUpperCase() + what.slice(1) + ' disetujui: ') + shortTitle_(task.task)
      : '↩️ ' + what.charAt(0).toUpperCase() + what.slice(1) + ' dikembalikan: ' + shortTitle_(task.task);
    var body = decision === 'approve'
      ? (stage === 8 ? 'Hasil cek AI disetujui ' + esc_(me.name) + '. Task ditandai <b>Done</b>. Terima kasih!' : esc_(what.charAt(0).toUpperCase() + what.slice(1)) + ' disetujui ' + esc_(me.name) + '. Lanjut ke tahap <b>' + esc_(STAGE_NAMES[next]) + '</b>.')
      : esc_(what.charAt(0).toUpperCase() + what.slice(1)) + ' <b>dikembalikan</b> oleh ' + esc_(me.name) + (reason ? ':<br><i>' + esc_(reason) + '</i>' : '.');
    try { MailApp.sendEmail({ to: loc.user.email, name: 'Project Tracker', subject: subj, htmlBody: emailShell_('Halo ' + esc_(loc.user.name) + ',', body + taskTableHtml_([task])) }); }
    catch (e) { /* email tidak boleh menggagalkan keputusan */ }
  }
  return { task: task };
}

/** Menjaga Started At / Done At konsisten dengan status.
 *  stampDoneNow=true: tombol Done ditekan → waktu selesai = sekarang. */
function syncStamps_(sh, row, status, stampDoneNow) {
  if (!row) return;
  var col = colMap_(sh), now = new Date();
  var started = sh.getRange(row, col['started at'] + 1);
  var done = sh.getRange(row, col['done at'] + 1);
  if ((status === 'On-Progress' || status === 'Review') && !started.getValue()) {
    started.setValue(now).setNumberFormat('yyyy-mm-dd hh:mm');
  }
  if (status === 'Done') {
    if (stampDoneNow || !done.getValue()) done.setValue(now).setNumberFormat('yyyy-mm-dd hh:mm');
  } else if (done.getValue()) {
    done.clearContent();
  }
}

function findRowById_(sh, id) {
  var col = colMap_(sh);
  if (sh.getLastRow() < 2) return 0;
  var cell = sh.getRange(2, col['task id'] + 1, sh.getLastRow() - 1, 1)
    .createTextFinder(String(id)).matchEntireCell(true).findNext();
  return cell ? cell.getRow() : 0;
}

function deleteTask_(me, taskId) {
  var lock = lock_(20000);
  try {
    var loc = locateTask_(me, taskId);
    var title = loc.sheet.getRange(loc.row, loc.col['task'] + 1).getValue();
    var code = String(loc.sheet.getRange(loc.row, loc.col['code'] + 1).getValue() || '').trim();
    trashRowEvents_(loc.sheet, loc.row);
    loc.sheet.deleteRow(loc.row);
    log_(me, 'delete-task', taskId, title);
    queueProjectSync_([code]);
    return { ok: true };
  } finally { unlock_(lock); }
}

/** Isi Task ID yang kosong, dan catat Task ID ganda (biasanya baris yang disalin di spreadsheet) untuk dilaporkan. */
function assignMissingIds_(sh, seen) {
  seen = seen || {};
  var col = colMap_(sh);
  if (sh.getLastRow() < 2 || col['task'] === undefined) return;
  var n = sh.getLastRow() - 1;
  var titles = sh.getRange(2, col['task'] + 1, n, 1).getValues();
  var idRange = sh.getRange(2, col['task id'] + 1, n, 1);
  var ids = idRange.getValues();
  var changed = false;
  for (var i = 0; i < n; i++) {
    var id = String(ids[i][0]).trim();
    if (String(titles[i][0]).trim() && !id) { ids[i][0] = newId_(); changed = true; }
    else if (id && String(titles[i][0]).trim()) { if (seen[id]) seen[id].push(sh.getName() + ' baris ' + (i + 2)); else seen[id] = [sh.getName() + ' baris ' + (i + 2)]; }
  }
  if (changed) idRange.setValues(ids);
  ['start time', 'end time'].forEach(function (k) {
    sh.getRange(1, col[k] + 1, sh.getMaxRows(), 1).setNumberFormat('@');
  });
}

function formatTaskRow_(sh, row) {
  var col = colMap_(sh);
  formatDateCells_(sh, row, [col['start date'], col['end date']]);
  sh.getRange(row, col['start time'] + 1).setNumberFormat('@');
  sh.getRange(row, col['end time'] + 1).setNumberFormat('@');
  [col['started at'], col['done at']].forEach(function (c) {
    sh.getRange(row, c + 1).setNumberFormat('yyyy-mm-dd hh:mm');
  });
}

function formatDateCells_(sh, row, cols) {
  cols.forEach(function (c) {
    if (c !== undefined) sh.getRange(row, c + 1).setNumberFormat('d mmmm yyyy');
  });
}

function newId_() {
  return 'T' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase();
}

// ===================== Normalisasi tanggal/jam =====================
var MONTHS_ = {
  jan: 0, january: 0, januari: 0, feb: 1, february: 1, februari: 1, mar: 2, march: 2, maret: 2,
  apr: 3, april: 3, may: 4, mei: 4, jun: 5, june: 5, juni: 5, jul: 6, july: 6, juli: 6,
  aug: 7, august: 7, agu: 7, agustus: 7, agt: 7, sep: 8, sept: 8, september: 8,
  oct: 9, october: 9, okt: 9, oktober: 9, nov: 10, november: 10, dec: 11, december: 11, des: 11, desember: 11
};

function tz_() { return SpreadsheetApp.getActive().getSpreadsheetTimeZone() || Session.getScriptTimeZone(); }

/** Mengembalikan 'yyyy-MM-dd' atau '' (untuk 'TBD', 'Recurring', kosong). */
function normDate_(v) {
  if (isDate_(v)) return Utilities.formatDate(v, tz_(), 'yyyy-MM-dd');
  var s = String(v || '').trim().toLowerCase();
  if (!s) return '';
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + '-' + pad_(m[2]) + '-' + pad_(m[3]);
  m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
  if (m) return m[3] + '-' + pad_(m[2]) + '-' + pad_(m[1]);
  m = s.match(/^(\d{1,2})\s+([a-z]+)\.?\s*(\d{4})?$/);
  if (m && MONTHS_[m[2]] !== undefined) {
    var y = m[3] || Utilities.formatDate(new Date(), tz_(), 'yyyy');
    return y + '-' + pad_(MONTHS_[m[2]] + 1) + '-' + pad_(m[1]);
  }
  return '';
}

function normTime_(v) {
  if (isDate_(v)) return Utilities.formatDate(v, tz_(), 'HH:mm');
  var m = String(v || '').trim().match(/^(\d{1,2})[:.](\d{2})/);
  return m ? pad_(m[1]) + ':' + m[2] : '';
}

function normStamp_(v) {
  if (isDate_(v)) return Utilities.formatDate(v, tz_(), "yyyy-MM-dd'T'HH:mm:ssXXX");
  return '';
}

function toDateCell_(iso) {
  var s = String(iso || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s; // biarkan teks seperti "TBD" / "Recurring"
  return Utilities.parseDate(s, tz_(), 'yyyy-MM-dd');
}


// ===================== Kunci & penulisan aman =====================
/** Kunci antarpermintaan. Bila server sedang sibuk, pesan yang jelas (bukan "Lock timeout"). */
function lock_(ms) {
  var l = LockService.getScriptLock();
  if (!l.tryLock(Math.max(ms || 0, 30000))) throw new Error('Server sedang sibuk menyimpan perubahan lain. Coba lagi beberapa detik lagi.');
  return l;
}
/** Tulis ke spreadsheet dulu (flush) sebelum kunci dilepas, agar permintaan berikutnya membaca data terbaru. */
function unlock_(l) {
  try { SpreadsheetApp.flush(); } catch (e) { /* abaikan */ }
  try { l.releaseLock(); } catch (e) { /* abaikan */ }
}
/** Baris masih berisi task yang sama? (baris bisa bergeser bila task dipindah/dihapus saat pengingat berjalan) */
function sameRow_(sh, row, col, r) {
  if (col['task id'] === undefined) return true;
  var id = String(r[col['task id']] || '');
  return !!id && String(sh.getRange(row, col['task id'] + 1).getValue()) === id;
}
function setReminded_(sh, row, r, col, sent) {
  if (!sameRow_(sh, row, col, r)) return;
  var v = sent.slice(-6).join(',');
  sh.getRange(row, col['reminded'] + 1).setValue(v);
  r[col['reminded']] = v;
}

// ===================== Helper sheet =====================
function sheet_(name) { return SpreadsheetApp.getActive().getSheetByName(name); }

function getOrCreateSheet_(name, headers) {
  var ss = SpreadsheetApp.getActive();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** Tambah header yang belum ada di akhir baris 1 — tidak menggeser kolom lama. */
function ensureHeaders_(sh, headers) {
  var lastCol = Math.max(sh.getLastColumn(), 1);
  var row = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim().toLowerCase(); });
  var missing = headers.filter(function (h) { return row.indexOf(h.toLowerCase()) < 0; });
  if (!missing.length) return;
  var start = row.join('') === '' ? 1 : sh.getLastColumn() + 1;
  if (start + missing.length - 1 > sh.getMaxColumns()) {
    sh.insertColumnsAfter(sh.getMaxColumns(), start + missing.length - 1 - sh.getMaxColumns());
  }
  sh.getRange(1, start, 1, missing.length).setValues([missing]).setFontWeight('bold');
  delete MEMO_.cols[sh.getName()];
}

function colMap_(sh) {
  var name = sh.getName();
  if (MEMO_.cols[name]) return MEMO_.cols[name];
  var row = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0];
  var map = {};
  row.forEach(function (h, i) {
    var k = String(h).trim().toLowerCase();
    if (k && map[k] === undefined) map[k] = i;
  });
  MEMO_.cols[name] = map;
  return map;
}

function appendObj_(sh, obj) {
  var col = colMap_(sh);
  var arr = [];
  for (var i = 0; i < sh.getLastColumn(); i++) arr.push('');
  Object.keys(obj).forEach(function (k) { if (col[k] !== undefined) arr[col[k]] = obj[k]; });
  // cari baris kosong pertama berdasarkan kolom pertama yang terisi (hindari baris format kosong)
  var row = lastDataRow_(sh) + 1;
  sh.getRange(row, 1, 1, arr.length).setValues([arr]);
  return row;
}

/** Tulis beberapa kolom dalam satu baris. Bila dropdown Status di sheet menolak nilai baru (mis. "Review"),
 *  daftar dropdown-nya dilengkapi otomatis lalu penulisan diulang sekali. */
function writeObj_(sh, row, obj) {
  try { writeObjRaw_(sh, row, obj); }
  catch (e) {
    if (obj.status === undefined || !/validation|validasi|aturan/i.test(String(e && e.message))) throw e;
    fixStatusValidation_(sh);
    writeObjRaw_(sh, row, obj);
  }
}
var STATUS_LIST = ['Backlog', 'On-Progress', 'Review', 'Hold', 'On-Hold', 'Done', 'Recurring'];
/** Dropdown kolom Status harus memuat semua status aplikasi (termasuk Review). Warna chip bawaan dropdown tidak bisa diatur dari Apps Script. */
function fixStatusValidation_(sh) {
  var col = colMap_(sh)['status'];
  if (col === undefined || sh.getMaxRows() < 2) return false;
  var rng = sh.getRange(2, col + 1, sh.getMaxRows() - 1, 1), cur = rng.getCell(1, 1).getDataValidation();
  if (!cur) return false;
  var vals = cur.getCriteriaType() === SpreadsheetApp.DataValidationCriteria.VALUE_IN_LIST ? (cur.getCriteriaValues()[0] || []) : [];
  if (STATUS_LIST.every(function (v) { return vals.indexOf(v) >= 0; })) return false;
  var list = vals.concat(STATUS_LIST.filter(function (v) { return vals.indexOf(v) < 0; }));
  rng.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(list, true).setAllowInvalid(false).build());
  return true;
}
function writeObjRaw_(sh, row, obj) {
  var col = colMap_(sh), cells = {};
  Object.keys(obj).forEach(function (k) { if (col[k] !== undefined) cells[col[k]] = obj[k]; });
  var idx = Object.keys(cells).map(Number).sort(function (a, b) { return a - b; });
  for (var i = 0; i < idx.length;) {
    var j = i;
    while (j + 1 < idx.length && idx[j + 1] === idx[j] + 1) j++;
    var vals = [];
    for (var k = i; k <= j; k++) vals.push(cells[idx[k]]);
    sh.getRange(row, idx[i] + 1, 1, vals.length).setValues([vals]);
    i = j + 1;
  }
}

function lastDataRow_(sh) {
  var last = sh.getLastRow();
  if (last < 2) return 1;
  var vals = sh.getRange(1, 1, last, Math.min(sh.getLastColumn(), 3)).getValues();
  for (var i = vals.length - 1; i >= 0; i--) {
    if (vals[i].join('').trim() !== '') return i + 1;
  }
  return 1;
}

function log_(me, action, taskId, detail) {
  try {
    var sh = getOrCreateSheet_(CFG.LOG_SHEET, LOG_HEADERS);
    sh.appendRow([new Date(), me.username, action, taskId || '', detail || '']);
  } catch (e) { /* log tidak boleh menggagalkan aksi */ }
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function bool_(v) { return v === true || String(v).toUpperCase() === 'TRUE' || v === 1; }
function pad_(n) { n = String(n); return n.length < 2 ? '0' + n : n; }
function slug_(s) { return String(s || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, ''); }
function esc_(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
function isDate_(v) { return Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v.getTime()); }

// ===================== Google Calendar & email pengingat =====================
// Setiap task (yang punya tanggal dan penanggung jawab ber-email) dibuat 2 event
// di kalender "Project Tracker" milik pemilik script, dengan penanggung jawab
// sebagai tamu — sehingga muncul di Google Calendar orang itu beserta notifikasinya:
//   ▶ <task>          di jam mulai
//   ⏰ Deadline: <task> berakhir tepat di jam deadline
// Ditambah email: pengingat deadline ≤ 24 jam, email saat lewat deadline,
// dan ringkasan pagi (Senin–Jumat).

function calEnabled_() {
  return PropertiesService.getScriptProperties().getProperty('NOTIF_ON') === '1';
}

/** Jalankan efek samping Calendar tanpa pernah menggagalkan aksi utama. */
function afterChange_(fn) {
  if (!calEnabled_()) return;
  try { fn(); } catch (e) { Logger.log('Calendar: ' + e); }
}

function installNotifications() {
  resetMemo_();
  var props = PropertiesService.getScriptProperties();
  getCalendar_();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['runReminders', 'sendDailyDigest'].indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runReminders').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('sendDailyDigest').timeBased().atHour(CFG.DIGEST_HOUR).everyDays(1).inTimezone(tz_()).create();
  props.setProperty('NOTIF_ON', '1');
  readUsers_().forEach(function (u) { if (u.sheetName) ensureHeaders_(sheet_(u.sheetName), TASK_HEADERS); });
  runReminders();
  var missing = readUsers_().filter(function (u) { return u.sheetName && u.active && !u.email; })
    .map(function (u) { return u.name; });
  var msg = 'Calendar & email pengingat aktif.\n\nCalendar & email disinkronkan otomatis tiap 5 menit. ' +
    'Ringkasan pagi dikirim pukul ' + CFG.DIGEST_HOUR + ':00 (Senin–Jumat).\n\n' +
    'PENTING: Deploy ulang Web App (Deploy > Manage deployments > Edit > New version) agar izin baru berlaku.';
  if (missing.length) msg += '\n\nBelum punya email (isi di aplikasi > Pengguna, atau kolom Email di tab Users):\n• ' + missing.join('\n• ');
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { Logger.log(msg); }
}

function disableNotifications() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['runReminders', 'sendDailyDigest'].indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  PropertiesService.getScriptProperties().setProperty('NOTIF_ON', '0');
  try { SpreadsheetApp.getUi().alert('Pengingat dimatikan. Event yang sudah ada di Calendar tidak dihapus.'); } catch (e) { /* trigger */ }
}

function getCalendar_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('CAL_ID');
  var cal = id ? CalendarApp.getCalendarById(id) : null;
  if (!cal) {
    cal = CalendarApp.createCalendar(CFG.CAL_NAME, {
      summary: 'Jadwal task dari Project Tracker — dibuat otomatis, jangan diedit manual.',
      color: CalendarApp.Color.TEAL
    });
    props.setProperty('CAL_ID', cal.getId());
  }
  return cal;
}

function rememberAppUrl_(url) {
  if (!url || !/^https:\/\/[^\s]+$/.test(url)) return;
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('APP_URL') !== url) props.setProperty('APP_URL', url);
}
function appUrl_() { return PropertiesService.getScriptProperties().getProperty('APP_URL') || ''; }

function cleanEmail_(e) {
  e = String(e || '').trim().toLowerCase();
  if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Error('Format email tidak valid: ' + e);
  return e;
}

function setMyEmail_(me, email) {
  var lock = lock_(20000);
  try {
    var sh = sheet_(CFG.USERS_SHEET);
    ensureHeaders_(sh, USER_HEADERS);
    sh.getRange(me.row, colMap_(sh)['email'] + 1).setValue(cleanEmail_(email));
    invalidateUsers_();
    var u = findUser_(me.username);
    return { user: publicUser_(u) };
  } finally { unlock_(lock); }
}

/** Waktu mulai & deadline (Date) sesuai zona waktu spreadsheet; jam default 09:00 / 18:00. */
function taskTimes_(t) {
  var tz = tz_();
  var at = function (d, time, def) {
    return d ? Utilities.parseDate(d + ' ' + (time || def), tz, 'yyyy-MM-dd HH:mm') : null;
  };
  return { start: at(t.startDate, t.startTime, '09:00'), end: at(t.endDate, t.endTime, '18:00') };
}

function wantsReminders_(t) {
  return ['Done', 'Hold', 'Recurring', 'Review'].indexOf(t.status) < 0;
}

function syncRow_(sh, row, user) {
  if (!row) return;
  var col = colMap_(sh);
  var r = sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0];
  syncValues_(sh, row, r, col, user, getCalendar_());
}

function syncSheet_(user) {
  var sh = sheet_(user.sheetName);
  if (!sh || sh.getLastRow() < 2) return;
  ensureHeaders_(sh, TASK_HEADERS);
  var col = colMap_(sh), cal = getCalendar_();
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  vals.forEach(function (r, i) { syncValues_(sh, i + 2, r, col, user, cal); });
}

/** Membuat/menghapus event Calendar untuk satu baris bila datanya berubah. */
function syncValues_(sh, row, r, col, user, cal) {
  if (col['cal sync'] === undefined) return;
  var t = rowTask_(r, null, col, sh, user, row);
  var curSig = String(r[col['cal sync']] || '');
  var ids = [String(r[col['cal start id']] || ''), String(r[col['cal due id']] || '')];
  var tm = t ? taskTimes_(t) : {};
  var sig = calSig_(t, user, tm);
  if (sig === curSig) return;

  ids.forEach(function (id) { deleteEvent_(cal, id); });
  var newIds = sig ? calEvents_(cal, t, user, tm) : ['', ''];
  if (!sameRow_(sh, row, col, r)) { newIds.forEach(function (id) { deleteEvent_(cal, id); }); return; }   // baris bergeser → ulangi di putaran berikut
  writeObj_(sh, row, { 'cal start id': newIds[0], 'cal due id': newIds[1], 'cal sync': sig });
}
/** Tanda isi event: berubah → event dibuat ulang. Kosong = tidak perlu event. */
function calSig_(t, user, tm) {
  var want = t && user && user.active && user.email && wantsReminders_(t) && (tm.start || tm.end);
  return want ? [user.email, t.code, t.task, tm.start ? tm.start.getTime() : '', tm.end ? tm.end.getTime() : ''].join('|') : '';
}
/** Buat event ▶ mulai & ⏰ deadline; hasil [idMulai, idDeadline]. */
function calEvents_(cal, t, user, tm) {
  var newIds = ['', ''];
  {
    var label = (t.code ? '[' + t.code + '] ' : '') + t.task;
    var desc = 'Penanggung jawab: ' + user.name +
      (tm.start ? '\nMulai: ' + Utilities.formatDate(tm.start, tz_(), 'EEE, d MMM yyyy HH:mm') : '') +
      (tm.end ? '\nDeadline: ' + Utilities.formatDate(tm.end, tz_(), 'EEE, d MMM yyyy HH:mm') : '') +
      (t.notes ? '\nCatatan: ' + t.notes : '') +
      (appUrl_() ? '\n\nTandai selesai di Project Tracker: ' + appUrl_() : '');
    var opts = { description: desc, guests: user.email, sendInvites: CFG.SEND_INVITES };
    if (tm.start && (!tm.end || tm.start < tm.end)) {
      var se = new Date(tm.start.getTime() + CFG.START_EVENT_MIN * 60000);
      if (tm.end && se > tm.end) se = tm.end;
      var ev1 = cal.createEvent('▶ ' + label, tm.start, se, opts);
      ev1.removeAllReminders(); // pengingat di kalender pemilik script tidak perlu
      newIds[0] = ev1.getId();
    }
    if (tm.end) {
      var ds = new Date(tm.end.getTime() - CFG.DUE_EVENT_MIN * 60000);
      var ev2 = cal.createEvent('⏰ Deadline: ' + label, ds, tm.end, opts);
      ev2.removeAllReminders();
      newIds[1] = ev2.getId();
    }
  }
  return newIds;
}

function deleteEvent_(cal, id) {
  if (!id) return;
  try { var ev = cal.getEventById(id); if (ev) ev.deleteEvent(); } catch (e) { /* sudah terhapus */ }
}

/** Simpan ID event dari baris yang akan dihapus; dihapus dari Calendar oleh trigger berikutnya. */
function trashRowEvents_(sh, row) {
  if (!calEnabled_()) return;
  var col = colMap_(sh);
  if (col['cal start id'] === undefined) return;
  var ids = [sh.getRange(row, col['cal start id'] + 1).getValue(), sh.getRange(row, col['cal due id'] + 1).getValue()]
    .map(String).filter(function (x) { return x && x !== 'undefined'; });
  if (!ids.length) return;
  var props = PropertiesService.getScriptProperties();
  var list = JSON.parse(props.getProperty('CAL_TRASH') || '[]').concat(ids).slice(-300);
  props.setProperty('CAL_TRASH', JSON.stringify(list));
}

function emptyCalTrash_(cal) {
  var props = PropertiesService.getScriptProperties();
  var list = JSON.parse(props.getProperty('CAL_TRASH') || '[]');
  if (!list.length) return;
  list.forEach(function (id) { deleteEvent_(cal, id); });
  props.setProperty('CAL_TRASH', '[]');
}

function deleteRowEvents_(sh, row) {
  var col = colMap_(sh);
  if (col['cal start id'] === undefined) return;
  var cal = getCalendar_();
  deleteEvent_(cal, String(sh.getRange(row, col['cal start id'] + 1).getValue() || ''));
  deleteEvent_(cal, String(sh.getRange(row, col['cal due id'] + 1).getValue() || ''));
}

/** Trigger 15 menit: sinkron Calendar (termasuk edit langsung di sheet) + email pengingat. */
function runReminders() {
  resetMemo_();
  if (!calEnabled_() || fbMode_()) return;   // setelah peralihan: runFbAutomation yang bekerja
  // Tidak memegang kunci global selama sinkron Calendar (bisa lama) supaya simpan/acc anggota & admin tidak tertahan.
  // Penulisan per baris dicek ulang Task ID-nya (sameRow_). Putaran yang tumpang-tindih dicegah dengan penanda waktu.
  var props = PropertiesService.getScriptProperties(), running = Number(props.getProperty('REM_RUNNING') || 0);
  if (running && Date.now() - running < 6 * 60000) return;
  props.setProperty('REM_RUNNING', String(Date.now()));
  try {
    var cal = getCalendar_(), now = new Date(), newReviews = [];
    emptyCalTrash_(cal);
    personSheets_().forEach(function (p) {
      var sh = p.sheet;
      if (sh.getLastRow() < 2) return;
      ensureHeaders_(sh, TASK_HEADERS);
      var col = colMap_(sh);
      var vals = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
      var old = now.getTime() - 14 * 864e5;
      vals.forEach(function (r, i) {
        try {
          // task Done > 14 hari: event Calendar-nya sudah dihapus, tidak ada pengingat → lewati agar cepat
          if (String(r[col['status']]).trim() === 'Done' && isDate_(r[col['done at']]) && r[col['done at']].getTime() < old && !r[col['cal start id']] && !r[col['cal due id']]) return;
          syncValues_(sh, i + 2, r, col, p.user, cal);
          emailReminder_(sh, i + 2, r, col, p.user, now);
          collectReview_(sh, i + 2, r, col, p.user, newReviews);
        } catch (e) { Logger.log(sh.getName() + ' baris ' + (i + 2) + ': ' + e); }
      });
    });
    if (newReviews.length) emailReviewsToAdmins_(newReviews);
    var lock = LockService.getScriptLock();
    if (lock.tryLock(10000)) {
      try {
        props.deleteProperty('PROJ_SYNC');
        if (syncProjectStatus_(null).length) dataCacheClear_();   // semua project, termasuk perubahan yang diketik langsung di spreadsheet
      } finally { unlock_(lock); }
    }
  } finally { props.deleteProperty('REM_RUNNING'); }
}

/** Catat task Review yang belum diberitahukan ke admin (sekali per pengajuan). */
function collectReview_(sh, row, r, col, user, out) {
  if (col['reminded'] === undefined || col['review at'] === undefined) return;
  if (String(r[col['status']]).trim() !== 'Review' || !isDate_(r[col['review at']])) return;
  if (isRequestRow_(r, col)) return;   // request disetujui pembuatnya, bukan admin
  var key = 'review|' + r[col['review at']].getTime();
  var sent = String(r[col['reminded']] || '').split(',').filter(String);
  if (sent.indexOf(key) >= 0) return;
  out.push(rowTask_(r, null, col, sh, user, row));
  sent.push(key);
  setReminded_(sh, row, r, col, sent);
}

function emailReviewsToAdmins_(tasks) {
  readUsers_().filter(function (u) { return u.role === 'admin' && u.email && u.active; }).forEach(function (a) {
    try {
      MailApp.sendEmail({
        to: a.email, name: 'Project Tracker',
        subject: '🔎 ' + tasks.length + ' task menunggu review',
        htmlBody: emailShell_('Halo ' + esc_(a.name) + ',', 'Task berikut diajukan untuk direview. Buka menu <b>Review</b> di Project Tracker untuk menyetujui atau mengembalikan.' + taskTableHtml_(tasks, true))
      });
    } catch (e) { Logger.log('Email review: ' + e); }
  });
}

function emailReminder_(sh, row, r, col, user, now) {
  if (!user.email || !user.active || col['reminded'] === undefined) return;
  var t = rowTask_(r, null, col, sh, user, row);
  if (!t || !wantsReminders_(t)) return;
  var end = taskTimes_(t).end;
  if (!end) return;
  var endKey = Utilities.formatDate(end, tz_(), "yyyy-MM-dd'T'HH:mm");
  var left = end.getTime() - now.getTime();
  var key = null, subject = null, intro = null;
  if (left > 0 && left <= CFG.EMAIL_DUE_HOURS * 36e5) {
    key = 'due|' + endKey;
    subject = '⏰ Deadline ' + humanLeft_(left) + ' lagi: ' + shortTitle_(t.task);
    intro = 'Task berikut akan mencapai deadline dalam <b>' + humanLeft_(left) + '</b>.';
  } else if (left <= 0 && -left < 48 * 36e5) {
    key = 'overdue|' + endKey;
    subject = '⚠️ Lewat deadline: ' + shortTitle_(t.task);
    intro = 'Task berikut sudah <b>melewati deadline</b> dan belum ditandai Done.';
  }
  if (!key) return;
  var sent = String(r[col['reminded']] || '').split(',').filter(String);
  if (sent.indexOf(key) >= 0) return;
  MailApp.sendEmail({
    to: user.email, subject: subject, name: 'Project Tracker',
    htmlBody: emailShell_('Halo ' + esc_(user.name) + ',', intro + taskTableHtml_([t]))
  });
  sent.push(key);
  setReminded_(sh, row, r, col, sent);
}

/** Trigger harian: ringkasan pagi untuk setiap orang + rekap tim untuk admin. */
function sendDailyDigest() {
  resetMemo_();
  if (!calEnabled_()) return;
  if (fbMode_()) return fbDailyDigest_();
  var tz = tz_(), now = new Date();
  var dow = Number(Utilities.formatDate(now, tz, 'u')); // 1=Senin … 7=Minggu
  if (dow >= 6) return;
  var today = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  var teamOverdue = [];
  personSheets_().forEach(function (p) {
    var open = readTaskSheet_(p.sheet, p.user).filter(wantsReminders_);
    var overdue = open.filter(function (t) { var e = taskTimes_(t).end; return e && e < now; });
    var dueToday = open.filter(function (t) { return t.endDate === today && overdue.indexOf(t) < 0; });
    var startToday = open.filter(function (t) { return t.startDate === today && t.endDate !== today && t.status !== 'On-Progress'; });
    teamOverdue = teamOverdue.concat(overdue);
    if (!p.user.email || !p.user.active || !(overdue.length + dueToday.length + startToday.length)) return;
    var body = '';
    if (overdue.length) body += '<h3 style="color:#c93636;margin:18px 0 6px">Terlambat (' + overdue.length + ')</h3>' + taskTableHtml_(overdue);
    if (dueToday.length) body += '<h3 style="margin:18px 0 6px">Deadline hari ini (' + dueToday.length + ')</h3>' + taskTableHtml_(dueToday);
    if (startToday.length) body += '<h3 style="margin:18px 0 6px">Mulai hari ini (' + startToday.length + ')</h3>' + taskTableHtml_(startToday);
    MailApp.sendEmail({
      to: p.user.email, name: 'Project Tracker',
      subject: '☀️ Task hari ini: ' + dueToday.length + ' deadline' + (overdue.length ? ', ' + overdue.length + ' terlambat' : ''),
      htmlBody: emailShell_('Selamat pagi, ' + esc_(p.user.name) + '!', body)
    });
  });
  if (!teamOverdue.length) return;
  readUsers_().filter(function (u) { return u.role === 'admin' && u.email && u.active; }).forEach(function (a) {
    MailApp.sendEmail({
      to: a.email, name: 'Project Tracker',
      subject: '📋 Rekap tim: ' + teamOverdue.length + ' task terlambat',
      htmlBody: emailShell_('Rekap pagi tim', 'Task yang melewati deadline dan belum Done:' + taskTableHtml_(teamOverdue, true))
    });
  });
}

function taskTableHtml_(tasks, withOwner) {
  var td = 'style="padding:8px 10px;border-bottom:1px solid #e3e4df;vertical-align:top"';
  var rows = tasks.map(function (t) {
    var tm = taskTimes_(t);
    return '<tr>' + (withOwner ? '<td ' + td + '><b>' + esc_(t.ownerName) + '</b></td>' : '') +
      '<td ' + td + '>' + (t.code ? '<span style="font-family:monospace;background:#f1f2ef;padding:1px 6px;border-radius:8px">' + esc_(t.code) + '</span> ' : '') +
      (/^https?:\/\//.test(t.task) ? '<a href="' + esc_(t.task) + '">' + esc_(t.task.replace(/^https?:\/\/(www\.)?/, '')) + '</a>' : esc_(t.task)) +
      (t.type === 'Artikel' && t.stage ? '<div style="font-size:12px;color:#2f6f9e;margin-top:3px">Tahap ' + t.stage + ' · ' + esc_(STAGE_NAMES[t.stage] || '') + (t.liveUrl ? ' · <a href="' + esc_(t.liveUrl) + '">URL live</a>' : '') + (t.aiCheckUrl ? ' · <a href="' + esc_(t.aiCheckUrl) + '">Hasil cek AI</a>' : '') + '</div>' : '') +
      resultsHtml_(t) + '</td>' +
      '<td ' + td + ' nowrap>' + (tm.end ? Utilities.formatDate(tm.end, tz_(), 'd MMM, HH:mm') : '–') + '</td></tr>';
  }).join('');
  return '<table style="border-collapse:collapse;width:100%;font-size:14px;margin-top:8px">' +
    '<tr style="color:#8a8c90;font-size:12px;text-align:left">' + (withOwner ? '<th style="padding:6px 10px">PIC</th>' : '') +
    '<th style="padding:6px 10px">Task</th><th style="padding:6px 10px">Deadline</th></tr>' + rows + '</table>';
}

function emailShell_(greeting, body) {
  var url = appUrl_();
  return '<div style="font-family:Segoe UI,Arial,sans-serif;color:#17181a;max-width:620px">' +
    '<p style="font-size:15px">' + greeting + '</p>' + body +
    (url ? '<p style="margin-top:22px"><a href="' + esc_(url) + '" style="background:#255473;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:600">Buka Project Tracker</a></p>' : '') +
    '<p style="color:#8a8c90;font-size:12px;margin-top:22px">Email otomatis dari Project Tracker.</p></div>';
}

function humanLeft_(ms) {
  var min = Math.round(ms / 60000);
  if (min < 60) return min + ' menit';
  if (min < 48 * 60) return Math.round(min / 60) + ' jam';
  return Math.round(min / 1440) + ' hari';
}
function shortTitle_(s) {
  s = String(s).replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
  return s.length > 70 ? s.slice(0, 67) + '…' : s;
}


// ===================== Brief artikel =====================
var BRIEF_TYPES = ['Informasional', 'Consideration', 'Conversion'];   // jenis konten
var MIN_COMPETITORS = 2;
var BRIEF_MAX_CHARS = 45000;   // satu sel Sheets maksimal 50.000 karakter

function briefSheet_() {
  var sh = getOrCreateSheet_(CFG.BRIEF_SHEET, BRIEF_HEADERS);
  ensureHeaders_(sh, BRIEF_HEADERS);
  return sh;
}

function safeCell_(v) { v = String(v == null ? '' : v); return /^[=+\-@]/.test(v) ? "'" + v : v; }

function readBriefs_() {
  var sh = sheet_(CFG.BRIEF_SHEET);
  if (!sh || sh.getLastRow() < 2) return [];
  var col = colMap_(sh);
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  var out = [];
  vals.forEach(function (r, i) { var b = rowBrief_(r, col, i + 2); if (b) out.push(b); });
  return out;
}

function rowBrief_(r, col, row) {
  var g = function (k) { return col[k] === undefined ? '' : r[col[k]]; };
  var id = String(g('brief id') || '').trim();
  if (!id) return null;
  var data = {};
  try { data = JSON.parse(String(g('data') || '{}')) || {}; } catch (e) { data = {}; }
  return {
    id: id, row: row, taskId: String(g('task id') || '').trim(), owner: String(g('owner') || ''),
    createdBy: String(g('created by') || ''), type: String(g('type') || 'Informasional'),
    status: String(g('status') || 'Draft'),
    keyword: String(g('keyword') || '').replace(/^'(?=[=+\-@])/, ''),
    title: String(g('title') || '').replace(/^'(?=[=+\-@])/, ''),
    data: data, docUrl: String(g('doc url') || ''),
    createdAt: normStamp_(g('created at')), updatedAt: normStamp_(g('updated at')), updatedBy: String(g('updated by') || ''),
    statusAt: normStamp_(g('status at'))
  };
}

/** Ringkasan brief untuk daftar (isi lengkap diambil saat brief dibuka). */
function briefSummary_(b) {
  if (b.type === 'Sosmed') return socialSummary_(b);
  if (b.type === 'Request') return requestSummary_(b);
  var d = b.data || {}, filled = function (x) { return String(x == null ? '' : x).trim() !== ''; };
  var nH2 = Array.isArray(d.sections) ? d.sections.filter(function (x) { return x && filled(x.h2); }).length
    : (d.outline || []).filter(function (o) { return o && o.level !== 1 && o.level !== 3 && filled(o.heading); }).length;
  return {
    id: b.id, row: b.row, taskId: b.taskId, owner: b.owner, createdBy: b.createdBy, type: b.type, status: b.status,
    keyword: b.keyword, title: b.title, docUrl: b.docUrl, createdAt: b.createdAt, updatedAt: b.updatedAt, updatedBy: b.updatedBy, summary: true,
    data: { kwMain: d.kwMain || '', h1: d.h1 || '', contentType: d.contentType || '', wordEst: d.wordEst || '', ctaPage: d.ctaPage || '',
      nH2: nH2, nComp: (d.competitors || []).filter(function (x) { return x && filled(x.url); }).length,
      nFaq: (d.faq || []).filter(function (x) { return x && filled(typeof x === 'string' ? x : x.q); }).length, nSecondary: (d.kwSecondary || []).length }
  };
}

function findBrief_(id) {
  var sh = briefSheet_(), col = colMap_(sh);
  if (!id || sh.getLastRow() < 2) throw new Error('Brief tidak ditemukan');
  var cell = sh.getRange(2, col['brief id'] + 1, sh.getLastRow() - 1, 1)
    .createTextFinder(String(id)).matchEntireCell(true).findNext();
  if (!cell) throw new Error('Brief tidak ditemukan (mungkin sudah dihapus). Muat ulang data.');
  var row = cell.getRow();
  return { sheet: sh, col: col, row: row, brief: rowBrief_(sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0], col, row) };
}

/** Admin, atau pemilik task yang terhubung saat ini. */
function assertBriefEditor_(me, brief) {
  if (me.role === 'admin') return;
  if (brief.type === 'Sosmed' && brief.createdBy === me.username) return;
  if (brief.type === 'Sosmed' && !brief.taskId) throw new Error('Hanya pembuat brief dan admin yang bisa mengubah brief ini.');
  try { locateTask_(me, brief.taskId); }
  catch (e) { throw new Error('Hanya pemilik task dan admin yang bisa mengubah brief ini.'); }
}

function cleanBriefData_(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('Format brief tidak valid');
  var json = JSON.stringify(d);
  if (json.length > BRIEF_MAX_CHARS) throw new Error('Isi brief terlalu panjang (' + json.length + ' karakter, maksimal ' + BRIEF_MAX_CHARS + '). Ringkas beberapa bagian.');
  return json;
}

function saveBrief_(me, b) {
  b = b || {};
  if (b.type === 'Sosmed') return saveSocialBrief_(me, b);
  var type = BRIEF_TYPES.indexOf(b.type) >= 0 ? b.type : 'Informasional';
  var status = 'Draft';   // status brief diatur oleh tahap task (Diajukan / Disetujui / Dikembalikan)
  var json = cleanBriefData_(b.data || {});
  var d = b.data || {};
  var lock = lock_(20000);
  try {
    var loc = locateTask_(me, b.taskId);   // anggota hanya bisa memilih task miliknya
    var trow = loc.sheet.getRange(loc.row, 1, 1, loc.sheet.getLastColumn()).getValues()[0];
    if (isArticleRow_(trow, loc.col) && me.role !== 'admin' && (Number(trow[loc.col['stage']]) || 1) >= 3) {
      throw new Error('Brief sudah diajukan ke admin, jadi tidak bisa diubah lagi. Minta admin mengembalikannya bila perlu revisi.');
    }
    var sh = briefSheet_(), col = colMap_(sh), now = new Date();
    var dupRow = sh.getLastRow() < 2 ? null : sh.getRange(2, col['task id'] + 1, sh.getLastRow() - 1, 1)
      .createTextFinder(String(b.taskId)).matchEntireCell(true).findAll()
      .filter(function (c) { return String(sh.getRange(c.getRow(), col['brief id'] + 1).getValue()) !== String(b.id || ''); })[0];
    if (dupRow) throw new Error('Task ini sudah punya brief. Buka brief yang ada dari menu Brief.');
    var obj = {
      'task id': String(b.taskId), 'owner': loc.user.username, 'type': type,
      'keyword': safeCell_(String(d.kwMain || '').slice(0, 200)), 'title': safeCell_(String(d.h1 || '').slice(0, 300)),
      'data': json, 'updated at': now, 'updated by': me.username
    };
    var id = b.id, row;
    if (id) {
      var f = findBrief_(id);
      if (f.brief.type === 'Sosmed' || f.brief.type === 'Request') throw new Error('Brief ini disimpan lewat editornya sendiri.');
      assertBriefEditor_(me, f.brief);
      if (b.baseUpdatedAt && f.brief.updatedAt && b.baseUpdatedAt !== f.brief.updatedAt) {
        throw new Error('Brief ini baru saja diubah oleh ' + (f.brief.updatedBy || 'orang lain') + '. Muat ulang supaya perubahannya tidak tertimpa.');
      }
      row = f.row;
      writeObj_(sh, row, obj);
    } else {
      id = 'BR' + newId_().replace(/^T/, '');
      obj['brief id'] = id; obj['created by'] = me.username; obj['created at'] = now; obj['status'] = status;
      row = appendObj_(sh, obj);
    }
    if (!b.id) {
      log_(me, 'create-brief', b.taskId, id + ' ' + (d.kwMain || ''));
      if (isArticleRow_(trow, loc.col) && (Number(trow[loc.col['stage']]) || 1) === 1) setStage_(loc.sheet, loc.row, trow, colMap_(loc.sheet), loc.user, me, 2);
    }   // simpan otomatis tidak dicatat agar cepat
    return { brief: rowBrief_(sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0], colMap_(sh), row) };
  } finally { unlock_(lock); }
}

function deleteBrief_(me, id) {
  var pre = findBrief_(id).brief;
  if (pre.type === 'Sosmed' || pre.type === 'Request') return deleteSocialBrief_(me, pre);
  var lock = lock_(20000);
  try {
    var f = findBrief_(id);
    assertBriefEditor_(me, f.brief);
    f.sheet.deleteRow(f.row);
    log_(me, 'delete-brief', f.brief.taskId, id);
    return { ok: true };
  } finally { unlock_(lock); }
}

// ---------- ekspor ke Google Doc ----------
function briefFolder_() {
  var props = PropertiesService.getScriptProperties(), fid = props.getProperty('BRIEF_FOLDER_ID');
  if (fid) { try { return DriveApp.getFolderById(fid); } catch (e) { /* folder dihapus → buat lagi */ } }
  var it = DriveApp.getFoldersByName(CFG.BRIEF_FOLDER);
  var folder = it.hasNext() ? it.next() : DriveApp.createFolder(CFG.BRIEF_FOLDER);
  props.setProperty('BRIEF_FOLDER_ID', folder.getId());
  return folder;
}

function exportBriefDoc_(me, id) {
  var f = findBrief_(id), b = f.brief;
  if (b.type === 'Sosmed') throw new Error('Google Doc hanya untuk brief artikel.');
  assertBriefEditor_(me, b);
  var task = null;
  try { var loc = locateTask_({ role: 'admin' }, b.taskId); task = rowTask_(loc.sheet.getRange(loc.row, 1, 1, loc.sheet.getLastColumn()).getValues()[0], null, loc.col, loc.sheet, loc.user, loc.row); }
  catch (e) { /* task sudah dihapus: tetap ekspor */ }
  var name = 'Brief — ' + (b.keyword || b.title || b.id) + (task && task.code ? ' [' + task.code + ']' : '');
  var doc = null;
  if (b.docUrl) { try { doc = DocumentApp.openByUrl(b.docUrl); doc.setName(name); } catch (e) { doc = null; } }
  if (!doc) {
    doc = DocumentApp.create(name);
    try { DriveApp.getFileById(doc.getId()).moveTo(briefFolder_()); } catch (e) { Logger.log('Pindah folder: ' + e); }
  }
  writeBriefDoc_(doc, b, task);
  doc.saveAndClose();
  var file = DriveApp.getFileById(doc.getId());
  [task && findUser_(task.owner), findUser_(b.createdBy), me].forEach(function (u) {
    if (u && u.email) { try { file.addEditor(u.email); } catch (e) { Logger.log('Bagikan ke ' + u.email + ': ' + e); } }
  });
  var url = doc.getUrl ? doc.getUrl() : file.getUrl();
  writeObj_(f.sheet, f.row, { 'doc url': url });
  log_(me, 'brief-doc', b.taskId, id);
  return { url: url, brief: rowBrief_(f.sheet.getRange(f.row, 1, 1, f.sheet.getLastColumn()).getValues()[0], f.col, f.row) };
}

function writeBriefDoc_(doc, b, task) {
  var d = b.data || {}, body = doc.getBody(), H = DocumentApp.ParagraphHeading;
  body.clear();
  var txt = function (v) { return String(v == null ? '' : v).trim(); };
  var para = function (label, v) {
    v = txt(v); if (!v) return;
    var p = body.appendParagraph(label + ': ' + v);
    p.editAsText().setBold(0, label.length, true);
  };
  var head = function (t, lvl) { body.appendParagraph(t).setHeading(lvl || H.HEADING2); };
  var table = function (header, rows) {
    rows = rows.filter(function (r) { return r.some(function (c) { return txt(c); }); });
    if (!rows.length) return;
    var t = body.appendTable([header].concat(rows.map(function (r) { return r.map(txt); })));
    for (var i = 0; i < header.length; i++) t.getCell(0, i).editAsText().setBold(true);
  };
  body.appendParagraph(txt(d.h1) || txt(b.keyword) || 'Brief artikel').setHeading(H.TITLE);
  body.appendParagraph([txt(d.contentType), b.status, txt(d.wordEst) ? '±' + txt(d.wordEst) + ' kata' : '',
    task ? 'Task: ' + (task.code ? task.code + ' ' : '') + task.task + ' · ' + task.ownerName + (task.endDate ? ' · Deadline ' + task.endDate : '') : '']
    .filter(String).join(' · ')).setHeading(H.SUBTITLE);

  head('Keyword');
  para('Keyword utama', d.kwMain); para('Keyword turunan', (d.kwSecondary || []).join(', '));
  head('Analisis kompetitor');
  table(['Link kompetitor', 'Insight'], (d.competitors || []).map(function (c) { return [c.url, c.insight]; }));
  head('H1, jenis konten & meta');
  para('H1', d.h1); para('Jenis konten', d.contentType); para('Estimasi jumlah kata', d.wordEst);
  para('Meta title', d.metaTitle); para('Meta description', d.metaDesc);
  head('Struktur artikel');
  if (txt(d.intro)) { head('Introduction', H.HEADING3); para('Poin pembahasan', d.intro); }
  (d.sections || []).forEach(function (s) {
    if (!txt(s.h2) && !txt(s.points)) return;
    head('H2 · ' + (txt(s.h2) || '(tanpa judul)'), H.HEADING3);
    para('Poin pembahasan', s.points);
    (s.h3 || []).forEach(function (h) {
      if (!txt(h.title) && !txt(h.points)) return;
      var p = body.appendParagraph('H3 · ' + txt(h.title) + (txt(h.points) ? ' — ' + txt(h.points) : ''));
      p.setIndentStart(24);
    });
    var src = (s.sources || []).filter(function (x) { return txt(x); });
    if (src.length) para('Source', src.join(' · '));
  });
  head('CTA');
  para('Ke halaman produk', d.ctaPage); para('Teks / ajakan', d.ctaText);
  head('Link');
  table(['Internal link', 'Anchor text'], (d.internalLinks || []).map(function (l) { return [l.url, l.anchor]; }));
  table(['External link', 'Anchor text'], (d.externalLinks || []).map(function (l) { return [l.url, l.anchor]; }));
  head('FAQ');
  (d.faq || []).forEach(function (f) {
    if (!txt(f.q)) return;
    var p = body.appendParagraph(txt(f.q)); p.editAsText().setBold(true);
    if (txt(f.a)) body.appendParagraph(txt(f.a));
  });
  head('Extra feature');
  para('Fitur', (d.extras || []).join(', ')); para('Catatan', d.extraNote);
}


// ===================== Brief sosmed =====================
// Siapa pun boleh membuat. "Tugaskan" membuat task berjenis Sosmed di tab penanggung jawab
// (alur biasa: Mulai → Ajukan review → admin Setujui = Done). Status brief mengikuti task-nya.
var SOCIAL_FORMATS = ['Carousel', 'Video'];
var SOCIAL_STATUS = { 'Backlog': 'Ditugaskan', 'On-Progress': 'Dikerjakan', 'Review': 'Direview', 'Hold': 'Ditunda', 'Done': 'Selesai', 'Recurring': 'Dikerjakan' };

function asAdmin_(me) { return { role: 'admin', username: me.username, name: me.name, sheetName: me.sheetName }; }

function readTaskById_(id) {
  if (!id) return null;
  try {
    var loc = locateTask_({ role: 'admin' }, id);
    var r = loc.sheet.getRange(loc.row, 1, 1, loc.sheet.getLastColumn()).getValues()[0];
    return { loc: loc, r: r, task: rowTask_(r, null, loc.col, loc.sheet, loc.user, loc.row) };
  } catch (e) { return null; }
}

function socialSummary_(b) {
  var d = b.data || {}, slides = d.slides || [], scenes = d.scenes || [];
  var dur = scenes.reduce(function (s, x) { return s + (Number(x && x.dur) || 0); }, 0);
  var nm = function (u) { var x = u ? findUser_(u) : null; return x ? x.name : (u || ''); };
  return {
    id: b.id, row: b.row, taskId: b.taskId, owner: b.owner, createdBy: b.createdBy, type: b.type, status: b.status,
    keyword: b.keyword, title: b.title, docUrl: '', createdAt: b.createdAt, updatedAt: b.updatedAt, updatedBy: b.updatedBy, statusAt: b.statusAt, summary: true,
    ownerName: nm(b.owner), createdByName: nm(b.createdBy),
    data: { format: d.format || 'Carousel', title: d.title || '', platforms: d.platforms || [], sizes: d.sizes || [],
      nSlides: slides.length, nScenes: scenes.length, dur: dur, assign: d.assign || null }
  };
}

/** Status brief sosmed mengikuti status task-nya. Mengembalikan ringkasan brief (atau null). */
function mirrorSocialBrief_(taskId, status, me) {
  var f = briefRowOfTask_(taskId);
  if (!f || f.brief.type !== 'Sosmed') return null;
  var st = SOCIAL_STATUS[status] || 'Ditugaskan';
  if (f.brief.status !== st) {
    var sh = briefSheet_();   // memastikan kolom Status At ada
    writeObj_(sh, f.row, { 'status': st, 'status at': new Date() });
    f.brief.status = st; f.brief.statusAt = new Date().toISOString();
  }
  return socialSummary_(f.brief);
}

function saveSocialBrief_(me, b) {
  b = b || {};
  var d = b.data || {};
  var json = cleanBriefData_(d);
  var format = SOCIAL_FORMATS.indexOf(d.format) >= 0 ? d.format : 'Carousel';
  var title = String(d.title || '').trim().slice(0, 300);
  var cur = null;
  if (b.id) {
    cur = findBrief_(b.id).brief;
    if (cur.type !== 'Sosmed') throw new Error('Brief ini bukan brief sosmed');
    assertBriefEditor_(me, cur);
    if (b.baseUpdatedAt && cur.updatedAt && b.baseUpdatedAt !== cur.updatedAt) {
      throw new Error('Brief ini baru saja diubah oleh ' + (cur.updatedBy || 'orang lain') + '. Muat ulang supaya perubahannya tidak tertimpa.');
    }
  }
  var taskId = cur ? cur.taskId : '', ownerName = cur ? cur.owner : '';
  var ct = taskId ? readTaskById_(taskId) : null;
  if (ct && ct.task.status === 'Done' && me.role !== 'admin') throw new Error('Konten ini sudah disetujui admin, jadi brief tidak bisa diubah lagi.');
  var task = ct ? ct.task : null, newOwner = null;

  if (b.assign) {
    if (me.role !== 'admin' && cur && cur.createdBy !== me.username) throw new Error('Hanya pembuat brief dan admin yang bisa mengubah penugasan.');
    if (!title) throw new Error('Isi judul konten dulu.');
    var a = b.assign, owner = findUser_(String(a.owner || '').toLowerCase());
    if (!owner || !owner.active) throw new Error('Pilih penanggung jawab.');
    if (!owner.sheetName) throw new Error(owner.name + ' belum punya tab task.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(a.endDate || ''))) throw new Error('Isi deadline.');
    var base = ct ? ct.task : null;
    var res = saveTask_(asAdmin_(me), {
      id: base ? base.id : '', task: safeCell_(title), owner: owner.username, code: String(a.code || '').trim(),
      startDate: base ? base.startDate : Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd'), endDate: a.endDate,
      startTime: base ? base.startTime : '09:00', endTime: normTime_(a.endTime) || '18:00',
      priority: PRIORITIES.indexOf(a.priority) >= 0 ? a.priority : 'Medium',
      status: base ? base.status : 'Backlog', notes: base ? base.notes : '', type: 'Sosmed'
    });
    task = res.task; taskId = res.id; ownerName = owner.username;
    if (!base || base.owner !== owner.username) newOwner = owner;
  } else if (ct && title && ct.task.task !== title) {
    writeObj_(ct.loc.sheet, ct.loc.row, { 'task': safeCell_(title) });   // judul task ikut judul brief
    task.task = title;
  }

  var lock = lock_(20000);
  var brief;
  try {
    var sh = briefSheet_(), col = colMap_(sh), now = new Date();
    var status = task ? (SOCIAL_STATUS[task.status] || 'Ditugaskan') : 'Draft';
    var obj = { 'task id': taskId, 'owner': ownerName, 'type': 'Sosmed', 'status': status, 'keyword': format,
      'title': safeCell_(title), 'data': json, 'updated at': now, 'updated by': me.username };
    if (!cur || cur.status !== status) obj['status at'] = now;
    var row;
    if (cur) { row = findBrief_(cur.id).row; writeObj_(sh, row, obj); }
    else {
      obj['brief id'] = 'BS' + newId_().replace(/^T/, ''); obj['created by'] = me.username; obj['created at'] = now;
      row = appendObj_(sh, obj);
    }
    brief = rowBrief_(sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0], colMap_(sh), row);
  } finally { unlock_(lock); }
  if (!cur) log_(me, 'create-brief', taskId, brief.id + ' sosmed ' + title);
  if (newOwner) { log_(me, 'assign-social', taskId, brief.id + ' → ' + newOwner.username); emailSocialAssign_(me, newOwner, brief, task); }
  return { brief: brief, task: task };
}

function deleteSocialBrief_(me, b) {
  if (me.role !== 'admin' && b.createdBy !== me.username) throw new Error('Hanya pembuat brief dan admin yang bisa menghapus brief ini.');
  var ct = readTaskById_(b.taskId), taskDeleted = false;
  if (ct) {
    var untouched = ct.task.status === 'Backlog' && !ct.task.startedAt;
    if (untouched) { deleteTask_(asAdmin_(me), b.taskId); taskDeleted = true; }
    else if (me.role !== 'admin') throw new Error('Konten ini sudah mulai dikerjakan ' + ct.task.ownerName + '. Minta admin bila brief perlu dihapus.');
  }
  var lock = lock_(20000);
  try {
    var f = findBrief_(b.id);
    f.sheet.deleteRow(f.row);
    log_(me, 'delete-brief', b.taskId, b.id + (taskDeleted ? ' + task' : ''));
    return { ok: true, taskDeleted: taskDeleted, taskId: taskDeleted ? b.taskId : '' };
  } finally { unlock_(lock); }
}

function socialHtml_(b) {
  var d = b.data || {}, n = d.format === 'Video' ? (d.scenes || []).length + ' scene' : (d.slides || []).length + ' slide';
  var row = function (k, v) { return v ? '<tr><td style="padding:3px 10px 3px 0;color:#6b6e73">' + k + '</td><td style="padding:3px 0">' + esc_(v) + '</td></tr>' : ''; };
  return '<table style="font-size:14px;margin:10px 0">' + row('Judul', d.title) + row('Bentuk', (d.format || 'Carousel') + ' · ' + n) +
    row('Platform', (d.platforms || []).join(', ')) + row('Ukuran', (d.sizes || []).join(', ')) + '</table>';
}

function emailSocialAssign_(me, owner, brief, task) {
  if (!owner.email || !owner.active || owner.username === me.username) return;
  try {
    MailApp.sendEmail({ to: owner.email, name: 'Project Tracker',
      subject: '🎨 Brief sosmed baru: ' + shortTitle_(task.task),
      htmlBody: emailShell_('Halo ' + esc_(owner.name) + ',', esc_(me.name) + ' menugaskan konten sosmed berikut kepada Anda. Detail brief bisa dibuka dari task di Project Tracker.' +
        socialHtml_(brief) + taskTableHtml_([task])) });
  } catch (e) { Logger.log('Email tugas sosmed: ' + e); }
}

/** Setelah admin menyetujui task sosmed: beri tahu pembuat brief. */
function emailSocialDone_(me, brief, task) {
  var u = findUser_(brief.createdBy);
  if (!u || !u.email || !u.active || u.username === me.username) return;
  try {
    MailApp.sendEmail({ to: u.email, name: 'Project Tracker',
      subject: '✅ Konten sosmed selesai: ' + shortTitle_(task.task),
      htmlBody: emailShell_('Halo ' + esc_(u.name) + ',', 'Konten dari brief Anda sudah dikerjakan ' + esc_(task.ownerName) +
        ' dan <b>disetujui</b> oleh ' + esc_(me.name) + '.' + resultsHtml_(task) + taskTableHtml_([task], true)) });
  } catch (e) { Logger.log('Email sosmed selesai: ' + e); }
}


// ===================== Request (brief custom antar anggota) =====================
// Siapa pun bisa me-request ke anggota mana pun → task berjenis Request di tab penerima.
// Alur: Konfirmasi (penerima boleh minta klarifikasi) → Dikerjakan → Diajukan → pembuat request Setujui = Selesai.
// Kejadian dicatat di kolom Stage Log task ({e, t}) untuk KPI kategori Request (waktu klarifikasi dijeda).
var REQ_MAX_BODY = 20000, REQ_MAX_ATTACH = 15, REQ_MAX_THREAD = 200;
var REQ_TASK_STATUS = { 'Konfirmasi': 'Backlog', 'Klarifikasi': 'Backlog', 'Dikerjakan': 'On-Progress', 'Dikembalikan': 'On-Progress', 'Diajukan': 'Review', 'Selesai': 'Done' };

function requestSummary_(b) {
  var d = b.data || {}, th = d.thread || [], nm = function (u) { var x = u ? findUser_(u) : null; return x ? x.name : (u || ''); };
  var last = th.length ? th[th.length - 1] : null;
  return {
    id: b.id, row: b.row, taskId: b.taskId, owner: b.owner, createdBy: b.createdBy, type: b.type, status: b.status,
    keyword: '', title: b.title, docUrl: '', createdAt: b.createdAt, updatedAt: b.updatedAt, updatedBy: b.updatedBy, statusAt: b.statusAt, summary: true,
    ownerName: nm(b.owner), createdByName: nm(b.createdBy),
    data: { title: d.title || '', nAttach: (d.attachments || []).length, nMsg: th.length, last: last ? { by: last.by, t: last.t, sys: !!last.sys } : null, assign: d.assign || null }
  };
}
function mirrorRequestBrief_(taskId, status) {
  var f = briefRowOfTask_(taskId);
  if (!f || f.brief.type !== 'Request') return null;
  var map = { 'Backlog': 'Konfirmasi', 'On-Progress': 'Dikerjakan', 'Review': 'Diajukan', 'Done': 'Selesai' }, st = map[status];
  if (st && st !== f.brief.status) { writeObj_(briefSheet_(), f.row, { 'status': st, 'status at': new Date() }); f.brief.status = st; }
  return requestSummary_(f.brief);
}
function cleanRequestData_(d, keep) {
  d = d || {};
  var att = (Array.isArray(d.attachments) ? d.attachments : []).map(function (a) {
    var url = String(a && a.url || '').trim();
    return url ? { label: String(a.label || '').trim().slice(0, 80), url: url } : null;
  }).filter(Boolean);
  if (att.length > REQ_MAX_ATTACH) throw new Error('Maksimal ' + REQ_MAX_ATTACH + ' lampiran');
  att.forEach(function (a) { if (!/^https?:\/\/\S+$/i.test(a.url) || a.url.length > 1500) throw new Error('Lampiran harus berupa link yang diawali http:// atau https://'); });
  var body = String(d.body || '');
  if (body.length > REQ_MAX_BODY) throw new Error('Isi request terlalu panjang (maksimal ' + REQ_MAX_BODY + ' karakter)');
  return { v: 1, title: String(d.title || '').trim().slice(0, 200), body: body, attachments: att,
    thread: (keep && keep.thread) || [], assign: d.assign || (keep && keep.assign) || null };
}
function reqLog_(sh, row, r, col, me, e, extra) {
  var log = []; try { log = JSON.parse(String(r[col['stage log']] || '[]')) || []; } catch (x) { log = []; }
  if (!Array.isArray(log)) log = [];
  log.push({ e: e, t: new Date().toISOString(), by: me.username });
  var ch = Object.assign({ 'stage log': JSON.stringify(log.slice(-150)) }, extra || {});
  writeObj_(sh, row, ch);
  Object.keys(ch).forEach(function (k) { if (col[k] !== undefined) r[col[k]] = ch[k]; });
}

function saveRequest_(me, b) {
  b = b || {};
  var cur = null;
  if (b.id) {
    cur = findBrief_(b.id).brief;
    if (cur.type !== 'Request') throw new Error('Ini bukan request');
    if (me.role !== 'admin' && cur.createdBy !== me.username) throw new Error('Hanya pembuat request dan admin yang bisa mengubah request ini.');
    if (cur.status === 'Selesai' && me.role !== 'admin') throw new Error('Request sudah selesai, jadi tidak bisa diubah lagi.');
    if (b.baseUpdatedAt && cur.updatedAt && b.baseUpdatedAt !== cur.updatedAt) throw new Error('Request ini baru saja diubah oleh ' + (cur.updatedBy || 'orang lain') + '. Muat ulang supaya perubahannya tidak tertimpa.');
  }
  var d = cleanRequestData_(b.data, cur ? cur.data : null);
  if (!d.title) throw new Error('Isi judul request.');
  if (!String(d.body).trim()) throw new Error('Tuliskan kebutuhan request.');
  var ct = cur && cur.taskId ? readTaskById_(cur.taskId) : null, task = ct ? ct.task : null, newOwner = null;
  var a = b.assign;
  if (!cur && !a) throw new Error('Pilih penerima request.');
  if (a) {
    var owner = findUser_(String(a.owner || '').toLowerCase());
    if (!owner || !owner.active || !owner.sheetName) throw new Error('Pilih penerima request.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(a.endDate || ''))) throw new Error('Isi deadline.');
    if (owner.username === (cur ? cur.createdBy : me.username)) throw new Error('Request tidak bisa ditujukan ke pembuatnya sendiri.');
    var base = task;
    var res = saveTask_(asAdmin_(me), {
      id: base ? base.id : '', task: safeCell_(d.title), owner: owner.username, code: String(a.code || '').trim(),
      startDate: base ? base.startDate : Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd'), endDate: a.endDate,
      startTime: base ? base.startTime : '09:00', endTime: normTime_(a.endTime) || '18:00',
      priority: PRIORITIES.indexOf(a.priority) >= 0 ? a.priority : 'Medium',
      status: base ? base.status : 'Backlog', notes: base ? base.notes : '', type: 'Request'
    });
    task = res.task;
    if (!base || base.owner !== owner.username) newOwner = owner;
    d.assign = { owner: owner.username, endDate: a.endDate, endTime: normTime_(a.endTime) || '18:00', priority: a.priority || 'Medium', code: String(a.code || '').trim() };
  } else if (ct && ct.task.task !== d.title) {
    writeObj_(ct.loc.sheet, ct.loc.row, { 'task': safeCell_(d.title) }); task.task = d.title;
  }
  var lock = lock_(20000), brief;
  try {
    if (task && !cur) {   // catat waktu dibuat untuk KPI waktu respon
      var nt = readTaskById_(task.id);
      if (nt) reqLog_(nt.loc.sheet, nt.loc.row, nt.r, nt.loc.col, me, 'created');
    }
    var sh = briefSheet_(), now = new Date();
    var status = cur ? (newOwner ? 'Konfirmasi' : cur.status) : 'Konfirmasi';
    if (cur && newOwner && task) {   // pindah penerima: mulai lagi dari konfirmasi
      var mt = readTaskById_(task.id);
      if (mt) { writeObj_(mt.loc.sheet, mt.loc.row, { 'status': 'Backlog', 'review at': '', 'started at': '' }); reqLog_(mt.loc.sheet, mt.loc.row, mt.r, mt.loc.col, me, 'created'); task.status = 'Backlog'; }
      d.thread.push({ by: me.username, name: me.name, t: now.toISOString(), text: 'Request dialihkan ke ' + newOwner.name + '.', sys: true });
    }
    var obj = { 'task id': task ? task.id : '', 'owner': task ? task.owner : '', 'type': 'Request', 'status': status,
      'keyword': '', 'title': safeCell_(d.title), 'data': cleanBriefData_(d), 'updated at': now, 'updated by': me.username };
    if (!cur || cur.status !== status) obj['status at'] = now;
    var row;
    if (cur) { row = findBrief_(cur.id).row; writeObj_(sh, row, obj); }
    else { obj['brief id'] = 'RQ' + newId_().replace(/^T/, ''); obj['created by'] = me.username; obj['created at'] = now; row = appendObj_(sh, obj); }
    brief = rowBrief_(sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0], colMap_(sh), row);
  } finally { unlock_(lock); }
  if (!cur) log_(me, 'create-request', task ? task.id : '', brief.id + ' ' + d.title);
  if (newOwner) requestMail_(newOwner, me, brief, task, '📨 Request baru: ', esc_(me.name) + ' mengirim request kepada Anda. Buka request untuk <b>menerima</b> atau <b>meminta klarifikasi</b> dulu.');
  return { brief: brief, task: task };
}

function requestMail_(to, me, brief, task, subj, intro) {
  if (!to || !to.email || !to.active || to.username === me.username) return;
  var d = brief.data || {};
  try {
    MailApp.sendEmail({ to: to.email, name: 'Project Tracker', subject: subj + shortTitle_(d.title || brief.title),
      htmlBody: emailShell_('Halo ' + esc_(to.name) + ',', intro +
        (d.body ? '<div style="margin:10px 0;padding:8px 12px;border-left:3px solid #c9d6e0;color:#545a61;white-space:pre-wrap;font-size:13px">' + esc_(String(d.body).slice(0, 600)) + (String(d.body).length > 600 ? '…' : '') + '</div>' : '') +
        (task ? taskTableHtml_([task]) : '')) });
  } catch (e) { Logger.log('Email request: ' + e); }
}

/** act: message | accept | submit | approve | return | reopen. payload: { text, endDate, endTime } */
function requestAction_(me, id, act, payload) {
  payload = payload || {};
  var lock = lock_(20000), out, mail = null;
  try {
    var f = findBrief_(id), b = f.brief;
    if (b.type !== 'Request') throw new Error('Ini bukan request');
    var ct = readTaskById_(b.taskId);
    if (!ct) throw new Error('Task request tidak ditemukan (mungkin sudah dihapus).');
    var t = ct.task, sh = ct.loc.sheet, row = ct.loc.row, col = ct.loc.col, r = ct.r;
    var admin = me.role === 'admin', isOwner = t.owner === me.username, isCreator = b.createdBy === me.username;
    var d = b.data || {}; d.thread = Array.isArray(d.thread) ? d.thread : [];
    var now = new Date(), st = b.status, next = st, text = String(payload.text || '').trim().slice(0, 2000);
    var creator = findUser_(b.createdBy), owner = findUser_(t.owner);
    var say = function (msg, sys) { d.thread.push({ by: me.username, name: me.name, t: now.toISOString(), text: msg, sys: !!sys }); };
    var need = function (ok, msg) { if (!ok) throw new Error(msg); };
    if (act === 'message') {
      need(isOwner || isCreator || admin, 'Hanya pembuat dan penerima request yang bisa mengirim pesan.');
      need(text, 'Tulis pesannya dulu.');
      need(st !== 'Selesai', 'Request sudah selesai.');
      say(text);
      if (isOwner && st === 'Konfirmasi') { next = 'Klarifikasi'; reqLog_(sh, row, r, col, me, 'clar'); mail = [creator, '❓ Klarifikasi request: ', esc_(me.name) + ' meminta klarifikasi sebelum mengerjakan request Anda:<br><i>' + esc_(text) + '</i>']; }
      else if ((isCreator || admin) && !isOwner && st === 'Klarifikasi') {
        next = 'Konfirmasi'; reqLog_(sh, row, r, col, me, 'ans');
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(payload.endDate || ''))) {
          var et = normTime_(payload.endTime) || t.endTime || '18:00';
          writeObj_(sh, row, { 'end date': toDateCell_(payload.endDate), 'end time': et });
          d.assign = Object.assign({}, d.assign || {}, { endDate: payload.endDate, endTime: et });
          say('Deadline diubah ke ' + payload.endDate + ' ' + et + '.', true);
        }
        mail = [owner, '💬 Jawaban request: ', esc_(me.name) + ' menjawab klarifikasi Anda:<br><i>' + esc_(text) + '</i><br>Silakan <b>terima</b> request bila sudah jelas.'];
      } else mail = [isOwner ? creator : owner, '💬 Pesan di request: ', esc_(me.name) + ':<br><i>' + esc_(text) + '</i>'];
    } else if (act === 'accept') {
      need(isOwner || admin, 'Hanya penerima yang bisa menerima request.');
      need(st === 'Konfirmasi' || st === 'Klarifikasi', 'Request ini sudah diterima.');
      next = 'Dikerjakan'; say('Request diterima dan mulai dikerjakan.', true);
      reqLog_(sh, row, r, col, me, 'acc', Object.assign({ 'status': 'On-Progress' }, r[col['started at']] ? {} : { 'started at': now }));
    } else if (act === 'submit') {
      need(isOwner || admin, 'Hanya penerima yang bisa mengajukan hasil.');
      need(st === 'Dikerjakan' || st === 'Dikembalikan', st === 'Diajukan' ? 'Hasil sudah diajukan.' : 'Terima request dulu sebelum mengajukan hasil.');
      need(parseResults_(r[col['result']]).length || String(r[col['result note']] || '').trim(), 'Tambahkan hasil kerja (link atau keterangan) sebelum mengajukan.');
      next = 'Diajukan'; say('Hasil diajukan untuk disetujui.' + (text ? ' ' + text : ''), true);
      reqLog_(sh, row, r, col, me, 'sub', { 'status': 'Review', 'review at': now });
      mail = [creator, '📬 Hasil request siap dicek: ', esc_(me.name) + ' mengajukan hasil request Anda. Buka request untuk <b>menyetujui</b> atau <b>mengembalikan</b>.' + resultsHtml_(rowTask_(r, null, col, sh, ct.loc.user, row))];
    } else if (act === 'approve' || act === 'return') {
      need(isCreator || admin, 'Hanya pembuat request (atau admin) yang bisa menyetujui hasilnya.');
      need(st === 'Diajukan', 'Tidak ada hasil yang menunggu persetujuan — mungkin sudah diputuskan. Data dimuat ulang.');
      if (act === 'approve') {
        next = 'Selesai'; say('Hasil disetujui. Request selesai.' + (text ? ' ' + text : ''), true);
        reqLog_(sh, row, r, col, me, 'done', { 'status': 'Done', 'done at': now });
        mail = [owner, '✅ Request disetujui: ', esc_(me.name) + ' menyetujui hasil request Anda. Terima kasih!'];
      } else {
        next = 'Dikembalikan'; say('Dikembalikan untuk diperbaiki' + (text ? ': ' + text : '.'), true);
        var line = '[Request dikembalikan ' + Utilities.formatDate(now, tz_(), 'd MMM HH:mm') + ' oleh ' + me.name + ']' + (text ? ' ' + text : '');
        var old = String(r[col['notes']] || '').trim();
        reqLog_(sh, row, r, col, me, 'ret', { 'status': 'On-Progress', 'review at': '', 'notes': old ? old + '\n' + line : line });
        mail = [owner, '↩️ Request dikembalikan: ', esc_(me.name) + ' mengembalikan hasil request untuk diperbaiki' + (text ? ':<br><i>' + esc_(text) + '</i>' : '.')];
      }
    } else if (act === 'reopen') {   // request yang sudah Selesai dibuka lagi untuk revisi
      need(isCreator || admin, 'Hanya pembuat request (atau admin) yang bisa meminta revisi.');
      need(st === 'Selesai', 'Request belum selesai — gunakan Kembalikan saat hasil diajukan. Data dimuat ulang.');
      need(text, 'Tuliskan apa yang perlu diperbaiki.');
      next = 'Dikembalikan'; say('Request dibuka lagi untuk revisi: ' + text, true);
      var ch = { 'status': 'On-Progress', 'review at': '', 'done at': '' };
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(payload.endDate || ''))) {
        var et2 = normTime_(payload.endTime) || t.endTime || '18:00';
        ch['end date'] = toDateCell_(payload.endDate); ch['end time'] = et2;
        d.assign = Object.assign({}, d.assign || {}, { endDate: payload.endDate, endTime: et2 });
        say('Deadline revisi: ' + payload.endDate + ' ' + et2 + '.', true);
      }
      var line2 = '[Request dibuka lagi ' + Utilities.formatDate(now, tz_(), 'd MMM HH:mm') + ' oleh ' + me.name + '] ' + text;
      var old2 = String(r[col['notes']] || '').trim(); ch['notes'] = old2 ? old2 + '\n' + line2 : line2;
      reqLog_(sh, row, r, col, me, 'ret', ch);
      mail = [owner, '🔁 Revisi request: ', esc_(me.name) + ' membuka lagi request yang sudah selesai dan meminta perbaikan:<br><i>' + esc_(text) + '</i>'];
    } else throw new Error('Aksi request tidak dikenal');
    d.thread = d.thread.slice(-REQ_MAX_THREAD);
    var bobj = { 'data': cleanBriefData_(d), 'updated at': now, 'updated by': me.username };
    if (next !== st) { bobj['status'] = next; bobj['status at'] = now; }
    writeObj_(f.sheet, f.row, bobj);
    log_(me, 'request-' + act, b.taskId, id + ' ' + st + ' → ' + next);
    out = { brief: rowBrief_(f.sheet.getRange(f.row, 1, 1, f.sheet.getLastColumn()).getValues()[0], f.col, f.row),
      task: rowTask_(sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0], null, col, sh, ct.loc.user, row) };
    queueProjectSync_([t.code]);
  } finally { unlock_(lock); }
  if (mail) requestMail_(mail[0], me, out.brief, out.task, mail[1], mail[2]);
  return out;
}


// ===================== Jadwal kerja (WFO / WFH) =====================
// Reguler: Selasa WFO wajib + pilih Senin atau Kamis (2 hari). Rabu & Jumat WFH.
// Bila jadwal final sebuah minggu < 2 hari WFO → minggu depannya wajib 3 hari (Sen, Sel, Kam), tidak menumpuk.
// Pengecualian (WFO Exempt): tidak wajib apa pun; boleh menandai hari ke kantor (tidak dihitung kuota).
// Minimal 2 orang reguler di kantor setiap hari WFO. Pilihan minggu depan terkunci Jumat 17:00.
// Libur nasional: hari WFO yang jatuh di hari libur dianggap terpenuhi (tidak menimbulkan utang).
var SCHED_HEADERS = ['Week', 'Username', 'Days', 'Source', 'Updated At', 'Updated By'];
var SREQ_HEADERS = ['ID', 'Username', 'Week', 'Kind', 'From Day', 'To Day', 'Reason', 'Status', 'Created At', 'Decided By', 'Decided At', 'Note'];
var HOLIDAY_HEADERS = ['Date', 'Name'];
var DAY_CODES = ['mon', 'tue', 'wed', 'thu', 'fri'];
var DAY_NAMES = { mon: 'Senin', tue: 'Selasa', wed: 'Rabu', thu: 'Kamis', fri: 'Jumat' };
var WFO_DAYS = ['mon', 'tue', 'thu'];
var SCHED_MIN_PEOPLE = 2;

function schedSheet_(name, headers) { var sh = getOrCreateSheet_(name, headers); ensureHeaders_(sh, headers); return sh; }
function isoDate_(d) { return Utilities.formatDate(d, tz_(), 'yyyy-MM-dd'); }
function parseIso_(s) { return Utilities.parseDate(String(s), tz_(), 'yyyy-MM-dd'); }
/** Senin (yyyy-MM-dd) dari minggu yang memuat tanggal d. */
function weekOf_(d) {
  var dow = Number(Utilities.formatDate(d, tz_(), 'u'));   // 1 = Senin … 7 = Minggu
  return isoDate_(new Date(parseIso_(isoDate_(d)).getTime() - (dow - 1) * 864e5));
}
function addWeeks_(week, n) { return isoDate_(new Date(parseIso_(week).getTime() + n * 7 * 864e5 + 3 * 36e5)); }
function dayDate_(week, code) { return new Date(parseIso_(week).getTime() + DAY_CODES.indexOf(code) * 864e5); }
/** Batas memilih untuk minggu `week`: Jumat 17:00 minggu sebelumnya. */
function lockAt_(week) { return new Date(parseIso_(week).getTime() - 3 * 864e5 + 17 * 36e5); }
function normWeek_(w) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(w || ''))) return weekOf_(new Date());
  return weekOf_(parseIso_(w));
}
function cleanDays_(list, allowed) {
  var set = {}; (Array.isArray(list) ? list : String(list || '').split(',')).forEach(function (d) { d = String(d).trim().toLowerCase(); if ((allowed || WFO_DAYS).indexOf(d) >= 0) set[d] = 1; });
  return DAY_CODES.filter(function (d) { return set[d]; });
}

function readSchedRows_() {
  var sh = sheet_(CFG.SCHED_SHEET), out = {};
  if (!sh || sh.getLastRow() < 2) return out;
  var col = colMap_(sh);
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues().forEach(function (r, i) {
    var w = r[col['week']], u = String(r[col['username']] || '').trim().toLowerCase();
    if (!w || !u) return;
    w = isDate_(w) ? isoDate_(w) : String(w).replace(/^'/, '').trim();
    out[w + '|' + u] = { row: i + 2, week: w, username: u, days: cleanDays_(r[col['days']]), source: String(r[col['source']] || 'choice') };
  });
  return out;
}
function readHolidays_() {
  var sh = sheet_(CFG.HOLIDAY_SHEET), out = {};
  if (!sh || sh.getLastRow() < 2) return out;
  var col = colMap_(sh);
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues().forEach(function (r) {
    var d = r[col['date']]; if (!d) return;
    d = isDate_(d) ? isoDate_(d) : String(d).replace(/^'/, '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) out[d] = String(r[col['name']] || 'Libur');
  });
  return out;
}
function schedPeople_() {
  return readUsers_().filter(function (u) { return u.active && !u.orgOnly && u.sheetName; });
}
function holidaySet_(week, hol) {
  var set = {}; DAY_CODES.forEach(function (c) { if (hol[isoDate_(dayDate_(week, c))]) set[c] = 1; }); return set;
}
/** Hari terakhir yang dipilih (Senin/Kamis) sebelum minggu `week`. */
function lastChoice_(rows, u, week) {
  for (var i = 1; i <= 12; i++) {
    var r = rows[addWeeks_(week, -i) + '|' + u];
    if (r) { if (r.days.indexOf('mon') >= 0 && r.days.indexOf('thu') < 0) return 'mon'; if (r.days.indexOf('thu') >= 0 && r.days.indexOf('mon') < 0) return 'thu'; }
  }
  return '';
}
/** Rencana satu orang untuk satu minggu. */
function planFor_(u, week, rows, hol) {
  var st = rows[week + '|' + u.username], hs = holidaySet_(week, hol);
  if (u.wfoExempt) return { days: st ? st.days : [], required: 0, exempt: true, chosen: !!st, source: st ? st.source : '', debt: false, holidays: Object.keys(hs) };
  var prev = rows[addWeeks_(week, -1) + '|' + u.username];
  var debt = !!(prev && prev.days.length < 2);   // hari libur tetap tercatat di jadwal → dianggap terpenuhi
  var required = debt ? 3 : 2, days, chosen = true, source = st ? st.source : '';
  if (st) {
    days = st.days.slice();
    if (debt && st.source === 'choice') days = WFO_DAYS.slice();   // utang muncul setelah memilih → otomatis 3 hari
  } else if (debt) { days = WFO_DAYS.slice(); source = 'auto'; }
  else {
    var c = lastChoice_(rows, u.username, week);
    days = c ? ['tue', c].sort(function (a, b) { return DAY_CODES.indexOf(a) - DAY_CODES.indexOf(b); }) : ['tue'];
    chosen = !!c; source = c ? 'auto' : '';
  }
  return { days: days, required: required, exempt: false, chosen: chosen, source: source, debt: debt, holidays: Object.keys(hs) };
}
function weekPlans_(week, rows, hol, people, leaves) {
  var plans = {}, count = { mon: 0, tue: 0, wed: 0, thu: 0, fri: 0 };
  people.forEach(function (u) {
    var p = planFor_(u, week, rows, hol); plans[u.username] = p;
    p.leave = leaveDaysOf_(leaves, u.username, week);
    if (!p.exempt) p.days.forEach(function (d) { if (p.holidays.indexOf(d) < 0 && !p.leave[d]) count[d]++; });
  });
  return { plans: plans, count: count };
}
function readSchedReqs_() {
  var sh = sheet_(CFG.SREQ_SHEET), out = [];
  if (!sh || sh.getLastRow() < 2) return out;
  var col = colMap_(sh);
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues().forEach(function (r, i) {
    var id = String(r[col['id']] || ''); if (!id) return;
    var w = r[col['week']]; w = isDate_(w) ? isoDate_(w) : String(w).replace(/^'/, '').trim();
    out.push({ id: id, row: i + 2, username: String(r[col['username']] || ''), week: w, kind: String(r[col['kind']] || ''),
      from: String(r[col['from day']] || ''), to: String(r[col['to day']] || ''), reason: String(r[col['reason']] || '').replace(/^'(?=[=+\-@])/, ''),
      status: String(r[col['status']] || 'Menunggu'), createdAt: normStamp_(r[col['created at']]), decidedBy: String(r[col['decided by']] || ''),
      decidedAt: normStamp_(r[col['decided at']]), note: String(r[col['note']] || '').replace(/^'(?=[=+\-@])/, '') });
  });
  return out;
}

function schedule_(me, week) {
  var cur = weekOf_(new Date()), w0 = normWeek_(week || cur), rows = readSchedRows_(), hol = readHolidays_(), people = schedPeople_();
  var allLeaves = readLeaves_(), okLeaves = allLeaves.filter(function (l) { return l.status === 'Disetujui'; });
  var weeks = [w0, addWeeks_(w0, 1)].map(function (w) {
    var wp = weekPlans_(w, rows, hol, people, okLeaves);
    return { week: w, lockAt: lockAt_(w).toISOString(), locked: new Date() >= lockAt_(w),
      days: DAY_CODES.map(function (c) { var dt = isoDate_(dayDate_(w, c)); return { code: c, date: dt, holiday: hol[dt] || '' }; }),
      plans: wp.plans, count: wp.count };
  });
  var reqs = readSchedReqs_().filter(function (r) { return me.role === 'admin' || r.username === me.username || r.status === 'Menunggu'; })
    .filter(function (r) { return r.status === 'Menunggu' || r.week >= addWeeks_(cur, -4); });
  var from = addWeeks_(cur, -4);
  var leaves = allLeaves.filter(function (l) { return l.status === 'Menunggu' || (l.status === 'Disetujui' && l.to >= from) || (l.username === me.username && l.to >= from); })
    .filter(function (l) { return me.role === 'admin' || l.username === me.username || l.status === 'Disetujui'; })
    .map(function (l) { var o = { id: l.id, username: l.username, kind: l.kind, from: l.from, to: l.to, status: l.status, createdAt: l.createdAt, decidedBy: l.decidedBy, note: l.note };
      if (me.role === 'admin' || l.username === me.username) o.reason = l.reason; return o; });
  return { today: isoDate_(new Date()), currentWeek: cur, weeks: weeks, requests: reqs, holidays: hol, leaves: leaves,
    people: people.map(function (u) { return { username: u.username, name: u.name, position: u.position || '', exempt: !!u.wfoExempt }; }) };
}

function writeSchedRow_(rows, week, username, days, source, me) {
  var sh = schedSheet_(CFG.SCHED_SHEET, SCHED_HEADERS), key = week + '|' + username, now = new Date();
  var obj = { 'week': "'" + week, 'username': username, 'days': days.join(','), 'source': source, 'updated at': now, 'updated by': me.username };
  if (rows[key]) writeObj_(sh, rows[key].row, obj);
  else { var row = appendObj_(sh, obj); rows[key] = { row: row }; }
  rows[key] = { row: rows[key].row, week: week, username: username, days: days, source: source };
}

/** Anggota memilih hari WFO kedua (reguler: day = mon|thu) atau menandai hari ke kantor (pengecualian: days). */
function schedChoose_(me, week, day, days) {
  var lock = lock_(20000);
  try {
    week = normWeek_(week);
    var rows = readSchedRows_(), hol = readHolidays_(), people = schedPeople_(), u = findUser_(me.username);
    if (!u || !u.sheetName) throw new Error('Akun Anda tidak termasuk jadwal kerja.');
    var everChosen = Object.keys(rows).some(function (k) { return k.split('|')[1] === u.username; });
    if (new Date() >= lockAt_(week) && (everChosen || week < weekOf_(new Date()))) throw new Error('Jadwal minggu ini sudah terkunci (batas Jumat 17:00). Ajukan pindah hari ke admin bila perlu.');
    if (u.wfoExempt) {
      var dd = cleanDays_(days);
      writeSchedRow_(rows, week, u.username, dd, 'choice', me);
      log_(me, 'sched-flex', '', week + ' ' + dd.join(','));
      return schedule_(me, week);
    }
    if (day !== 'mon' && day !== 'thu') throw new Error('Pilih Senin atau Kamis.');
    var wp = weekPlans_(week, rows, hol, people), p = wp.plans[u.username];
    if (p.required >= 3) throw new Error('Minggu ini Anda wajib WFO 3 hari (Senin, Selasa, Kamis), jadi tidak perlu memilih.');
    var other = day === 'mon' ? 'thu' : 'mon';
    if (p.days.indexOf(other) >= 0 && p.chosen && wp.count[other] - 1 < SCHED_MIN_PEOPLE && wp.count[other] >= SCHED_MIN_PEOPLE) {
      throw new Error(DAY_NAMES[other] + ' tinggal ' + wp.count[other] + ' orang. Minimal ' + SCHED_MIN_PEOPLE + ' orang di kantor, jadi Anda belum bisa pindah sebelum ada yang pindah ke ' + DAY_NAMES[other] + '.');
    }
    writeSchedRow_(rows, week, u.username, ['tue', day].sort(function (a, b) { return DAY_CODES.indexOf(a) - DAY_CODES.indexOf(b); }), 'choice', me);
    log_(me, 'sched-choose', '', week + ' ' + day);
    return schedule_(me, week);
  } finally { unlock_(lock); }
}

/** Admin mengatur jadwal seseorang langsung (tanpa batas waktu & kuota — peringatan ditampilkan di aplikasi). */
function schedSet_(me, username, week, days) {
  var lock = lock_(20000);
  try {
    week = normWeek_(week);
    var u = findUser_(String(username || '').toLowerCase());
    if (!u || !u.sheetName) throw new Error('Pengguna tidak ditemukan');
    var rows = readSchedRows_();
    writeSchedRow_(rows, week, u.username, cleanDays_(days), 'admin', me);
    log_(me, 'sched-set', '', u.username + ' ' + week + ' ' + cleanDays_(days).join(','));
    return schedule_(me, week);
  } finally { unlock_(lock); }
}

/** Pengajuan ke admin. kind: swap (pindah hari WFO) | skip (tidak bisa WFO di hari itu). */
function schedRequest_(me, q) {
  q = q || {};
  var lock = lock_(20000), out;
  try {
    var week = normWeek_(q.week), u = findUser_(me.username);
    if (!u || !u.sheetName) throw new Error('Akun Anda tidak termasuk jadwal kerja.');
    if (u.wfoExempt) throw new Error('Anda termasuk pengecualian, jadi tidak perlu mengajukan perubahan jadwal.');
    var kind = q.kind === 'skip' ? 'skip' : 'swap', from = String(q.from || ''), to = kind === 'swap' ? String(q.to || '') : '';
    var reason = String(q.reason || '').trim().slice(0, 500);
    if (!reason) throw new Error('Tuliskan alasannya.');
    var rows = readSchedRows_(), hol = readHolidays_(), p = planFor_(u, week, rows, hol);
    if (p.days.indexOf(from) < 0) throw new Error('Hari ' + (DAY_NAMES[from] || from) + ' bukan hari WFO Anda minggu itu.');
    if (kind === 'swap' && (WFO_DAYS.indexOf(to) < 0 || p.days.indexOf(to) >= 0)) throw new Error('Pilih hari pengganti (Senin, Selasa, atau Kamis) yang belum menjadi hari WFO Anda.');
    var first = kind === 'swap' && DAY_CODES.indexOf(to) < DAY_CODES.indexOf(from) ? to : from;
    if (new Date() >= new Date(dayDate_(week, first).getTime() - 7 * 36e5)) throw new Error('Pengajuan paling lambat H-1 pukul 17:00.');
    if (readSchedReqs_().some(function (r) { return r.username === u.username && r.week === week && r.from === from && r.status === 'Menunggu'; })) throw new Error('Sudah ada pengajuan untuk hari itu yang menunggu keputusan admin.');
    var sh = schedSheet_(CFG.SREQ_SHEET, SREQ_HEADERS), id = 'JD' + newId_().replace(/^T/, '');
    appendObj_(sh, { 'id': id, 'username': u.username, 'week': "'" + week, 'kind': kind, 'from day': from, 'to day': to, 'reason': safeCell_(reason), 'status': 'Menunggu', 'created at': new Date() });
    log_(me, 'sched-request', '', id + ' ' + kind + ' ' + week + ' ' + from + (to ? '→' + to : ''));
    out = schedule_(me, week);
  } finally { unlock_(lock); }
  try {
    readUsers_().filter(function (x) { return x.role === 'admin' && x.active && x.email; }).forEach(function (a) {
      MailApp.sendEmail({ to: a.email, name: 'Project Tracker', subject: '🗓 Pengajuan jadwal: ' + u.name,
        htmlBody: emailShell_('Halo ' + esc_(a.name) + ',', esc_(u.name) + ' mengajukan <b>' + (kind === 'swap' ? 'pindah hari WFO' : 'tidak bisa WFO') + '</b> untuk ' + esc_(DAY_NAMES[from]) + ' ' + esc_(isoDate_(dayDate_(week, from))) +
          (kind === 'swap' ? ' → ' + esc_(DAY_NAMES[to]) : '') + '.<br><i>' + esc_(reason) + '</i><br>Putuskan di menu <b>Jadwal</b>.') });
    });
  } catch (e) { Logger.log('Email pengajuan jadwal: ' + e); }
  return out;
}

function schedDecide_(me, id, decision, note) {
  if (decision !== 'approve' && decision !== 'reject') throw new Error('Keputusan tidak valid');
  var lock = lock_(20000), q, out;
  try {
    q = readSchedReqs_().filter(function (r) { return r.id === id; })[0];
    if (!q) throw new Error('Pengajuan tidak ditemukan. Muat ulang data.');
    if (q.status !== 'Menunggu') throw new Error('Pengajuan ini sudah diputuskan. Data dimuat ulang.');
    var u = findUser_(q.username);
    if (decision === 'approve' && u) {
      var rows = readSchedRows_(), p = planFor_(u, q.week, rows, readHolidays_());
      var days = p.days.filter(function (d) { return d !== q.from; });
      if (q.kind === 'swap' && days.indexOf(q.to) < 0) days.push(q.to);
      writeSchedRow_(rows, q.week, u.username, cleanDays_(days), 'request', me);
    }
    var sh = schedSheet_(CFG.SREQ_SHEET, SREQ_HEADERS);
    writeObj_(sh, q.row, { 'status': decision === 'approve' ? 'Disetujui' : 'Ditolak', 'decided by': me.username, 'decided at': new Date(), 'note': safeCell_(String(note || '').trim().slice(0, 500)) });
    log_(me, 'sched-' + decision, '', id);
    out = schedule_(me, q.week);
  } finally { unlock_(lock); }
  if (u && u.email && u.active) {
    try {
      MailApp.sendEmail({ to: u.email, name: 'Project Tracker', subject: (decision === 'approve' ? '✅ Pengajuan jadwal disetujui' : '↩️ Pengajuan jadwal ditolak'),
        htmlBody: emailShell_('Halo ' + esc_(u.name) + ',', 'Pengajuan ' + (q.kind === 'swap' ? 'pindah hari WFO ' + esc_(DAY_NAMES[q.from]) + ' → ' + esc_(DAY_NAMES[q.to]) : 'tidak bisa WFO ' + esc_(DAY_NAMES[q.from])) +
          ' (minggu ' + esc_(q.week) + ') <b>' + (decision === 'approve' ? 'disetujui' : 'ditolak') + '</b> oleh ' + esc_(me.name) + '.' + (note ? '<br><i>' + esc_(note) + '</i>' : '') +
          (decision === 'approve' && q.kind === 'skip' ? '<br>Karena minggu itu WFO Anda kurang dari 2 hari, minggu berikutnya wajib WFO 3 hari.' : '')) });
    } catch (e) { Logger.log('Email keputusan jadwal: ' + e); }
  }
  return out;
}

function schedHoliday_(me, date, name, remove) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw new Error('Tanggal tidak valid');
  var lock = lock_(20000);
  try {
    var sh = schedSheet_(CFG.HOLIDAY_SHEET, HOLIDAY_HEADERS), col = colMap_(sh), found = 0;
    if (sh.getLastRow() >= 2) {
      var vals = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
      for (var i = vals.length - 1; i >= 0; i--) {
        var d = vals[i][col['date']]; d = isDate_(d) ? isoDate_(d) : String(d).replace(/^'/, '').trim();
        if (d === date) { if (remove) sh.deleteRow(i + 2); found = i + 2; }
      }
    }
    if (!remove) {
      var obj = { 'date': "'" + date, 'name': safeCell_(String(name || 'Libur nasional').trim().slice(0, 80)) };
      if (found) writeObj_(sh, found, obj); else appendObj_(sh, obj);
    }
    log_(me, remove ? 'holiday-remove' : 'holiday-add', '', date);
    return schedule_(me, weekOf_(parseIso_(date)));
  } finally { unlock_(lock); }
}

// ===================== Cuti & izin =====================
var LEAVE_HEADERS = ['ID', 'Username', 'Kind', 'From', 'To', 'Reason', 'Status', 'Created At', 'Created By', 'Decided By', 'Decided At', 'Note'];
var LEAVE_KINDS = ['Cuti', 'Sakit', 'Izin'];
function readLeaves_() {
  var sh = sheet_(CFG.LEAVE_SHEET), out = [];
  if (!sh || sh.getLastRow() < 2) return out;
  var col = colMap_(sh);
  var day = function (v) { return isDate_(v) ? isoDate_(v) : String(v || '').replace(/^'/, '').trim(); };
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues().forEach(function (r, i) {
    var id = String(r[col['id']] || ''); if (!id) return;
    out.push({ id: id, row: i + 2, username: String(r[col['username']] || '').toLowerCase(), kind: String(r[col['kind']] || 'Cuti'),
      from: day(r[col['from']]), to: day(r[col['to']]), reason: String(r[col['reason']] || '').replace(/^'(?=[=+\-@])/, ''),
      status: String(r[col['status']] || 'Menunggu'), createdAt: normStamp_(r[col['created at']]), createdBy: String(r[col['created by']] || ''),
      decidedBy: String(r[col['decided by']] || ''), decidedAt: normStamp_(r[col['decided at']]), note: String(r[col['note']] || '').replace(/^'(?=[=+\-@])/, '') });
  });
  return out;
}
function approvedLeaves_() {
  return readLeaves_().filter(function (l) { return l.status === 'Disetujui'; }).map(function (l) { return { username: l.username, from: l.from, to: l.to, kind: l.kind }; });
}
/** Hari (mon..fri) dalam minggu `week` yang tertutup cuti/izin seseorang → { mon: 'Cuti', ... }. */
function leaveDaysOf_(leaves, username, week) {
  var out = {};
  (leaves || []).forEach(function (l) {
    if (l.username !== username) return;
    DAY_CODES.forEach(function (c) { var d = isoDate_(dayDate_(week, c)); if (l.from <= d && d <= l.to) out[c] = l.kind; });
  });
  return out;
}
/** Task diberi tanda leaveDays (deadline mundur sesuai hari kerja cuti yang disetujui). */
function withLeaves_(tasks) {
  try { var lv = approvedLeaves_(); if (lv.length) PTLogic.applyLeaves(tasks, lv); } catch (e) { Logger.log('cuti: ' + e); }
  return tasks;
}
function leaveRequest_(me, q) {
  var kind = LEAVE_KINDS.indexOf(q.kind) >= 0 ? q.kind : '';
  if (!kind) throw new Error('Pilih jenis: Cuti, Sakit, atau Izin.');
  var from = String(q.from || ''), to = String(q.to || q.from || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new Error('Tanggal tidak valid');
  if (to < from) throw new Error('Tanggal selesai tidak boleh sebelum tanggal mulai.');
  if ((parseIso_(to) - parseIso_(from)) / 864e5 > 60) throw new Error('Maksimal 60 hari per pengajuan.');
  var reason = String(q.reason || '').trim().slice(0, 500);
  var forUser = me.role === 'admin' && q.username ? findUser_(String(q.username).toLowerCase()) : findUser_(me.username);
  if (!forUser || forUser.orgOnly) throw new Error('Pengguna tidak ditemukan');
  if (me.role !== 'admin' && kind === 'Cuti' && to < isoDate_(new Date())) throw new Error('Cuti tidak bisa diajukan untuk tanggal yang sudah lewat. Untuk sakit/izin mendadak, pilih jenis Sakit atau Izin.');
  var direct = me.role === 'admin';
  var lock = lock_(20000), id, out;
  try {
    var clash = readLeaves_().filter(function (l) { return l.username === forUser.username && (l.status === 'Menunggu' || l.status === 'Disetujui') && l.from <= to && from <= l.to; })[0];
    if (clash) throw new Error('Sudah ada ' + clash.kind.toLowerCase() + ' ' + clash.from + (clash.to !== clash.from ? ' s.d. ' + clash.to : '') + ' (' + clash.status.toLowerCase() + ') yang bertabrakan.');
    var sh = schedSheet_(CFG.LEAVE_SHEET, LEAVE_HEADERS);
    id = 'CT' + newId_().replace(/^T/, '');
    var obj = { 'id': id, 'username': forUser.username, 'kind': kind, 'from': "'" + from, 'to': "'" + to, 'reason': safeCell_(reason),
      'status': direct ? 'Disetujui' : 'Menunggu', 'created at': new Date(), 'created by': me.username };
    if (direct) { obj['decided by'] = me.username; obj['decided at'] = new Date(); }
    appendObj_(sh, obj);
    log_(me, 'leave-request', '', id + ' ' + forUser.username + ' ' + kind + ' ' + from + '..' + to);
    out = schedule_(me, weekOf_(parseIso_(from)));
  } finally { unlock_(lock); }
  if (!direct) {
    try {
      readUsers_().filter(function (x) { return x.role === 'admin' && x.active && x.email; }).forEach(function (a) {
        MailApp.sendEmail({ to: a.email, name: 'Project Tracker', subject: '🌴 Pengajuan ' + kind.toLowerCase() + ': ' + forUser.name,
          htmlBody: emailShell_('Halo ' + esc_(a.name) + ',', esc_(forUser.name) + ' mengajukan <b>' + esc_(kind.toLowerCase()) + '</b> ' + esc_(from) + (to !== from ? ' s.d. ' + esc_(to) : '') + '.' +
            (reason ? '<br><i>' + esc_(reason) + '</i>' : '') + '<br>Putuskan di menu <b>Jadwal</b>.') });
      });
    } catch (e) { Logger.log('Email cuti: ' + e); }
  }
  return out;
}
function leaveCancel_(me, id) {
  var lock = lock_(20000);
  try {
    var l = readLeaves_().filter(function (x) { return x.id === id; })[0];
    if (!l) throw new Error('Pengajuan tidak ditemukan. Muat ulang data.');
    if (me.role !== 'admin' && (l.username !== me.username || l.status !== 'Menunggu')) throw new Error('Hanya pengajuan Anda yang masih menunggu yang bisa dibatalkan.');
    writeObj_(schedSheet_(CFG.LEAVE_SHEET, LEAVE_HEADERS), l.row, { 'status': 'Dibatalkan', 'decided by': me.username, 'decided at': new Date() });
    log_(me, 'leave-cancel', '', id);
    return schedule_(me, weekOf_(parseIso_(l.from)));
  } finally { unlock_(lock); }
}
function leaveDecide_(me, id, decision, note) {
  if (decision !== 'approve' && decision !== 'reject') throw new Error('Keputusan tidak valid');
  var lock = lock_(20000), l, out;
  try {
    l = readLeaves_().filter(function (x) { return x.id === id; })[0];
    if (!l) throw new Error('Pengajuan tidak ditemukan. Muat ulang data.');
    if (l.status !== 'Menunggu') throw new Error('Pengajuan ini sudah diputuskan. Data dimuat ulang.');
    writeObj_(schedSheet_(CFG.LEAVE_SHEET, LEAVE_HEADERS), l.row, { 'status': decision === 'approve' ? 'Disetujui' : 'Ditolak', 'decided by': me.username, 'decided at': new Date(), 'note': safeCell_(String(note || '').trim().slice(0, 500)) });
    log_(me, 'leave-' + decision, '', id);
    out = schedule_(me, weekOf_(parseIso_(l.from)));
  } finally { unlock_(lock); }
  var u = findUser_(l.username);
  if (u && u.email && u.active) {
    try {
      MailApp.sendEmail({ to: u.email, name: 'Project Tracker', subject: (decision === 'approve' ? '✅ ' : '↩️ ') + l.kind + ' ' + (decision === 'approve' ? 'disetujui' : 'ditolak'),
        htmlBody: emailShell_('Halo ' + esc_(u.name) + ',', 'Pengajuan ' + esc_(l.kind.toLowerCase()) + ' ' + esc_(l.from) + (l.to !== l.from ? ' s.d. ' + esc_(l.to) : '') + ' <b>' + (decision === 'approve' ? 'disetujui' : 'ditolak') + '</b> oleh ' + esc_(me.name) + '.' + (note ? '<br><i>' + esc_(note) + '</i>' : '') +
          (decision === 'approve' ? '<br>Deadline task yang jatuh di rentang ini otomatis mundur sesuai jumlah hari kerja ' + esc_(l.kind.toLowerCase()) + '.' : '')) });
    } catch (e) { Logger.log('Email keputusan cuti: ' + e); }
  }
  return out;
}

// ===================== Onboarding anggota baru =====================
var ONBOARD_MANUAL = ['guide', 'org'];
function onboardState_(u) {
  var v = String(u && u.onboard || '');
  if (!v || v === 'done') return null;
  var m = v.split(':')[1] || '';
  return m ? m.split(',').filter(function (x) { return ONBOARD_MANUAL.indexOf(x) >= 0; }) : [];
}
function onboardInfo_(me, tasks) {
  var u = findUser_(me.username), manual = onboardState_(u);
  if (!manual) return null;
  var chosen = u.wfoExempt || Object.keys(readSchedRows_()).some(function (k) { return k.split('|')[1] === u.username; });
  var steps = { account: !!u.email, wfo: !!chosen, guide: manual.indexOf('guide') >= 0, org: manual.indexOf('org') >= 0,
    task: (tasks || []).some(function (t) { return t.status === 'Done' || t.status === 'Review' || Number(t.stage) >= 3; }) };
  return { steps: steps };
}
function onboardStep_(me, step) {
  var u = findUser_(me.username);
  if (!u) throw new Error('UNAUTHORIZED');
  var manual = onboardState_(u);
  if (!manual) return { onboard: u.onboard || '' };
  var val;
  if (step === 'done') val = 'done';
  else if (ONBOARD_MANUAL.indexOf(step) >= 0) { if (manual.indexOf(step) < 0) manual.push(step); val = 'pending:' + manual.join(','); }
  else throw new Error('Langkah tidak dikenal');
  var lock = lock_(20000);
  try {
    var sh = sheet_(CFG.USERS_SHEET);
    ensureHeaders_(sh, USER_HEADERS);
    writeObj_(sh, u.row, { 'onboard': val });
    invalidateUsers_();
  } finally { unlock_(lock); }
  return { onboard: val };
}

// ===================== Tugas harian otomatis: task berulang & laporan =====================
var REPEATS = ['daily', 'weekly', 'monthly'];
function normRepeat_(v) { v = String(v || '').trim().toLowerCase(); return REPEATS.indexOf(v) >= 0 ? v : ''; }
function ymdUtc_(s) { var p = String(s).split('-'); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])); }
function addDaysIso_(s, n) { var d = ymdUtc_(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
/** Apakah task berpola `repeat` (mulai pada tpl.startDate) muncul lagi pada `today` (yyyy-MM-dd)? */
function repeatDue_(tpl, today) {
  var start = String(tpl.startDate || '');
  if (!tpl.repeat || !/^\d{4}-\d{2}-\d{2}$/.test(start) || today <= start) return false;
  var d = ymdUtc_(today), s = ymdUtc_(start), dow = d.getUTCDay();
  if (tpl.repeat === 'daily') return dow >= 1 && dow <= 5;
  if (tpl.repeat === 'weekly') return dow === s.getUTCDay();
  if (tpl.repeat === 'monthly') {
    var last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    return d.getUTCDate() === Math.min(s.getUTCDate(), last);
  }
  return false;
}
function runRecurring_(today) {
  var props = PropertiesService.getScriptProperties(), sys = { username: 'otomatis', name: 'Otomatis', role: 'admin' }, made = [];
  allTasks_().forEach(function (t) {
    if (!t.repeat || !t.id || t.status === 'Hold' || t.type === 'Request') return;
    var owner = findUser_(t.owner);
    if (!owner || !owner.active || !owner.sheetName) return;
    if (!repeatDue_(t, today)) return;
    var key = 'REP_' + t.id;
    if (props.getProperty(key) === today) return;
    var span = /^\d{4}-\d{2}-\d{2}$/.test(String(t.endDate)) && /^\d{4}-\d{2}-\d{2}$/.test(String(t.startDate)) ? Math.max(0, Math.round((ymdUtc_(t.endDate) - ymdUtc_(t.startDate)) / 864e5)) : 0;
    if (t.repeat === 'daily') span = 0;
    try {
      var r = saveTask_(sys, { owner: t.owner, code: t.code, task: t.task, startDate: today, endDate: addDaysIso_(today, span), startTime: t.startTime, endTime: t.endTime,
        priority: t.priority || 'Medium', status: 'Backlog', notes: t.notes, type: t.type, repeatOf: t.id });
      props.setProperty(key, today); made.push(r.id);
    } catch (e) { Logger.log('Task berulang ' + t.id + ': ' + e); }
  });
  return made;
}
/** Pemicu harian dibuat otomatis saat admin membuka aplikasi (sekali saja). */
function ensureDailyTrigger_() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('DAILY_TRIG') === '1') return;
  try {
    var has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'runDailyJobs'; });
    if (!has) ScriptApp.newTrigger('runDailyJobs').timeBased().atHour(CFG.DAILY_HOUR).everyDays(1).inTimezone(tz_()).create();
    props.setProperty('DAILY_TRIG', '1');
  } catch (e) { Logger.log('Pemicu harian: ' + e); }
}
function runDailyJobs() {
  resetMemo_();
  var tz = tz_(), now = new Date(), today = Utilities.formatDate(now, tz, 'yyyy-MM-dd'), props = PropertiesService.getScriptProperties();
  if (props.getProperty('DAILY_LAST') === today) return;
  props.setProperty('DAILY_LAST', today);
  if (fbMode_()) {
    try { fbRecurring_(today); } catch (e) { Logger.log('Task berulang: ' + e); }
    try { if (calEnabled_()) fbCalFull_(); } catch (e) { Logger.log('Calendar penuh: ' + e); }
  } else try { if (runRecurring_(today).length) dataCacheClear_(); } catch (e) { Logger.log('Task berulang: ' + e); }
  try { if (Utilities.formatDate(now, tz, 'u') === '1') sendTeamReport_('week', now); } catch (e) { Logger.log('Laporan mingguan: ' + e); }
  try { if (Utilities.formatDate(now, tz, 'd') === '1') sendTeamReport_('month', now); } catch (e) { Logger.log('Laporan bulanan: ' + e); }
}

var MONTHS_ID_ = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
/** Rentang laporan: minggu lalu (Senin–Minggu) atau bulan lalu, relatif terhadap `now`. */
function reportRange_(kind, now) {
  var tz = tz_(), today = parseIso_(Utilities.formatDate(now, tz, 'yyyy-MM-dd'));
  if (kind === 'month') {
    var y = Number(Utilities.formatDate(today, tz, 'yyyy')), m = Number(Utilities.formatDate(today, tz, 'M')) - 1;
    var pm = m === 0 ? 11 : m - 1, py = m === 0 ? y - 1 : y;
    var from = parseIso_(py + '-' + ('0' + (pm + 1)).slice(-2) + '-01'), to = new Date(today.getTime() - 1 - (Number(Utilities.formatDate(today, tz, 'd')) - 1) * 864e5);
    return { from: from, to: to, label: MONTHS_ID_[pm] + ' ' + py, title: 'Laporan bulanan tim' };
  }
  var mon = parseIso_(weekOf_(today)), from2 = new Date(mon.getTime() - 7 * 864e5), to2 = new Date(mon.getTime() - 1);
  var f = function (d, withYear) { return Utilities.formatDate(d, tz, 'd') + ' ' + MONTHS_ID_[Number(Utilities.formatDate(d, tz, 'M')) - 1].slice(0, 3) + (withYear ? ' ' + Utilities.formatDate(d, tz, 'yyyy') : ''); };
  return { from: from2, to: to2, label: f(from2) + ' – ' + f(to2, true), title: 'Laporan mingguan tim' };
}
function sendTeamReport_(kind, now) {
  var L = PTLogic, rg = reportRange_(kind, now || new Date());
  var people = srcUsers_().filter(function (u) { return u.active && u.sheetName && !u.orgOnly; });
  var active = {}; people.forEach(function (u) { active[u.username] = u; });
  var all = srcWithLeaves_(srcTasks_().filter(function (t) { return active[t.owner]; }));
  var tasks = all.filter(function (t) { return !L.isRequest(t); });
  var range = { from: rg.from, to: rg.to }, sum = L.summarize(tasks, range, now);
  var per = L.byPerson(tasks, range, now).filter(function (p) { return p.total; })
    .sort(function (a, b) { return ((b.onTimeRate || 0) - (a.onTimeRate || 0)) || (b.over - a.over) || (b.done - a.done); });
  var wl = L.workload(all, now), full = people.filter(function (u) { return wl[u.username] && wl[u.username].level === 'full'; });
  var overdueNow = people.map(function (u) { return { u: u, n: (wl[u.username] || {}).overdue || 0 }; }).filter(function (x) { return x.n; });
  var iso = function (d) { return Utilities.formatDate(d, tz_(), 'yyyy-MM-dd'); }, f0 = iso(rg.from), t0 = iso(rg.to);
  var leaves = srcApprovedLeaves_().filter(function (l) { return active[l.username] && l.from <= t0 && f0 <= l.to; });
  var reqDone = all.filter(function (t) { return L.isRequest(t) && L.isDone(t) && t.doneAt && new Date(t.doneAt) >= rg.from && new Date(t.doneAt) <= rg.to; }).length;
  var pct = function (x) { return x === null || x === undefined ? '–' : Math.round(x * 100) + '%'; };
  var tile = function (label, val, sub, color) {
    return '<td style="width:33%;padding:6px"><div style="background:#f4f6f8;border-radius:10px;padding:12px 14px"><div style="font-size:12px;color:#5d6670">' + label + '</div>' +
      '<div style="font-size:22px;font-weight:700;color:' + (color || '#17181a') + ';margin-top:2px">' + val + '</div><div style="font-size:11.5px;color:#8a8c90">' + sub + '</div></div></td>';
  };
  var td = 'style="padding:7px 8px;border-bottom:1px solid #e3e4df;font-size:13px"', tdn = 'style="padding:7px 8px;border-bottom:1px solid #e3e4df;font-size:13px;text-align:right"';
  var body = '<p style="color:#5d6670;margin:0 0 10px">Periode <b>' + esc_(rg.label) + '</b> · ' + people.length + ' anggota aktif</p>' +
    '<table style="width:100%;border-collapse:separate;margin:0 -6px"><tr>' +
    tile('Tepat waktu', pct(sum.onTimeRate), (sum.over + sum.ontime) + ' dari ' + (sum.over + sum.ontime + sum.late) + ' task selesai', '#1f6fb2') +
    tile('Task selesai', sum.done + ' / ' + sum.total, 'penyelesaian ' + pct(sum.completionRate)) +
    tile('Overperforming', sum.over, 'lebih cepat dari rencana', '#2f8a3b') + '</tr><tr>' +
    tile('Selesai terlambat', sum.late, 'done setelah deadline', '#c93636') +
    tile('Artikel selesai', sum.articleDone, sum.avgReviewMs ? 'rata² review admin ' + L.humanWork(sum.avgReviewMs) : 'periode ini') +
    tile('Request selesai', reqDone, 'kategori terpisah') + '</tr></table>';
  if (per.length) {
    body += '<h3 style="margin:22px 0 6px;font-size:15px">Per orang</h3><table style="width:100%;border-collapse:collapse"><tr style="color:#8a8c90;font-size:11.5px;text-align:left">' +
      '<th ' + td + '>Nama</th><th ' + tdn + '>Task</th><th ' + tdn + '>Done</th><th ' + tdn + '>Tepat waktu</th><th ' + tdn + '>Over</th><th ' + tdn + '>Telat</th><th ' + tdn + '>Overdue</th></tr>' +
      per.map(function (p) { return '<tr><td ' + td + '><b>' + esc_(p.name) + '</b></td><td ' + tdn + '>' + p.total + '</td><td ' + tdn + '>' + p.done + '</td><td ' + tdn + '>' + pct(p.onTimeRate) + '</td><td ' + tdn + '>' + (p.over ? '★ ' + p.over : '0') + '</td><td ' + tdn + '>' + p.late + '</td><td ' + tdn + '>' + p.overdue + '</td></tr>'; }).join('') + '</table>';
  }
  var notes = [];
  if (per.length && per[0].onTimeRate !== null) notes.push('🏆 <b>Terbaik:</b> ' + esc_(per[0].name) + ' (' + pct(per[0].onTimeRate) + ' tepat waktu' + (per[0].over ? ', ★' + per[0].over : '') + ')');
  if (overdueNow.length) notes.push('⚠️ <b>Terlambat saat ini:</b> ' + overdueNow.map(function (x) { return esc_(x.u.name) + ' (' + x.n + ')'; }).join(', '));
  if (full.length) notes.push('📦 <b>Beban penuh:</b> ' + full.map(function (u) { return esc_(u.name) + ' (' + wl[u.username].active + ' sedang dikerjakan)'; }).join(', '));
  if (leaves.length) notes.push('🌴 <b>Cuti/izin:</b> ' + leaves.map(function (l) { return esc_((active[l.username] || {}).name || l.username) + ' — ' + esc_(l.kind.toLowerCase()) + ' ' + esc_(l.from) + (l.to !== l.from ? ' s.d. ' + esc_(l.to) : ''); }).join('; '));
  if (notes.length) body += '<h3 style="margin:22px 0 6px;font-size:15px">Catatan</h3><p style="line-height:1.7;margin:0">' + notes.join('<br>') + '</p>';
  var subject = '📊 ' + rg.title + ' · ' + rg.label + ': ' + pct(sum.onTimeRate) + ' tepat waktu, ' + sum.done + ' task selesai';
  MailApp.sendEmail({ to: CFG.REPORT_TO, name: 'Project Tracker', subject: subject, htmlBody: emailShell_(esc_(rg.title) + ' — ' + esc_(rg.label), body) });
  return { to: CFG.REPORT_TO, subject: subject, period: rg.label };
}


// ===================== Komentar task =====================
var COMMENT_HEADERS = ['ID', 'Task ID', 'Author', 'Kind', 'Text', 'Mentions', 'Created At', 'Edited At', 'Deleted'];
var COMMENT_EDIT_MIN = 15;
function readComments_(taskId) {
  var sh = sheet_(CFG.COMMENT_SHEET), out = [];
  if (!sh || sh.getLastRow() < 2) return out;
  var col = colMap_(sh);
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues().forEach(function (r, i) {
    var id = String(r[col['id']] || ''); if (!id) return;
    var tid = String(r[col['task id']] || '');
    if (taskId && tid !== taskId) return;
    out.push({ id: id, row: i + 2, taskId: tid, author: String(r[col['author']] || ''), kind: String(r[col['kind']] || 'user'),
      text: String(r[col['text']] || '').replace(/^'(?=[=+\-@])/, ''), mentions: String(r[col['mentions']] || '').split(',').filter(Boolean),
      createdAt: normStamp_(r[col['created at']]), editedAt: normStamp_(r[col['edited at']]), deleted: bool_(r[col['deleted']]) });
  });
  return out;
}
/** Jumlah komentar (tanpa catatan sistem & yang dihapus) per task + waktu & penulis komentar terakhir — ringan, ikut cache data. */
function cachedCommentCounts_() {
  try {
    return cached_('ccounts', function () {
      var m = {};
      readComments_().forEach(function (c) {
        if (c.deleted || c.kind.indexOf('sys') === 0) return;
        var x = m[c.taskId] || (m[c.taskId] = { n: 0, last: '', by: '' });
        x.n++; if (!x.last || c.createdAt >= x.last) { x.last = c.createdAt; x.by = c.author; }
      });
      return m;
    });
  } catch (e) { return {}; }
}
function sysNote_(taskId, me, text, tone) {
  if (!taskId || !text) return;
  try {
    appendObj_(schedSheet_(CFG.COMMENT_SHEET, COMMENT_HEADERS), { 'id': 'KM' + newId_().replace(/^T/, ''), 'task id': taskId, 'author': me.username,
      'kind': tone ? 'sys:' + tone : 'sys', 'text': safeCell_(String(text).slice(0, 600)), 'created at': new Date() });
  } catch (e) { Logger.log('catatan sistem: ' + e); }
}
function commentPeople_() {
  return readUsers_().filter(function (u) { return u.active && !u.orgOnly; }).map(function (u) { return { username: u.username, name: u.name, position: u.position || '' }; });
}
function commentsOf_(me, taskId) {
  taskId = String(taskId || '');
  if (!taskId) throw new Error('Task ID kosong');
  var names = {}; readUsers_().forEach(function (u) { names[u.username] = u.name; });
  var list = readComments_(taskId).filter(function (c) { return !c.deleted; }).map(function (c) {
    var o = { id: c.id, author: c.author, authorName: names[c.author] || (c.author === 'otomatis' ? 'Otomatis' : c.author), kind: c.kind.indexOf('sys') === 0 ? 'sys' : 'user',
      tone: c.kind.split(':')[1] || '', text: c.text, mentions: c.mentions, createdAt: c.createdAt, editedAt: c.editedAt };
    o.canEdit = o.kind === 'user' && c.author === me.username && Date.now() - new Date(c.createdAt).getTime() < COMMENT_EDIT_MIN * 6e4;
    o.canDelete = o.kind === 'user' && (o.canEdit || me.role === 'admin');
    return o;
  }).sort(function (a, b) { return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0; });
  return { taskId: taskId, comments: list, people: commentPeople_() };
}
function commentAdd_(me, taskId, text, mentions) {
  taskId = String(taskId || ''); text = String(text || '').trim();
  if (!text) throw new Error('Komentar kosong');
  if (text.length > 2000) throw new Error('Komentar maksimal 2.000 karakter.');
  var task = cachedTasks_().filter(function (t) { return t.id === taskId; })[0];
  if (!task) throw new Error('Task tidak ditemukan. Muat ulang data.');
  var people = readUsers_().filter(function (u) { return u.active && !u.orgOnly; });
  var ment = (Array.isArray(mentions) ? mentions : []).map(function (x) { return String(x).toLowerCase(); })
    .filter(function (un, i, a) { return a.indexOf(un) === i && un !== me.username; })
    .map(function (un) { return people.filter(function (u) { return u.username === un; })[0]; })
    .filter(function (u) { return u && text.indexOf('@' + u.name) >= 0; });
  var lock = lock_(20000), out;
  try {
    appendObj_(schedSheet_(CFG.COMMENT_SHEET, COMMENT_HEADERS), { 'id': 'KM' + newId_().replace(/^T/, ''), 'task id': taskId, 'author': me.username, 'kind': 'user',
      'text': safeCell_(text), 'mentions': ment.map(function (u) { return u.username; }).join(','), 'created at': new Date() });
    log_(me, 'comment', taskId, text.slice(0, 80));
    out = commentsOf_(me, taskId);
  } finally { unlock_(lock); }
  ment.forEach(function (u) {
    if (!u.email) return;
    try {
      MailApp.sendEmail({ to: u.email, name: 'Project Tracker', subject: '💬 ' + me.name + ' menyebut Anda: ' + shortTitle_(task.task),
        htmlBody: emailShell_('Halo ' + esc_(u.name) + ',', esc_(me.name) + ' menyebut Anda di komentar task:<blockquote style="margin:10px 0;padding:8px 12px;border-left:3px solid #255473;background:#f4f6f8">' +
          esc_(text).replace(/\n/g, '<br>') + '</blockquote>' + taskTableHtml_([task], true)) });
    } catch (e) { Logger.log('Email sebutan: ' + e); }
  });
  return out;
}
function findComment_(id) {
  var c = readComments_().filter(function (x) { return x.id === id; })[0];
  if (!c || c.deleted) throw new Error('Komentar tidak ditemukan. Muat ulang.');
  return c;
}
function commentEdit_(me, id, text) {
  text = String(text || '').trim();
  if (!text) throw new Error('Komentar kosong');
  if (text.length > 2000) throw new Error('Komentar maksimal 2.000 karakter.');
  var lock = lock_(20000);
  try {
    var c = findComment_(id);
    if (c.kind !== 'user' || c.author !== me.username) throw new Error('Hanya penulis yang bisa mengubah komentar ini.');
    if (Date.now() - new Date(c.createdAt).getTime() >= COMMENT_EDIT_MIN * 6e4) throw new Error('Komentar hanya bisa diubah dalam ' + COMMENT_EDIT_MIN + ' menit setelah dikirim.');
    writeObj_(schedSheet_(CFG.COMMENT_SHEET, COMMENT_HEADERS), c.row, { 'text': safeCell_(text), 'edited at': new Date() });
    return commentsOf_(me, c.taskId);
  } finally { unlock_(lock); }
}
function commentDelete_(me, id) {
  var lock = lock_(20000);
  try {
    var c = findComment_(id);
    if (c.kind !== 'user') throw new Error('Catatan sistem tidak bisa dihapus.');
    var own = c.author === me.username && Date.now() - new Date(c.createdAt).getTime() < COMMENT_EDIT_MIN * 6e4;
    if (!own && me.role !== 'admin') throw new Error('Komentar hanya bisa dihapus penulisnya dalam ' + COMMENT_EDIT_MIN + ' menit, atau oleh admin.');
    writeObj_(schedSheet_(CFG.COMMENT_SHEET, COMMENT_HEADERS), c.row, { 'deleted': true });
    log_(me, 'comment-delete', c.taskId, id);
    return commentsOf_(me, c.taskId);
  } finally { unlock_(lock); }
}


// ===================== Firebase: akses Firestore & Auth dari Apps Script =====================
// Memakai OAuth akun pemilik skrip (pemilik proyek Firebase) → tidak perlu file kunci rahasia dan tidak terikat Security Rules.
function fbToken_() { return ScriptApp.getOAuthToken(); }
function fbFetch_(method, url, body) {
  var opt = { method: method, muteHttpExceptions: true, contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + fbToken_(), 'X-Goog-User-Project': CFG.FB_PROJECT } };
  if (body !== undefined) opt.payload = JSON.stringify(body);
  var res = UrlFetchApp.fetch(url, opt), code = res.getResponseCode(), txt = res.getContentText();
  var json = txt ? JSON.parse(txt) : {};
  if (code >= 300) {
    var err = new Error('Firebase ' + code + ': ' + ((json.error && (json.error.message || json.error.status)) || txt).toString().slice(0, 300));
    err.fbCode = code; err.fbMessage = json.error && json.error.message; throw err;
  }
  return json;
}
// ---------- Firestore REST ----------
function fsRoot_() { return 'projects/' + CFG.FB_PROJECT + '/databases/(default)/documents'; }
function fsUrl_(path) { return CFG.FS_BASE + '/' + fsRoot_() + (path ? '/' + path : ''); }
function fsEnc_(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return isFinite(v) && Math.floor(v) === v && Math.abs(v) < 9e15 ? { integerValue: String(v) } : { doubleValue: v };
  if (isDate_(v)) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: v.length ? { values: v.map(fsEnc_) } : {} };
  if (typeof v === 'object') { var f = {}; Object.keys(v).forEach(function (k) { if (v[k] !== undefined) f[k] = fsEnc_(v[k]); }); return { mapValue: { fields: f } }; }
  return { stringValue: String(v) };
}
function fsDec_(x) {
  if (!x) return null;
  if ('stringValue' in x) return x.stringValue;
  if ('integerValue' in x) return Number(x.integerValue);
  if ('doubleValue' in x) return Number(x.doubleValue);
  if ('booleanValue' in x) return x.booleanValue;
  if ('timestampValue' in x) return new Date(x.timestampValue).toISOString();
  if ('nullValue' in x) return null;
  if ('arrayValue' in x) return (x.arrayValue.values || []).map(fsDec_);
  if ('mapValue' in x) return fsFields_(x.mapValue.fields || {});
  return null;
}
function fsFields_(fields) { var o = {}; Object.keys(fields || {}).forEach(function (k) { o[k] = fsDec_(fields[k]); }); return o; }
function fsDocObj_(d) { var o = fsFields_(d.fields); o._id = d.name.split('/').pop(); return o; }
function fsGet_(path) {
  try { return fsDocObj_(fbFetch_('get', fsUrl_(path))); }
  catch (e) { if (e.fbCode === 404) return null; throw e; }
}
function fsList_(collection) {
  var out = [], token = '';
  do {
    var r = fbFetch_('get', fsUrl_(collection) + '?pageSize=300' + (token ? '&pageToken=' + encodeURIComponent(token) : ''));
    (r.documents || []).forEach(function (d) { out.push(fsDocObj_(d)); });
    token = r.nextPageToken || '';
  } while (token);
  return out;
}
/** Tulis banyak dokumen sekaligus (maks. 500 per commit). writes: [{ path, data } | { path, merge: {...} } | { path, del: true }] */
function fsCommit_(writes) {
  for (var i = 0; i < writes.length; i += 450) {
    var part = writes.slice(i, i + 450).map(function (w) {
      var name = fsRoot_() + '/' + w.path;
      if (w.del) return { delete: name };
      var obj = w.data || w.merge, f = fsEnc_(obj).mapValue.fields;
      var o = { update: { name: name, fields: f } };
      if (w.merge) o.updateMask = { fieldPaths: Object.keys(obj).map(function (k) { return /^[A-Za-z_][A-Za-z_0-9]*$/.test(k) ? k : '`' + k + '`'; }) };
      return o;
    });
    fbFetch_('post', CFG.FS_BASE + '/projects/' + CFG.FB_PROJECT + '/databases/(default)/documents:commit', { writes: part });
  }
}
function fsSet_(path, data) { fsCommit_([{ path: path, data: data }]); }
function fsMerge_(path, data) { fsCommit_([{ path: path, merge: data }]); }

// ---------- Firebase Auth (admin) ----------
function authEmail_(username) { return String(username).toLowerCase() + '@' + CFG.FB_EMAIL_DOMAIN; }
function authBase_() { return CFG.AUTH_BASE + '/v1/projects/' + CFG.FB_PROJECT; }
function authLookup_(username) {
  var r = fbFetch_('post', authBase_() + '/accounts:lookup', { email: [authEmail_(username)] });
  return (r.users || [])[0] || null;
}
/** Buat akun login, atau setel ulang password bila sudah ada. */
function authUpsert_(username, password, displayName) {
  var acc = authLookup_(username);
  if (acc) {
    fbFetch_('post', authBase_() + '/accounts:update', { localId: acc.localId, password: password, disableUser: false, displayName: displayName || acc.displayName });
    return acc.localId;
  }
  var r = fbFetch_('post', authBase_() + '/accounts', { email: authEmail_(username), password: password, displayName: displayName || username, emailVerified: true });
  return r.localId;
}
function authDisable_(username, disabled) {
  var acc = authLookup_(username); if (!acc) return false;
  fbFetch_('post', authBase_() + '/accounts:update', { localId: acc.localId, disableUser: !!disabled });
  return true;
}
/** Verifikasi ID token Firebase dari aplikasi → pengguna (dipakai aksi yang tetap lewat Apps Script). */
function authVerify_(idToken) {
  var res = UrlFetchApp.fetch(CFG.AUTH_BASE + '/v1/accounts:lookup?key=' + CFG.FB_API_KEY,
    { method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: String(idToken || '') }) });
  var j = JSON.parse(res.getContentText() || '{}'), acc = (j.users || [])[0];
  if (res.getResponseCode() >= 300 || !acc || !acc.email) throw new Error('UNAUTHORIZED');
  var un = acc.email.split('@')[0], d = fsGet_('users/' + un);
  if (!d || d.active !== true || d.orgOnly) throw new Error('UNAUTHORIZED');
  return { username: un, name: d.name || un, role: d.role === 'admin' ? 'admin' : 'member' };
}

// ---------- Login lama → akun Firebase (migrasi bertahap) ----------
/** Dipanggil aplikasi versi Firebase bila login Firebase gagal: cek password lama; bila benar & belum pernah dimigrasi,
 *  buat akun Firebase dengan password yang sama. Setelah dimigrasi, password lama tidak berlaku lagi di sini. */
function fbLogin_(username, password) {
  username = String(username || '').trim().toLowerCase();
  var cache = CacheService.getScriptCache(), failKey = 'fail_' + username, fails = Number(cache.get(failKey) || 0);
  if (fails >= CFG.MAX_LOGIN_FAIL) throw new Error('Terlalu banyak percobaan. Coba lagi dalam ' + CFG.LOCK_MINUTES + ' menit.');
  var u = findUser_(username);
  var bad = function () { cache.put(failKey, String(fails + 1), CFG.LOCK_MINUTES * 60); return new Error('Username atau password salah'); };
  if (!u || !u.active || u.orgOnly) throw bad();
  var doc = fsGet_('users/' + username);
  if (doc && doc.authMigrated) throw bad();   // sudah pindah: password diperiksa Firebase, bukan hash lama
  if (hash_(String(password || ''), u.salt) !== u.hash) throw bad();
  if (String(password).length < 6) throw new Error('Password terlalu pendek untuk sistem baru. Minta admin mereset password Anda.');
  cache.remove(failKey);
  authUpsert_(username, String(password), u.name);
  fsMerge_('users/' + username, { authMigrated: true, mustChange: !!u.mustChange });
  log_({ username: username }, 'fb-login-migrate', '', '');
  return { email: authEmail_(username), migrated: true };
}


/** Diagnosis akses Firebase: jalankan dari editor (fbDiagnose → Run) dan kirim isi Execution log bila ada masalah. */
function fbDiagnose() {
  var tok = ScriptApp.getOAuthToken(), get = function (url, opt) {
    var r = UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + tok } }, opt || {}));
    return r.getResponseCode() + ' ' + r.getContentText().replace(/\s+/g, ' ').slice(0, 400);
  };
  var info = {};
  try { info = JSON.parse(UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + tok, { muteHttpExceptions: true }).getContentText()); } catch (e) { info = { error: String(e) }; }
  Logger.log('1. Akun skrip: ' + (info.email || '(tidak terlihat — wajar bila scope email tidak diminta)'));
  Logger.log('2. Scope token: ' + (info.scope || JSON.stringify(info)));
  Logger.log('3. Izin di proyek ' + CFG.FB_PROJECT + ': ' + get('https://cloudresourcemanager.googleapis.com/v1/projects/' + CFG.FB_PROJECT + ':testIamPermissions',
    { method: 'post', contentType: 'application/json', payload: JSON.stringify({ permissions: ['datastore.entities.create', 'datastore.entities.get', 'firebaseauth.users.create', 'cloudmessaging.messages.create'] }) }));
  Logger.log('4. Baca Firestore tanpa header proyek: ' + get(fsUrl_('settings/diag')));
  Logger.log('5. Baca Firestore dengan header proyek: ' + get(fsUrl_('settings/diag'), { headers: { Authorization: 'Bearer ' + tok, 'X-Goog-User-Project': CFG.FB_PROJECT } }));
  try { fsSet_('settings/diag', { at: new Date(), ok: true }); Logger.log('6. Tulis Firestore: BERHASIL'); }
  catch (e) { Logger.log('6. Tulis Firestore: GAGAL — ' + e.message); }
}


// ---------- Aksi versi Firebase yang butuh server (dipanggil aplikasi dengan ID token) ----------
function fbRoute_(a, b) {
  var me = authVerify_(b.idToken);
  var needAdmin = function () { if (me.role !== 'admin') throw new Error('Hanya admin yang boleh melakukan ini'); };
  switch (a) {
    case 'saveUserNew': needAdmin(); return fbCreateUser_(me, b.user || {});
    case 'resetPassword': needAdmin(); return fbResetPassword_(me, b.username);
    case 'deleteUser': needAdmin(); return fbDeleteUser_(me, b.username, b.confirm);
    case 'exportBriefDoc': return fbExportBrief_(me, b.briefId);
    case 'sendReport': needAdmin(); return sendTeamReport_(b.kind === 'month' ? 'month' : 'week', new Date());
    case 'dispatch': return fbDispatch_(me, b.ids, b.appUrl);
    case 'aiCheck': return aiCheck_(me, b.taskId, b.stage);
    case 'aiFix': return aiFix_(me, b.taskId, b.stage);
    case 'aiMark': return aiMark_(me, b.taskId, b.stage, b.sid, b.reason, b.undo);
    case 'aiAllow': return aiAllow_(me, b.taskId, b.stage);
    case 'aiStatus': needAdmin(); return aiStatus_(me);
    case 'aiSettings': return aiSaveSettings_(me, b.settings || {});
    case 'ideaSave': return ideaSave_(me, b);
    case 'ideaReview': return ideaReview_(me, b);
    case 'ideaReply': return ideaReply_(me, b);
    case 'ideaAsk': return ideaAsk_(me, b);
    case 'docUpload': return docUpload_(me, b);
    case 'docAnalyze': return docAnalyze_(me, b);
    case 'docAsk': return docAsk_(me, b);
    case 'docTrash': return docTrash_(me, b);
    case 'ideaFinal': return ideaFinal_(me, b);
    case 'ideaSkip': return ideaSkip_(me, b);
    case 'bankList': return bankList_();
    case 'bankSave': return bankSave_(me, b);
    case 'bankSubmit': return bankSubmit_(me, b);
    case 'bankDecide': return bankDecide_(me, b);
    case 'bankDelete': return bankDelete_(me, b);
    case 'bankUse': return bankUse_(me, b);
    case 'testPush': return { sent: pushTo_(me.username, { title: '🔔 Push uji', body: 'Push notification berjalan di perangkat ini.', tag: 'test-' + Date.now(), view: 'settings' }, '') };
  }
  throw new Error('Aksi tidak dikenal');
}
function fbCreateUser_(me, data) {
  var username = slug_(data.username || data.name || '');
  if (!username) throw new Error('Username wajib diisi');
  if (fsGet_('users/' + username)) throw new Error('Username "' + username + '" sudah dipakai');
  var orgOnly = !!data.orgOnly;
  var doc = { name: String(data.name || username).trim().slice(0, 80), role: data.role === 'admin' && !orgOnly ? 'admin' : 'member', active: true,
    position: String(data.position || '').trim().slice(0, 80), reportsTo: String(data.reportsTo || '').toLowerCase(), division: String(data.division || '').trim().slice(0, 60),
    skills: String(data.skills || '').trim().slice(0, 120), joined: /^\d{4}-\d{2}$/.test(String(data.joined || '')) ? data.joined : '',
    orgOnly: orgOnly, wfoExempt: !!data.wfoExempt, hasTasks: !orgOnly && data.hasTasks !== false, onboard: orgOnly ? '' : 'pending',
    mustChange: !orgOnly, authMigrated: !orgOnly, createdAt: new Date() };
  var pw = orgOnly ? '' : tempPassword_();
  if (!orgOnly) authUpsert_(username, pw, doc.name);
  var w = [{ path: 'users/' + username, data: doc }];
  if (data.email) w.push({ path: 'private/' + username, data: { email: cleanEmail_(data.email) } });
  fsCommit_(w);
  log_(me, 'fb-create-user', '', username);
  var out = { user: Object.assign({ username: username, sheetName: doc.hasTasks ? doc.name : '', email: data.email ? cleanEmail_(data.email) : '' }, doc) };
  out.user.createdAt = doc.createdAt.toISOString();
  if (pw) out.password = pw;
  return out;
}
function fbResetPassword_(me, username) {
  username = String(username || '').toLowerCase();
  var d = fsGet_('users/' + username);
  if (!d || d.orgOnly) throw new Error('Pengguna tidak ditemukan');
  var pw = tempPassword_();
  authUpsert_(username, pw, d.name);
  fsMerge_('users/' + username, { mustChange: true, authMigrated: true });
  log_(me, 'fb-reset-password', '', username);
  return { password: pw };
}
function fbDeleteUser_(me, username, confirm) {
  username = String(username || '').toLowerCase();
  if (username === me.username) throw new Error('Anda tidak bisa menghapus akun sendiri');
  var d = fsGet_('users/' + username);
  if (!d) throw new Error('Pengguna tidak ditemukan');
  if (d.active) throw new Error('Nonaktifkan akun ini dulu sebelum menghapusnya');
  var tasks = fsList_('tasks').filter(function (t) { return t.owner === username; });
  if (tasks.length && String(confirm || '').trim().toLowerCase() !== username) throw new Error('Ketik username "' + username + '" untuk mengonfirmasi penghapusan');
  var w = [];
  tasks.forEach(function (t) { var id = t._id; delete t._id; w.push({ path: 'archiveTasks/' + id, data: Object.assign(t, { archivedAt: new Date(), archivedBy: me.username }) }); w.push({ path: 'tasks/' + id, del: true }); });
  fsList_('users').forEach(function (u) { if (u.reportsTo === username) w.push({ path: 'users/' + u._id, merge: { reportsTo: '' } }); });
  w.push({ path: 'users/' + username, del: true }, { path: 'private/' + username, del: true });
  fsCommit_(w);
  try { var acc = authLookup_(username); if (acc) fbFetch_('post', authBase_() + '/accounts:delete', { localId: acc.localId }); } catch (e) { Logger.log('Hapus akun login: ' + e); }
  log_(me, 'fb-delete-user', '', username + ' (' + tasks.length + ' task diarsipkan)');
  return { ok: true, username: username, archived: tasks.length ? 'arsip di Firestore (archiveTasks)' : '', tasks: tasks.length };
}
function fbExportBrief_(me, id) {
  var b = fsGet_('briefs/' + String(id || ''));
  if (!b) throw new Error('Brief tidak ditemukan (mungkin sudah dihapus). Muat ulang data.');
  b.id = b._id; delete b._id;
  if (b.type === 'Sosmed' || b.type === 'Request') throw new Error('Google Doc hanya untuk brief artikel.');
  var t = b.taskId ? fsGet_('tasks/' + b.taskId) : null;
  if (me.role !== 'admin' && !PTLogic.isOn(t, me.username) && b.createdBy !== me.username) throw new Error('Hanya admin dan penulisnya yang bisa mengekspor brief ini.');
  var task = t ? Object.assign({ id: b.taskId, ownerName: ((fsGet_('users/' + t.owner) || {}).name) || t.owner }, t) : null;
  var name = 'Brief — ' + (b.keyword || b.title || b.id) + (task && task.code ? ' [' + task.code + ']' : '');
  var doc = null;
  if (b.docUrl) { try { doc = DocumentApp.openByUrl(b.docUrl); doc.setName(name); } catch (e) { doc = null; } }
  if (!doc) {
    doc = DocumentApp.create(name);
    try { DriveApp.getFileById(doc.getId()).moveTo(briefFolder_()); } catch (e) { Logger.log('Pindah folder: ' + e); }
  }
  writeBriefDoc_(doc, b, task);
  doc.saveAndClose();
  var file = DriveApp.getFileById(doc.getId());
  [task && task.owner, b.createdBy, me.username].filter(Boolean).forEach(function (un) {
    var p = fsGet_('private/' + un);
    if (p && p.email) { try { file.addEditor(p.email); } catch (e) { Logger.log('Bagikan ke ' + p.email + ': ' + e); } }
  });
  var url = doc.getUrl ? doc.getUrl() : file.getUrl();
  fsMerge_('briefs/' + b.id, { docUrl: url });
  b.docUrl = url;
  return { url: url, brief: b };
}

// ---------- Pemindahan data Sheets → Firestore ----------
var MIG_STAMP = 'migrasi';
function migUserDoc_(u) {
  return { name: u.name, role: u.role, active: !!u.active, position: u.position || '', reportsTo: u.reportsTo || '', division: u.division || '',
    skills: u.skills || '', joined: u.joined || '', orgOnly: !!u.orgOnly, wfoExempt: !!u.wfoExempt, hasTasks: !!u.sheetName,
    legacySheet: u.sheetName || '', onboard: u.onboard || '', mustChange: !!u.mustChange };
}
function migTaskDoc_(t, createdBy) {
  var o = { owner: t.owner, code: t.code || '', task: t.task, startDate: t.startDate || '', endDate: t.endDate || '',
    startTime: t.startTime || '', endTime: t.endTime || '', status: t.status || 'Backlog', priority: t.priority || 'Medium',
    startedAt: t.startedAt || '', doneAt: t.doneAt || '', reviewAt: t.reviewAt || '', notes: t.notes || '',
    results: t.results || [], resultNote: t.resultNote || '', type: t.type || 'Non-artikel', stage: t.stage || 0,
    liveUrl: t.liveUrl || '', aiCheckUrl: t.aiCheckUrl || '', stageLog: t.stageLog || [],
    repeat: t.repeat || '', repeatOf: t.repeatOf || '', updatedBy: MIG_STAMP, updatedAt: new Date() };
  if (createdBy) o.createdBy = createdBy;
  return o;
}
/** Hapus semua data uji coba di Firestore (task, brief, komentar, jadwal, cuti, notifikasi, dll.) lalu salin ulang dari spreadsheet.
 *  Akun login & status migrasinya tetap. Dipakai saat peralihan supaya perubahan selama masa beta tidak terbawa. */
function migrateFresh() {
  resetMemo_();
  var cols = ['tasks', 'projects', 'briefs', 'schedule', 'schedRequests', 'holidays', 'leaves', 'comments', 'notifications', 'serverMeta'], w = [];
  cols.forEach(function (c) { fsList_(c).forEach(function (d) { w.push({ path: c + '/' + d._id, del: true }); }); });
  fsCommit_(w);
  Logger.log('Dihapus: ' + w.length + ' dokumen');
  return migrateToFirestore();
}
/** Salin seluruh data dari spreadsheet ke Firestore. Aman dijalankan berulang (menimpa per ID). Akun login tidak disentuh. */
function migrateToFirestore() {
  resetMemo_();
  var w = [], count = {}, add = function (col, id, data, merge) { w.push(merge ? { path: col + '/' + id, merge: data } : { path: col + '/' + id, data: data }); count[col] = (count[col] || 0) + 1; };
  var users = readUsers_();
  users.forEach(function (u) {
    var existing = null;
    try { existing = fsGet_('users/' + u.username); } catch (e) { existing = null; }
    var d = migUserDoc_(u);
    if (existing && existing.authMigrated) { d.authMigrated = true; delete d.mustChange; }   // jangan timpa status akun yang sudah pindah
    add('users', u.username, d, true);
    if (u.email) add('private', u.username, { email: u.email }, true);
  });
  var briefs = readBriefs_(), creatorOf = {};
  briefs.forEach(function (b) { if (b.taskId && (b.type === 'Request' || b.type === 'Sosmed')) creatorOf[b.taskId] = b.createdBy; });
  var ids = {};
  personSheets_().forEach(function (p) {
    var sh = p.sheet, col = colMap_(sh);
    if (sh.getLastRow() < 2) return;
    sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues().forEach(function (r, i) {
      var t = rowTask_(r, null, col, sh, p.user, i + 2);
      if (!t || !t.id || ids[t.id]) return;   // tanpa ID / ganda dilewati (jalankan Setup dulu)
      ids[t.id] = 1;
      add('tasks', t.id, migTaskDoc_(t, creatorOf[t.id]));
      var g = function (k) { return col[k] === undefined ? '' : r[col[k]]; };
      var meta = { calStartId: String(g('cal start id') || ''), calDueId: String(g('cal due id') || ''), calSync: String(g('cal sync') || ''), reminded: String(g('reminded') || '') };
      if (meta.calStartId || meta.calDueId || meta.reminded) add('serverMeta', t.id, meta);
    });
  });
  cachedProjects_().forEach(function (pr) {
    if (!pr.code) return;
    add('projects', pr.code, { project: pr.project || '', pic: pr.pic || '', start: pr.start || '', end: pr.end || '', priority: pr.priority || '', status: pr.status || '' });
  });
  briefs.forEach(function (b) {
    add('briefs', b.id, { taskId: b.taskId, owner: b.owner, createdBy: b.createdBy, type: b.type, status: b.status, keyword: b.keyword, title: b.title,
      data: b.data || {}, docUrl: b.docUrl || '', createdAt: b.createdAt || '', updatedAt: b.updatedAt || '', updatedBy: b.updatedBy || '', statusAt: b.statusAt || '' });
  });
  var rows = readSchedRows_();
  Object.keys(rows).forEach(function (k) { var r = rows[k]; add('schedule', r.week + '_' + r.username, { week: r.week, username: r.username, days: r.days, source: r.source }); });
  readSchedReqs_().forEach(function (q) { var o = Object.assign({}, q); delete o.row; delete o.id; add('schedRequests', q.id, o); });
  var hol = readHolidays_(); Object.keys(hol).forEach(function (d) { add('holidays', d, { name: hol[d] }); });
  readLeaves_().forEach(function (l) { var o = Object.assign({}, l); delete o.row; delete o.id; add('leaves', l.id, o); });
  readComments_().forEach(function (c) {
    add('comments', c.id, { taskId: c.taskId, author: c.author, kind: c.kind, text: c.text, mentions: c.mentions, deleted: !!c.deleted,
      createdAt: c.createdAt ? new Date(c.createdAt) : new Date(), editedAt: c.editedAt ? new Date(c.editedAt) : null });
  });
  fsCommit_(w);
  fsSet_('settings/migration', { lastRun: new Date(), counts: count });
  var msg = 'Data disalin ke Firestore:\n' + Object.keys(count).map(function (k) { return '• ' + k + ': ' + count[k]; }).join('\n');
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { Logger.log(msg); }
  return count;
}

// ===================== Push notification & email notifikasi (versi Firebase) =====================
// Aplikasi menulis dokumen notifications/{id}; server mengirim push (FCM HTTP v1) dan/atau email lalu menandainya terkirim.
var NOTIF_TITLE_ = { mention: '💬 Anda disebut di komentar', assign: '＋ Task baru untuk Anda', review: '⏳ Pengajuan review', returned: '↩ Task dikembalikan',
  approved: '✓ Task disetujui', request: '✉ Request', leave: '🌴 Cuti & izin', sched: '🗓 Jadwal kerja' };

/** Kueri sederhana satu kolom: fsQuery_('devices', 'username', 'EQUAL', 'ari'). */
function fsQuery_(collection, field, op, value) {
  var r = fbFetch_('post', fsUrl_('') + ':runQuery', { structuredQuery: { from: [{ collectionId: collection }],
    where: { fieldFilter: { field: { fieldPath: field }, op: op || 'EQUAL', value: fsEnc_(value) } } } });
  return (r || []).filter(function (x) { return x.document; }).map(function (x) { return fsDocObj_(x.document); });
}

/** Kirim satu pesan data-only ke satu perangkat. Hasil: 'ok' | 'gone' (token tidak berlaku) | 'error'. */
function fcmSend_(token, data) {
  var strs = {};
  Object.keys(data || {}).forEach(function (k) { if (data[k] !== undefined && data[k] !== null) strs[k] = String(data[k]); });
  var res = UrlFetchApp.fetch('https://fcm.googleapis.com/v1/projects/' + CFG.FB_PROJECT + '/messages:send', {
    method: 'post', muteHttpExceptions: true, contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + fbToken_(), 'X-Goog-User-Project': CFG.FB_PROJECT },
    payload: JSON.stringify({ message: { token: token, data: strs, webpush: { headers: { Urgency: 'high', TTL: '86400' } } } }) });
  var code = res.getResponseCode(), txt = res.getContentText() || '';
  if (code < 300) return 'ok';
  if (code === 404 || /UNREGISTERED|registration token|not a valid FCM/i.test(txt)) return 'gone';
  Logger.log('FCM ' + code + ': ' + txt.slice(0, 300));
  return 'error';
}

/** Push ke semua perangkat seseorang. kind 'mention' / 'deadline' mengikuti setelan orang itu; '' = selalu. Hasil: jumlah perangkat yang menerima. */
function pushTo_(username, data, kind) {
  if (kind) {
    var prefs = ((fsGet_('private/' + username) || {}).prefs) || {};
    if (kind === 'mention' && prefs.pushMention === false) return 0;
    if (kind === 'deadline' && prefs.pushDeadline === false) return 0;
  }
  var sent = 0, gone = [];
  fsQuery_('devices', 'username', 'EQUAL', username).forEach(function (d) {
    var r = fcmSend_(d._id, data);
    if (r === 'ok') sent++; else if (r === 'gone') gone.push({ path: 'devices/' + d._id, del: true });
  });
  if (gone.length) fsCommit_(gone);
  return sent;
}

function fbDispatch_(me, ids, appUrl) {
  ids = (ids || []).slice(0, 50);
  var base = /^https:\/\/[a-z0-9-]+\.github\.io\/[\w\-\/]*$/i.test(String(appUrl || '')) ? String(appUrl) : appUrl_();
  var out = { push: 0, email: 0 }, done = [], users = {}, priv = {};
  var userOf = function (u) { if (!(u in users)) users[u] = fsGet_('users/' + u); return users[u]; };
  var privOf = function (u) { if (!(u in priv)) priv[u] = fsGet_('private/' + u) || {}; return priv[u]; };
  ids.forEach(function (id) {
    try {
      var n = fsGet_('notifications/' + String(id));
      if (!n || n.from !== me.username || n.dispatched) return;
      done.push({ path: 'notifications/' + n._id, merge: { dispatched: true } });
      var to = userOf(n.to);
      if (!to || to.active !== true || to.orgOnly) return;
      var title = NOTIF_TITLE_[n.type] || 'Project Tracker', sent = 0;
      if (n.push) sent = pushTo_(n.to, { title: title, body: n.text || '', tag: 'n-' + n._id, taskId: n.taskId || '', view: n.view || '' }, n.type === 'mention' ? 'mention' : '');
      out.push += sent ? 1 : 0;
      // email: jenis penting selalu; @sebutan hanya bila push tidak sampai ke perangkat mana pun
      var email = privOf(n.to).email;
      if (email && (n.email || (n.type === 'mention' && !sent))) {
        var link = !base ? '' : base + (base.indexOf('?') < 0 ? '?' : '&') + (n.taskId ? 'task=' + encodeURIComponent(n.taskId) : 'view=' + encodeURIComponent(n.view || 'mine'));
        MailApp.sendEmail({ to: email, name: 'Project Tracker', subject: title.replace(/^\S+\s/, '') + (n.title ? ': ' + shortTitle_(n.title) : ''),
          htmlBody: emailShell_('Halo ' + esc_(to.name || n.to) + ',', '<p>' + esc_(n.text || '') + '</p>' + (link ? '<p><a href="' + esc_(link) + '">Buka Project Tracker</a></p>' : '')) });
        out.email++;
      }
    } catch (e) { Logger.log('dispatch ' + id + ': ' + e); }
  });
  if (done.length) fsCommit_(done);
  return out;
}

// ---------- Push deadline: 2 jam sebelum & saat terlewat (pemicu tiap 15 menit) ----------
function installPushDeadlines() {
  var has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'runPushDeadlines'; });
  if (!has) ScriptApp.newTrigger('runPushDeadlines').timeBased().everyMinutes(15).create();
  runPushDeadlines();
  try { SpreadsheetApp.getUi().alert('Push deadline aktif: dicek setiap 15 menit dari data Firebase.'); } catch (e) { /* dijalankan dari editor */ }
}
function runPushDeadlines(now, preTasks, byU) {
  if (fbMode_() && !preTasks) return 0;   // setelah peralihan: dijalankan dari runFbAutomation
  now = isDate_(now) ? now : new Date();
  var L = PTLogic, nowMs = now.getTime(), meta = fsGet_('serverMeta/pushDeadline') || {}, sent = {}, keep = {}, count = 0;
  try { sent = JSON.parse(meta.sent || '{}'); } catch (e) { sent = {}; }
  // hanya task yang belum selesai yang dibaca (hemat kuota baca Firestore)
  var tasks = preTasks || fsQuery_('tasks', 'status', 'NOT_IN', ['Done', 'Recurring']).filter(function (t) { return t.owner && !L.isDone(t) && t.endDate; })
    .map(function (t) { var x = Object.assign({}, t); x.id = t._id; return x; });
  if (!preTasks) try {
    var lv = fsList_('leaves').filter(function (l) { return l.status === 'Disetujui'; });
    if (lv.length) L.applyLeaves(tasks, lv);
  } catch (e) { Logger.log('cuti: ' + e); }
  var active = {};
  if (byU) Object.keys(byU).forEach(function (k) { if (byU[k].active === true && !byU[k].orgOnly) active[k] = true; });
  else fsList_('users').forEach(function (u) { if (u.active === true && !u.orgOnly) active[u._id] = true; });
  tasks.forEach(function (t) {
    if (!active[t.owner] || L.isDone(t) || t.status === 'Recurring') return;
    var end = L.schedule(t).end; if (!end) return;
    var iso = end.toISOString(), left = end.getTime() - nowMs, kind = '';
    if (left <= 0 && left > -36 * 3600e3) kind = 'overdue';
    else if (left > 0 && left <= 2 * 3600e3) kind = 'due120';
    if (!kind) return;
    var key = t.id + '|' + kind + '|' + iso;
    keep[key] = sent[key] || nowMs;
    if (sent[key]) return;
    var hhmm = Utilities.formatDate(end, tz_(), 'HH:mm');
    var data = kind === 'overdue'
      ? { title: '⚠ Deadline terlewat', body: t.task + ' — deadline ' + hhmm + ' sudah lewat.', tag: key, taskId: t.id, view: 'mine' }
      : { title: '⏰ Deadline 2 jam lagi', body: t.task + ' — deadline pukul ' + hhmm + '.', tag: key, taskId: t.id, view: 'mine' };
    [t.owner].concat(L.members(t)).forEach(function (u) { if (!active[u]) return; try { if (pushTo_(u, data, 'deadline')) count++; } catch (e) { Logger.log('push deadline ' + t.id + ' ' + u + ': ' + e); } });
  });
  // simpan penanda: yang masih relevan saja (penanda lama terhapus sendiri)
  Object.keys(sent).forEach(function (k) { if (!(k in keep) && nowMs - sent[k] < 3 * 864e5) keep[k] = sent[k]; });
  fsSet_('serverMeta/pushDeadline', { sent: JSON.stringify(keep), runAt: now });
  return count;
}


// ===================== Tahap 5: otomatisasi membaca Firebase =====================
// Saklar BACKEND (Script Properties): 'sheets' (default) atau 'firebase'. Setelah peralihan semua pekerjaan otomatis
// membaca Firestore, dan spreadsheet menjadi salinan baca-saja yang diperbarui tiap malam (runNightlyBackup).
function backend_() { try { return PropertiesService.getScriptProperties().getProperty('BACKEND') === 'firebase' ? 'firebase' : 'sheets'; } catch (e) { return 'sheets'; } }
function fbMode_() { return backend_() === 'firebase'; }

// ---------- data dari Firestore (bentuk sama dengan data Sheets) ----------
function fbUsers_() {
  if (MEMO_.fbUsers) return MEMO_.fbUsers;
  var priv = {};
  fsList_('private').forEach(function (p) { priv[p._id] = p; });
  MEMO_.fbUsers = fsList_('users').map(function (u) {
    var p = priv[u._id] || {};
    return { username: u._id, name: u.name || u._id, role: u.role === 'admin' ? 'admin' : 'member', active: u.active === true,
      email: String(p.email || '').trim(), prefs: p.prefs || {}, sheetName: u.hasTasks ? (u.legacySheet || u.name || u._id) : '',
      hasTasks: !!u.hasTasks, legacySheet: u.legacySheet || '', orgOnly: !!u.orgOnly, position: u.position || '', reportsTo: u.reportsTo || '',
      division: u.division || '', skills: u.skills || '', joined: u.joined || '', wfoExempt: !!u.wfoExempt, onboard: u.onboard || '', mustChange: !!u.mustChange };
  });
  return MEMO_.fbUsers;
}
function fbUserMap_() { var m = {}; fbUsers_().forEach(function (u) { m[u.username] = u; }); return m; }
function fbTaskOf_(d, byU) {
  var t = Object.assign({}, d);
  t.id = d._id; delete t._id;
  t.ownerName = (byU[t.owner] || {}).name || t.owner;
  t.results = Array.isArray(t.results) ? t.results : [];
  t.stageLog = Array.isArray(t.stageLog) ? t.stageLog : [];
  t.status = t.status || 'Backlog';
  return t;
}
function fbTasks_() {
  if (MEMO_.fbTasks) return MEMO_.fbTasks;
  var byU = fbUserMap_();
  MEMO_.fbTasks = fsList_('tasks').map(function (d) { return fbTaskOf_(d, byU); }).filter(function (t) { return t.task && t.owner; });
  return MEMO_.fbTasks;
}
function fbApprovedLeaves_() {
  if (MEMO_.fbLeaves) return MEMO_.fbLeaves;
  MEMO_.fbLeaves = fsList_('leaves').filter(function (l) { return l.status === 'Disetujui'; }).map(function (l) { return { username: l.username, from: l.from, to: l.to, kind: l.kind }; });
  return MEMO_.fbLeaves;
}
/** Sumber data sesuai saklar BACKEND — dipakai laporan dll. */
function srcUsers_() { return fbMode_() ? fbUsers_() : readUsers_(); }
function srcTasks_() { return fbMode_() ? fbTasks_() : allTasks_(); }
function srcApprovedLeaves_() { return fbMode_() ? fbApprovedLeaves_() : approvedLeaves_(); }
function srcWithLeaves_(tasks) {
  try { var lv = srcApprovedLeaves_(); if (lv.length) PTLogic.applyLeaves(tasks, lv); } catch (e) { Logger.log('cuti: ' + e); }
  return tasks;
}

/** Kueri satu kolom dengan nilai apa pun (Date → timestamp). */
function fsWhere_(collection, field, op, value) { return fsQuery_(collection, field, op, value); }
/** Kueri rentang pada satu kolom: a <= field <= b. */
function fsRange_(collection, field, a, b) {
  var f = function (op, v) { return { fieldFilter: { field: { fieldPath: field }, op: op, value: fsEnc_(v) } }; };
  var r = fbFetch_('post', fsUrl_('') + ':runQuery', { structuredQuery: { from: [{ collectionId: collection }],
    where: { compositeFilter: { op: 'AND', filters: [f('GREATER_THAN_OR_EQUAL', a), f('LESS_THAN_OR_EQUAL', b)] } } } });
  return (r || []).filter(function (x) { return x.document; }).map(function (x) { return fsDocObj_(x.document); });
}
/** Ambil banyak dokumen sekaligus → { id: doc } (yang tidak ada dilewati). */
function fsGetMany_(collection, ids) {
  var out = {};
  for (var i = 0; i < ids.length; i += 100) {
    var part = ids.slice(i, i + 100);
    if (!part.length) continue;
    var r = fbFetch_('post', fsUrl_('') + ':batchGet', { documents: part.map(function (id) { return fsRoot_() + '/' + collection + '/' + id; }) });
    (r || []).forEach(function (x) { if (x.found) { var d = fsDocObj_(x.found); out[d._id] = d; } });
  }
  return out;
}

/** Jumlah dokumen satu koleksi lewat kueri agregasi (±1 baca per 1.000 dokumen, bukan 1 baca per dokumen). */
function fsCount_(collection) {
  var r = fbFetch_('post', fsUrl_('') + ':runAggregationQuery', { structuredAggregationQuery: {
    structuredQuery: { from: [{ collectionId: collection }] }, aggregations: [{ alias: 'n', count: {} }] } });
  var row = (r || [])[0] || {}, v = row.result && row.result.aggregateFields && row.result.aggregateFields.n;
  return v ? Number(v.integerValue || 0) : 0;
}

// ---------- Calendar ----------
/** Sinkron event Calendar untuk daftar task. meta: { taskId: serverMeta } — ID event & tanda isi. Hasil: tulis serverMeta. */
function fbCalTasks_(tasks, byU, meta, cal) {
  var w = [];
  tasks.forEach(function (t) {
    try {
      var m = meta[t.id] || {}, tm = taskTimes_(t), sig = calSig_(t, byU[t.owner], tm);
      if (sig === String(m.calSync || '')) return;
      deleteEvent_(cal, m.calStartId); deleteEvent_(cal, m.calDueId);
      var ids = sig ? calEvents_(cal, t, byU[t.owner], tm) : ['', ''];
      w.push({ path: 'serverMeta/' + t.id, merge: { calStartId: ids[0], calDueId: ids[1], calSync: sig } });
    } catch (e) { Logger.log('Calendar ' + t.id + ': ' + e); }
  });
  if (w.length) fsCommit_(w);
  return w.length;
}
/** Sinkron penuh (harian): semua task + bersihkan event task yang sudah dihapus. */
function fbCalFull_() {
  var cal = getCalendar_(), byU = fbUserMap_(), tasks = fbTasks_(), have = {}, meta = {};
  fsList_('serverMeta').forEach(function (m) { meta[m._id] = m; });
  tasks.forEach(function (t) { have[t.id] = 1; });
  emptyCalTrash_(cal);
  var n = fbCalTasks_(tasks, byU, meta, cal), gone = [];
  Object.keys(meta).forEach(function (id) {
    var m = meta[id];
    if (have[id] || !(m.calStartId || m.calDueId)) return;
    deleteEvent_(cal, m.calStartId); deleteEvent_(cal, m.calDueId);
    gone.push({ path: 'serverMeta/' + id, del: true });
  });
  if (gone.length) fsCommit_(gone);
  return { synced: n, removed: gone.length };
}

// ---------- pemicu 15 menit setelah peralihan ----------
/** Calendar (task yang berubah), email ke admin saat ada pengajuan review, status project, email pengingat & push deadline. */
function runFbAutomation(forceFull) {
  if (!fbMode_()) return null;
  resetMemo_();
  var props = PropertiesService.getScriptProperties(), running = Number(props.getProperty('FB_AUTO_RUNNING') || 0);
  if (running && Date.now() - running < 6 * 60000) return null;
  props.setProperty('FB_AUTO_RUNNING', String(Date.now()));
  var out = { changed: 0, calendar: 0, reviews: 0, projects: 0, emails: 0, pushes: 0 };
  try {
    var now = new Date(), state = fsGet_('serverMeta/auto') || {}, byU = fbUserMap_();
    var last = state.lastRun && forceFull !== true ? new Date(state.lastRun) : null;
    // 1) task yang berubah sejak putaran lalu (putaran pertama: semua)
    var changed = (last ? fsWhere_('tasks', 'updatedAt', 'GREATER_THAN', new Date(last.getTime() - 2 * 60000)) : fsList_('tasks'))
      .map(function (d) { return fbTaskOf_(d, byU); }).filter(function (t) { return t.task && t.owner; });
    // email diganti → semua task aktif orang itu ikut disinkron ulang ke Calendar
    if (last) {
      var seen = {}; changed.forEach(function (t) { seen[t.id] = 1; });
      fsWhere_('private', 'updatedAt', 'GREATER_THAN', new Date(last.getTime() - 2 * 60000)).forEach(function (p) {
        fsWhere_('tasks', 'owner', 'EQUAL', p._id).map(function (d) { return fbTaskOf_(d, byU); })
          .forEach(function (t) { if (!seen[t.id] && t.task && !PTLogic.isDone(t)) { seen[t.id] = 1; changed.push(t); } });
      });
    }
    out.changed = changed.length;
    var meta = changed.length ? fsGetMany_('serverMeta', changed.map(function (t) { return t.id; })) : {};
    if (calEnabled_() && changed.length) out.calendar = fbCalTasks_(changed, byU, meta, getCalendar_());
    // 2) pengajuan review baru → email admin (sekali per pengajuan)
    var reviews = [], rw = [];
    changed.forEach(function (t) {
      if (t.status !== 'Review' || !t.reviewAt || PTLogic.isRequest(t)) return;
      var key = 'review|' + new Date(t.reviewAt).getTime(), sent = String((meta[t.id] || {}).reminded || '').split(',').filter(String);
      if (sent.indexOf(key) >= 0) return;
      reviews.push(t); sent.push(key);
      (meta[t.id] = meta[t.id] || {}).reminded = sent.slice(-6).join(',');
      rw.push({ path: 'serverMeta/' + t.id, merge: { reminded: meta[t.id].reminded } });
    });
    if (reviews.length && calEnabled_()) { fbEmailReviews_(reviews); out.reviews = reviews.length; }
    if (rw.length) fsCommit_(rw);
    // 3) status project mengikuti task
    var codes = {}; changed.forEach(function (t) { if (t.code) codes[t.code] = 1; });
    out.projects = fbSyncProjects_(Object.keys(codes));
    // 4) deadline: task dengan deadline di sekitar hari ini (hemat baca: rentang tanggal saja)
    var tz = tz_(), iso = function (d) { return Utilities.formatDate(d, tz, 'yyyy-MM-dd'); };
    var win = fsRange_('tasks', 'endDate', iso(new Date(now.getTime() - 12 * 864e5)), iso(new Date(now.getTime() + 2 * 864e5)))
      .map(function (d) { return fbTaskOf_(d, byU); }).filter(function (t) { return t.task && t.owner && wantsReminders_(t); });
    srcWithLeaves_(win);
    if (calEnabled_() && win.length) out.emails = fbEmailReminders_(win, byU, now);
    out.pushes = runPushDeadlines(now, win, byU);
    fsSet_('serverMeta/auto', { lastRun: now, last: out });
  } finally { props.deleteProperty('FB_AUTO_RUNNING'); }
  return out;
}
function fbEmailReviews_(tasks) {
  fbUsers_().filter(function (u) { return u.role === 'admin' && u.email && u.active; }).forEach(function (a) {
    try {
      MailApp.sendEmail({ to: a.email, name: 'Project Tracker', subject: '🔎 ' + tasks.length + ' task menunggu review',
        htmlBody: emailShell_('Halo ' + esc_(a.name) + ',', 'Task berikut diajukan untuk direview. Buka menu <b>Review</b> di Project Tracker untuk menyetujui atau mengembalikan.' + taskTableHtml_(tasks, true)) });
    } catch (e) { Logger.log('Email review: ' + e); }
  });
}
/** Email 24 jam sebelum deadline & saat terlewat (sekali per tenggat). Tanda terkirim di serverMeta/{task}.reminded. */
function fbEmailReminders_(tasks, byU, now) {
  var w = [], n = 0, todo = [];
  tasks.forEach(function (t) {
    var users = [t.owner].concat(PTLogic.members(t)).map(function (u) { return byU[u]; }).filter(function (u) { return u && u.email && u.active; });
    if (!users.length) return;
    var end = PTLogic.schedule(t).end || taskTimes_(t).end;
    if (!end) return;
    var endKey = Utilities.formatDate(end, tz_(), "yyyy-MM-dd'T'HH:mm"), left = end.getTime() - now.getTime(), key = null, subject = null, intro = null;
    if (left > 0 && left <= CFG.EMAIL_DUE_HOURS * 36e5) {
      key = 'due|' + endKey; subject = '⏰ Deadline ' + humanLeft_(left) + ' lagi: ' + shortTitle_(t.task);
      intro = 'Task berikut akan mencapai deadline dalam <b>' + humanLeft_(left) + '</b>.';
    } else if (left <= 0 && -left < 48 * 36e5) {
      key = 'overdue|' + endKey; subject = '⚠️ Lewat deadline: ' + shortTitle_(t.task);
      intro = 'Task berikut sudah <b>melewati deadline</b> dan belum ditandai Done.';
    }
    if (key) todo.push({ t: t, users: users, key: key, subject: subject, intro: intro });
  });
  if (!todo.length) return 0;
  // penanda terkirim hanya dibaca untuk task yang memang masuk jendela email (hemat kuota baca)
  var meta = fsGetMany_('serverMeta', todo.map(function (x) { return x.t.id; }));
  todo.forEach(function (x) {
    var t = x.t, sent = String((meta[t.id] || {}).reminded || '').split(',').filter(String);
    if (sent.indexOf(x.key) >= 0) return;
    var okAny = false;
    x.users.forEach(function (user) {
      try {
        MailApp.sendEmail({ to: user.email, subject: x.subject, name: 'Project Tracker', htmlBody: emailShell_('Halo ' + esc_(user.name) + ',', x.intro + taskTableHtml_([t])) });
        n++; okAny = true;
      } catch (e) { Logger.log('Email pengingat ' + t.id + ' ' + user.username + ': ' + e); }
    });
    if (!okAny) return;
    sent.push(x.key);
    w.push({ path: 'serverMeta/' + t.id, merge: { reminded: sent.slice(-6).join(',') } });
  });
  if (w.length) fsCommit_(w);
  return n;
}
/** Status project mengikuti task-nya (aturan sama dengan versi Sheets). */
function fbSyncProjects_(codes) {
  if (!codes.length) return 0;
  var w = [];
  codes.forEach(function (c) {
    try {
      var p = fsGet_('projects/' + c); if (!p) return;
      var st = fsWhere_('tasks', 'code', 'EQUAL', c).map(function (t) { return t.status || 'Backlog'; });
      var next = projectStatusFor_(st, p.status || '');
      if (next && next !== p.status) w.push({ path: 'projects/' + c, merge: { status: next } });
    } catch (e) { Logger.log('Status project ' + c + ': ' + e); }
  });
  if (w.length) fsCommit_(w);
  return w.length;
}

// ---------- harian ----------
function fbDailyDigest_() {
  var tz = tz_(), now = new Date();
  if (Number(Utilities.formatDate(now, tz, 'u')) >= 6) return;
  var today = Utilities.formatDate(now, tz, 'yyyy-MM-dd'), byU = fbUserMap_(), teamOverdue = [];
  var open = srcWithLeaves_(fsWhere_('tasks', 'status', 'NOT_IN', ['Done', 'Recurring', 'Hold', 'Review'])
    .map(function (d) { return fbTaskOf_(d, byU); }).filter(function (t) { return t.task && t.owner && wantsReminders_(t); }));
  fbUsers_().filter(function (u) { return u.active && u.hasTasks && !u.orgOnly; }).forEach(function (u) {
    var mine = open.filter(function (t) { return PTLogic.isOn(t, u.username); });
    var overdue = mine.filter(function (t) { var e = PTLogic.schedule(t).end; return e && e < now; });
    var dueToday = mine.filter(function (t) { return t.endDate === today && overdue.indexOf(t) < 0; });
    var startToday = mine.filter(function (t) { return t.startDate === today && t.endDate !== today && t.status !== 'On-Progress'; });
    teamOverdue = teamOverdue.concat(overdue);
    if (!u.email || !(overdue.length + dueToday.length + startToday.length)) return;
    var body = '';
    if (overdue.length) body += '<h3 style="color:#c93636;margin:18px 0 6px">Terlambat (' + overdue.length + ')</h3>' + taskTableHtml_(overdue);
    if (dueToday.length) body += '<h3 style="margin:18px 0 6px">Deadline hari ini (' + dueToday.length + ')</h3>' + taskTableHtml_(dueToday);
    if (startToday.length) body += '<h3 style="margin:18px 0 6px">Mulai hari ini (' + startToday.length + ')</h3>' + taskTableHtml_(startToday);
    try {
      MailApp.sendEmail({ to: u.email, name: 'Project Tracker', subject: '☀️ Task hari ini: ' + dueToday.length + ' deadline' + (overdue.length ? ', ' + overdue.length + ' terlambat' : ''),
        htmlBody: emailShell_('Selamat pagi, ' + esc_(u.name) + '!', body) });
    } catch (e) { Logger.log('Ringkasan ' + u.username + ': ' + e); }
  });
  if (!teamOverdue.length) return;
  fbUsers_().filter(function (u) { return u.role === 'admin' && u.email && u.active; }).forEach(function (a) {
    try {
      MailApp.sendEmail({ to: a.email, name: 'Project Tracker', subject: '📋 Rekap tim: ' + teamOverdue.length + ' task terlambat',
        htmlBody: emailShell_('Rekap pagi tim', 'Task yang melewati deadline dan belum Done:' + taskTableHtml_(teamOverdue, true)) });
    } catch (e) { Logger.log('Rekap admin: ' + e); }
  });
}
/** Task berulang: salinan baru dibuat langsung di Firestore. */
function fbRecurring_(today) {
  var props = PropertiesService.getScriptProperties(), byU = fbUserMap_(), made = [], w = [];
  ['daily', 'weekly', 'monthly'].forEach(function (rep) {
    fsWhere_('tasks', 'repeat', 'EQUAL', rep).map(function (d) { return fbTaskOf_(d, byU); }).forEach(function (t) {
      if (t.status === 'Hold' || t.type === 'Request') return;
      var owner = byU[t.owner];
      if (!owner || !owner.active || !owner.hasTasks || !repeatDue_(t, today)) return;
      var key = 'REP_' + t.id;
      if (props.getProperty(key) === today) return;
      var span = /^\d{4}-\d{2}-\d{2}$/.test(String(t.endDate)) && /^\d{4}-\d{2}-\d{2}$/.test(String(t.startDate)) ? Math.max(0, Math.round((ymdUtc_(t.endDate) - ymdUtc_(t.startDate)) / 864e5)) : 0;
      if (t.repeat === 'daily') span = 0;
      var art = t.type === 'Artikel', id = newId_(), nowIso = new Date().toISOString();
      w.push({ path: 'tasks/' + id, data: { owner: t.owner, members: PTLogic.members(t), code: t.code || '', task: t.task, startDate: today, endDate: addDaysIso_(today, span),
        startTime: t.startTime || '', endTime: t.endTime || '', status: 'Backlog', priority: t.priority || 'Medium', notes: t.notes || '',
        type: t.type || 'Non-artikel', stage: art ? 1 : 0, stageLog: art ? [{ s: 1, t: nowIso, by: 'otomatis' }] : [],
        startedAt: '', doneAt: '', reviewAt: '', results: [], resultNote: '', liveUrl: '', aiCheckUrl: '', repeat: '', repeatOf: t.id,
        updatedBy: 'otomatis', updatedAt: new Date() } });
      props.setProperty(key, today); made.push(id);
    });
  });
  if (w.length) fsCommit_(w);
  return made;
}

// ---------- salinan malam ke Sheets (cadangan baca-saja & jalur mundur) ----------
function bkCell_(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) { var d = new Date(v); return isNaN(d) ? v : d; }
  if (typeof v === 'string' && /^[=+\-@]/.test(v)) return "'" + v;
  return v;
}
/** Tulis ulang isi satu tab: header dilengkapi, baris data lama dikosongkan, lalu ditulis sesuai urutan kolom. */
function mirrorRows_(name, headers, rows) {
  var ss = SpreadsheetApp.getActive(), sh = ss.getSheetByName(name) || ss.insertSheet(name);
  ensureHeaders_(sh, headers);
  delete MEMO_.cols[name];
  var col = colMap_(sh), width = sh.getLastColumn();
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, width).clearContent();
  if (!rows.length) return 0;
  var data = rows.map(function (o) { return bkArr_(o, col, width); });
  if (sh.getMaxRows() < data.length + 1) sh.insertRowsAfter(sh.getMaxRows(), data.length + 1 - sh.getMaxRows());
  sh.getRange(2, 1, data.length, width).setValues(data);
  return data.length;
}
function bkArr_(o, col, width) {
  var arr = []; for (var i = 0; i < width; i++) arr.push('');
  Object.keys(o).forEach(function (k) { if (col[k] !== undefined) arr[col[k]] = o[k]; });
  return arr;
}
function bkTaskRow_(t, m) {
  m = m || {};
  return { 'code': t.code || '', 'task': bkCell_(t.task), 'start date': toDateCell_(t.startDate), 'end date': toDateCell_(t.endDate), 'status': t.status,
    'start time': t.startTime || '', 'end time': t.endTime || '', 'priority': t.priority || '', 'task id': t.id, 'started at': bkCell_(t.startedAt),
    'done at': bkCell_(t.doneAt), 'notes': bkCell_(t.notes || ''), 'cal start id': m.calStartId || '', 'cal due id': m.calDueId || '', 'cal sync': m.calSync || '',
    'reminded': m.reminded || '', 'review at': bkCell_(t.reviewAt), 'result': t.results.length ? serializeResults_(t.results) : '', 'result note': bkCell_(t.resultNote || ''),
    'type': t.type || 'Non-artikel', 'stage': t.stage || '', 'live url': t.liveUrl || '', 'ai check url': t.aiCheckUrl || '',
    'stage log': t.stageLog.length ? JSON.stringify(t.stageLog) : '', 'repeat': t.repeat || '', 'repeat of': t.repeatOf || '',
    'output kind': t.outKind || '', 'industry': t.industry || '' };
}
function bkCommentRow_(c) {
  return { 'id': c._id, 'task id': c.taskId || '', 'author': c.author || '', 'kind': c.kind || 'user', 'text': bkCell_(c.text || ''), 'mentions': (c.mentions || []).join(','),
    'created at': bkCell_(c.createdAt), 'edited at': bkCell_(c.editedAt), 'deleted': !!c.deleted };
}
/** Tab task yang ikut disalin: pengguna dengan task, bukan arsip. */
function bkTaskUsers_(users) {
  return users.filter(function (u) { return u.hasTasks && u.sheetName && !/^\(arsip\)/.test(u.sheetName); });
}
/** Isi tab sebagai array baris (membaca Sheets tidak memakan kuota Firestore). */
function bkTab_(name, headers, idKey) {
  var ss = SpreadsheetApp.getActive(), sh = ss.getSheetByName(name) || ss.insertSheet(name);
  ensureHeaders_(sh, headers); delete MEMO_.cols[name];
  var col = colMap_(sh), width = sh.getLastColumn(), last = sh.getLastRow();
  var rows = last > 1 ? sh.getRange(2, 1, last - 1, width).getValues() : [];
  rows = rows.filter(function (r) { return String(r[col[idKey]] || '').trim() !== ''; });
  var idx = {}; rows.forEach(function (r, i) { idx[String(r[col[idKey]]).trim()] = i; });
  return { name: name, sh: sh, col: col, width: width, rows: rows, idx: idx, idKey: idKey, dirty: false };
}
function bkTabPut_(tab, id, obj) {
  var arr = bkArr_(obj, tab.col, tab.width);
  if (tab.idx[id] !== undefined) tab.rows[tab.idx[id]] = arr; else { tab.idx[id] = tab.rows.length; tab.rows.push(arr); }
  tab.dirty = true;
}
function bkTabDel_(tab, id) {
  if (tab.idx[id] === undefined) return;
  tab.rows.splice(tab.idx[id], 1); tab.idx = {};
  tab.rows.forEach(function (r, i) { tab.idx[String(r[tab.col[tab.idKey]]).trim()] = i; });
  tab.dirty = true;
}
function bkTabWrite_(tab) {
  var sh = tab.sh, last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, tab.width).clearContent();
  if (!tab.rows.length) return;
  if (sh.getMaxRows() < tab.rows.length + 1) sh.insertRowsAfter(sh.getMaxRows(), tab.rows.length + 1 - sh.getMaxRows());
  sh.getRange(2, 1, tab.rows.length, tab.width).setValues(tab.rows);
}
/**
 * Salinan task hanya untuk yang berubah sejak salinan terakhir.
 * Hasil null → perlu salinan penuh (ada task terhapus/pindah yang tidak bisa dipastikan).
 */
function bkTasksIncremental_(users, byU, since, prevCount, nowCount) {
  var tabs = {}, where = {}, total = 0;
  bkTaskUsers_(users).forEach(function (u) {
    var sh0 = sheet_(u.sheetName); if (sh0) try { fixStatusValidation_(sh0); } catch (e) { /* abaikan */ }
    var tab = bkTab_(u.sheetName, TASK_HEADERS, 'task id'); tabs[u.username] = tab;
    Object.keys(tab.idx).forEach(function (id) { where[id] = u.username; });
  });
  var raw = fsWhere_('tasks', 'updatedAt', 'GREATER_THAN', since);
  var fresh = raw.filter(function (d) { return !(d._id in where); }).length;
  if (nowCount !== prevCount + fresh) return null;
  var changed = raw.map(function (d) { return fbTaskOf_(d, byU); });
  var valid = changed.filter(function (t) { return t.task && t.owner; });
  var meta = valid.length ? fsGetMany_('serverMeta', valid.map(function (t) { return t.id; })) : {};
  changed.forEach(function (t) {
    var from = where[t.id];
    if (from && from !== t.owner) bkTabDel_(tabs[from], t.id);
    var tab = t.task && t.owner ? tabs[t.owner] : null;
    if (tab) bkTabPut_(tab, t.id, bkTaskRow_(t, meta[t.id]));
    else if (from && tabs[from]) bkTabDel_(tabs[from], t.id);
  });
  Object.keys(tabs).forEach(function (k) { if (tabs[k].dirty) bkTabWrite_(tabs[k]); total += tabs[k].rows.length; });
  return { total: total, changed: changed.length };
}
/** Komentar baru/diedit sejak salinan terakhir. Hasil null → perlu salinan penuh. */
function bkCommentsIncremental_(since, prevCount, nowCount) {
  var tab = bkTab_(CFG.COMMENT_SHEET, COMMENT_HEADERS, 'id'), got = {};
  fsWhere_('comments', 'createdAt', 'GREATER_THAN', since).concat(fsWhere_('comments', 'editedAt', 'GREATER_THAN', since))
    .forEach(function (c) { got[c._id] = c; });
  var list = Object.keys(got).map(function (k) { return got[k]; });
  var fresh = list.filter(function (c) { return tab.idx[c._id] === undefined; }).length;
  if (nowCount !== prevCount + fresh) return null;
  list.sort(function (a, b) { return String(a.createdAt).localeCompare(String(b.createdAt)); })
    .forEach(function (c) { bkTabPut_(tab, c._id, bkCommentRow_(c)); });
  if (tab.dirty) bkTabWrite_(tab);
  return { total: tab.rows.length, changed: list.length };
}
/**
 * Salinan Firebase → Sheets. Pemicu malam: hanya task & komentar yang berubah yang dibaca (hemat kuota baca);
 * salinan penuh seminggu sekali, saat pertama kali, saat daftar pengguna/tab berubah, atau bila dijalankan dari menu.
 */
function runNightlyBackup(e) {
  resetMemo_();
  if (!fbMode_() && !runNightlyBackup.force) {
    try { SpreadsheetApp.getUi().alert('Salinan dari Firebase hanya berjalan setelah peralihan (menu: Pindahkan otomatisasi ke Firebase).'); } catch (x) { /* pemicu */ }
    return null;
  }
  var lock = lock_(60000), count = {}, props = PropertiesService.getScriptProperties(), st = {};
  try { st = JSON.parse(props.getProperty('BK_STATE') || '{}') || {}; } catch (x) { st = {}; }
  var startedAt = new Date(), auto = !!(e && e.triggerUid);
  var full = !auto || !st.at || !st.full || startedAt.getTime() - new Date(st.full).getTime() > 6.5 * 864e5;
  var since = st.at ? new Date(new Date(st.at).getTime() - 10 * 60000) : null;
  try {
    // hitung jumlah dokumen dulu (kueri agregasi: ±1 baca per 1.000 dokumen)
    var nTasks = fsCount_('tasks'), nComments = fsCount_('comments');
    var users = fbUsers_(), byU = fbUserMap_();
    var usig = JSON.stringify(bkTaskUsers_(users).map(function (u) { return u.username + '=' + u.sheetName; }).sort());
    // Users: perbarui baris yang ada (hash password lama tetap), tambah pengguna baru
    var ush = sheet_(CFG.USERS_SHEET); ensureHeaders_(ush, USER_HEADERS); delete MEMO_.cols[CFG.USERS_SHEET];
    var ucol = colMap_(ush), rowsU = ush.getLastRow() > 1 ? ush.getRange(2, 1, ush.getLastRow() - 1, ush.getLastColumn()).getValues() : [];
    var rowOf = {}; rowsU.forEach(function (r, i) { var u = String(r[ucol['username']] || '').trim().toLowerCase(); if (u) rowOf[u] = i; });
    users.forEach(function (u) {
      var o = { 'username': u.username, 'name': u.name, 'role': u.role, 'sheet name': u.sheetName, 'active': u.active, 'email': u.email, 'position': u.position,
        'reports to': u.reportsTo, 'division': u.division, 'skills': bkCell_(u.skills), 'joined': u.joined, 'org only': u.orgOnly, 'wfo exempt': u.wfoExempt, 'onboard': u.onboard };
      var r = rowOf[u.username];
      if (r === undefined) { r = rowsU.length; rowsU.push(new Array(ush.getLastColumn()).fill('')); rowsU[r][ucol['must change']] = true; rowOf[u.username] = r; }
      Object.keys(o).forEach(function (k) { if (ucol[k] !== undefined) rowsU[r][ucol[k]] = o[k]; });
    });
    Object.keys(rowOf).forEach(function (un) { if (!byU[un] && ucol['active'] !== undefined) rowsU[rowOf[un]][ucol['active']] = false; });
    if (rowsU.length) ush.getRange(2, 1, rowsU.length, ush.getLastColumn()).setValues(rowsU);
    invalidateUsers_(); count.users = users.length;
    // Tab task per orang
    var inc = !full && st.usig === usig && typeof st.tasks === 'number' ? bkTasksIncremental_(users, byU, since, st.tasks, nTasks) : null;
    if (inc) { count.tasks = inc.total; count.tasksChanged = inc.changed; }
    else {
      var tasks = fbTasks_(), byOwner = {}, ntask = 0;
      tasks.forEach(function (t) { (byOwner[t.owner] = byOwner[t.owner] || []).push(t); });
      var meta = tasks.length ? fsGetMany_('serverMeta', tasks.map(function (t) { return t.id; })) : {};
      bkTaskUsers_(users).forEach(function (u) {
        var sh0 = sheet_(u.sheetName);
        if (sh0) try { fixStatusValidation_(sh0); } catch (x) { /* abaikan */ }
        ntask += mirrorRows_(u.sheetName, TASK_HEADERS, (byOwner[u.username] || []).map(function (t) { return bkTaskRow_(t, meta[t.id]); }));
      });
      count.tasks = ntask; count.tasksFull = true;
    }
    count.projects = mirrorRows_(CFG.MAIN_SHEET, MAIN_HEADERS, fsList_('projects').map(function (p) {
      return { 'code': p._id, 'project': bkCell_(p.project || ''), 'pic': p.pic || '', 'start': toDateCell_(p.start), 'end': toDateCell_(p.end), 'priority': p.priority || '', 'status': p.status || '' };
    }));
    count.briefs = mirrorRows_(CFG.BRIEF_SHEET, BRIEF_HEADERS, fsList_('briefs').map(function (b) {
      return { 'brief id': b._id, 'task id': b.taskId || '', 'owner': b.owner || '', 'created by': b.createdBy || '', 'type': b.type || '', 'status': b.status || '',
        'keyword': bkCell_(b.keyword || ''), 'title': bkCell_(b.title || ''), 'data': JSON.stringify(b.data || {}), 'doc url': b.docUrl || '',
        'created at': bkCell_(b.createdAt), 'updated at': bkCell_(b.updatedAt), 'updated by': b.updatedBy || '', 'status at': bkCell_(b.statusAt) };
    }));
    count.schedule = mirrorRows_(CFG.SCHED_SHEET, SCHED_HEADERS, fsList_('schedule').map(function (r) {
      return { 'week': "'" + r.week, 'username': r.username, 'days': (r.days || []).join(','), 'source': r.source || 'choice', 'updated at': bkCell_(r.updatedAt), 'updated by': r.updatedBy || '' };
    }));
    count.schedRequests = mirrorRows_(CFG.SREQ_SHEET, SREQ_HEADERS, fsList_('schedRequests').map(function (q) {
      return { 'id': q._id, 'username': q.username, 'week': "'" + q.week, 'kind': q.kind || '', 'from day': q.from || '', 'to day': q.to || '', 'reason': bkCell_(q.reason || ''),
        'status': q.status || '', 'created at': bkCell_(q.createdAt), 'decided by': q.decidedBy || '', 'decided at': bkCell_(q.decidedAt), 'note': bkCell_(q.note || '') };
    }));
    count.holidays = mirrorRows_(CFG.HOLIDAY_SHEET, HOLIDAY_HEADERS, fsList_('holidays').map(function (h) { return { 'date': toDateCell_(h._id), 'name': h.name || 'Libur' }; }));
    count.leaves = mirrorRows_(CFG.LEAVE_SHEET, LEAVE_HEADERS, fsList_('leaves').map(function (l) {
      return { 'id': l._id, 'username': l.username, 'kind': l.kind || '', 'from': toDateCell_(l.from), 'to': toDateCell_(l.to), 'reason': bkCell_(l.reason || ''), 'status': l.status || '',
        'created at': bkCell_(l.createdAt), 'created by': l.createdBy || '', 'decided by': l.decidedBy || '', 'decided at': bkCell_(l.decidedAt), 'note': bkCell_(l.note || '') };
    }));
    count.backlinks = mirrorRows_(CFG.BACKLINK_SHEET, BACKLINK_HEADERS, fsList_('backlinks').map(function (b) {
      return { 'id': b._id, 'status': b.status || '', 'tanggal tayang': toDateCell_(b.date), 'brand': b.brand || '', 'jenis': b.kind || '', 'domain': b.domain || '',
        'url sumber': b.sourceUrl || '', 'url tujuan': b.targetUrl || '', 'anchor': bkCell_(b.anchor || ''), 'dr': b.dr === undefined ? '' : b.dr, 'link': b.rel || '',
        'cara dapat': b.via || '', 'pic': b.pic || '', 'catatan': bkCell_(b.notes || ''), 'created by': b.createdBy || '', 'created at': bkCell_(b.createdAt),
        'updated at': bkCell_(b.updatedAt), 'updated by': b.updatedBy || '' };
    }));
    // Komentar (hapus-lunak tanpa editedAt baru terlihat di salinan penuh mingguan)
    var cinc = !full && typeof st.comments === 'number' ? bkCommentsIncremental_(since, st.comments, nComments) : null;
    if (cinc) { count.comments = cinc.total; count.commentsChanged = cinc.changed; }
    else {
      count.comments = mirrorRows_(CFG.COMMENT_SHEET, COMMENT_HEADERS, fsList_('comments').sort(function (a, b) { return String(a.createdAt).localeCompare(String(b.createdAt)); }).map(bkCommentRow_));
      count.commentsFull = true;
    }
    count.mode = full ? 'penuh' : 'inkremental';
    props.setProperty('BK_STATE', JSON.stringify({ at: startedAt.toISOString(), full: full ? startedAt.toISOString() : st.full, tasks: nTasks, comments: nComments, usig: usig }));
    dataCacheClear_();
    fsSet_('serverMeta/backup', { at: new Date(), counts: count });
  } finally { unlock_(lock); }
  return count;
}

// ---------- peralihan & mundur ----------
function fbSetTriggers_(on) {
  var fb = ['runFbAutomation', 'runNightlyBackup'], old = ['runReminders', 'runPushDeadlines'];
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var h = t.getHandlerFunction();
    if (fb.indexOf(h) >= 0 || (on && old.indexOf(h) >= 0)) ScriptApp.deleteTrigger(t);
  });
  if (on) {
    ScriptApp.newTrigger('runFbAutomation').timeBased().everyMinutes(15).create();
    ScriptApp.newTrigger('runNightlyBackup').timeBased().atHour(23).everyDays(1).inTimezone(tz_()).create();
  } else if (calEnabled_()) {
    ScriptApp.newTrigger('runReminders').timeBased().everyMinutes(15).create();
  }
}
/** Menu peralihan: semua pekerjaan otomatis membaca Firebase; Sheets jadi salinan baca-saja tiap malam. */
function fbCutover() {
  var props = PropertiesService.getScriptProperties();
  props.setProperty('BACKEND', 'firebase');
  ensureDailyTrigger_();
  fbSetTriggers_(true);
  var r = null; try { r = runFbAutomation(true); } catch (e) { Logger.log('Putaran pertama: ' + e); }
  var msg = 'Otomatisasi sekarang membaca Firebase.\n\n• Calendar, email pengingat, push deadline, review: tiap 15 menit\n• Ringkasan pagi, task berulang, laporan: harian seperti biasa\n• Salinan ke spreadsheet: tiap malam pukul 23.00' +
    (r ? '\n\nPutaran pertama: ' + r.changed + ' task diperiksa, ' + r.calendar + ' event Calendar diperbarui.' : '');
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { Logger.log(msg); }
  return r;
}
/** Menu mundur: salin data terbaru dari Firebase ke Sheets, lalu otomatisasi kembali membaca Sheets. */
function fbRollback() {
  var count = null;
  try { runNightlyBackup.force = true; count = runNightlyBackup(); } catch (e) { Logger.log('Salinan terakhir: ' + e); } finally { runNightlyBackup.force = false; }
  PropertiesService.getScriptProperties().setProperty('BACKEND', 'sheets');
  fbSetTriggers_(false);
  var msg = 'Otomatisasi kembali membaca spreadsheet.' + (count ? '\nData terbaru dari Firebase sudah disalin: ' + JSON.stringify(count) : '\nPERHATIAN: salinan terakhir gagal — cek log eksekusi.');
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { Logger.log(msg); }
  return count;
}

// ===================== Penilaian Claude (brief, draft, halaman live) =====================
// Kunci API disimpan di Script Properties: ANTHROPIC_API_KEY. Hasil disimpan di task: aiBrief / aiDraft / aiLive.
// Standar & bobot = dokumen "Standar SEO Artikel LinovHR". Kriteria 'auto' dihitung aplikasi; 'mix' & 'ai' dinilai Claude.
var AI_API = 'https://api.anthropic.com/v1/messages';
var AI_DEFAULTS = { gate: true, cap: 8.5, budget: 9,
  models: { brief: 'claude-sonnet-5-5', draft: 'claude-sonnet-5-5', live: 'claude-sonnet-5-5', fix: 'claude-haiku-5-5' },
  // US$ per 1 juta token [masuk, keluar] — perkiraan; dipakai untuk penghitung biaya di aplikasi
  prices: { 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5] } };
var AI_FIELD = { brief: 'aiBrief', draft: 'aiDraft', live: 'aiLive' };
var AI_STAGE_NAME = { brief: 'Brief', draft: 'Draft', live: 'Halaman live' };
var AI_RUBRIC = {
  brief: { pass: 70, must: ['kwMain', 'intent', 'competitors'], crit: [
    ['kwMain', 'Keyword utama', 10, 'ai', 'Satu keyword utama, ada volume pencarian, cocok dengan produk LinovHR'],
    ['kwSecondary', 'Keyword turunan', 8, 'ai', '3–8 keyword turunan relevan, tidak kanibal dengan artikel lain'],
    ['intent', 'Maksud pencarian', 12, 'ai', 'Jenis konten (Informasional/Consideration/Conversion) sesuai yang dicari orang untuk keyword itu'],
    ['competitors', 'Kompetitor', 12, 'mix', 'Minimal 2 kompetitor halaman 1 Google, masing-masing dengan insight yang berguna'],
    ['h1', 'H1', 8, 'mix', 'Memuat keyword utama, 40–70 karakter, menjanjikan jawaban yang jelas'],
    ['metaTitle', 'Meta title', 6, 'auto', '50–60 karakter, keyword di depan'],
    ['metaDesc', 'Meta description', 6, 'auto', '140–155 karakter, memuat keyword, ada ajakan'],
    ['structure', 'Struktur H2/H3', 15, 'ai', 'Urutan logis, menutup celah kompetitor, keyword turunan tersebar di H2'],
    ['sources', 'Sumber', 6, 'mix', 'Setiap H2 berisi data/regulasi punya sumber resmi (UU, PP, BPS, Kemnaker)'],
    ['faq', 'FAQ', 5, 'mix', '3–6 pertanyaan dari People Also Ask, jawaban 40–60 kata'],
    ['internal', 'Internal link', 5, 'auto', 'Minimal 3 ke artikel/halaman fitur LinovHR yang relevan'],
    ['cta', 'CTA', 5, 'ai', 'Mengarah ke halaman produk yang cocok dengan topik'],
    ['wordEst', 'Estimasi kata', 2, 'auto', 'Diisi dan sebanding dengan rata-rata kompetitor']] },
  draft: { pass: 75, must: ['followsBrief', 'intent', 'accuracy'], crit: [
    ['followsBrief', 'Sesuai brief', 12, 'mix', 'Semua H2/H3 di brief ada; tambahan boleh bila relevan'],
    ['intent', 'Menjawab maksud pencarian', 12, 'ai', 'Jawaban inti muncul di 100–150 kata pertama, tidak bertele-tele'],
    ['accuracy', 'Kedalaman & akurasi', 15, 'ai', 'Penjelasan lengkap, contoh nyata Indonesia, angka dan regulasi benar dan terbaru'],
    ['keyword', 'Penempatan keyword', 10, 'mix', 'Keyword utama di H1, paragraf pertama, minimal 1 H2, dan kesimpulan; alami, tidak dijejalkan'],
    ['kwSecondary', 'Keyword turunan', 6, 'auto', 'Tersebar di H2/H3 dan isi sesuai brief'],
    ['readability', 'Keterbacaan', 10, 'mix', 'Paragraf ≤ 4 kalimat, kalimat ≤ 25 kata, ada daftar/tabel untuk langkah dan perbandingan'],
    ['flow', 'Alur', 8, 'ai', 'Tidak mengulang, transisi antarbagian jelas, kesimpulan merangkum'],
    ['claims', 'Sumber & klaim', 8, 'ai', 'Setiap data, regulasi, dan statistik disertai sumber'],
    ['eeat', 'E-E-A-T', 6, 'ai', 'Ada sudut pandang praktisi HR, contoh kasus, atau langkah praktis'],
    ['links', 'Link', 5, 'auto', 'Internal link dari brief terpasang; external link ke sumber resmi'],
    ['cta', 'CTA', 4, 'mix', 'CTA di tengah dan akhir, mengarah ke fitur yang relevan'],
    ['length', 'Panjang', 4, 'auto', 'Sesuai estimasi brief (±15%)']] },
  live: { pass: 80, must: ['oneH1', 'links', 'meta'], crit: [
    ['same', 'Isi sama dengan draft disetujui', 15, 'auto', 'Kemiripan teks ≥ 95%'],
    ['meta', 'Meta title & description', 10, 'auto', 'Sama dengan brief, panjang sesuai'],
    ['url', 'URL', 6, 'mix', 'Pendek, huruf kecil, memuat keyword, tanpa tahun kecuali perlu'],
    ['oneH1', 'H1 & heading', 10, 'auto', 'Hanya satu H1; urutan H2/H3 benar, tidak ada heading kosong'],
    ['links', 'Internal link', 10, 'auto', 'Semua link brief terpasang, tidak ada link rusak'],
    ['images', 'Gambar', 8, 'mix', 'Setiap gambar punya alt text deskriptif'],
    ['format', 'Format tampil', 10, 'ai', 'Tabel, daftar, dan FAQ tampil rapi; tidak ada sisa format Google Docs'],
    ['opening', 'Paragraf pembuka', 10, 'ai', 'Langsung menjawab, memuat keyword, enak dibaca di HP'],
    ['cta', 'CTA', 8, 'mix', 'Tombol/link CTA tampil dan menuju halaman benar'],
    ['compete', 'Siap bersaing', 13, 'ai', 'Dibanding kompetitor di brief, artikel ini lebih lengkap atau lebih jelas']] }
};
var AI_STYLE = 'Gaya LinovHR: bahasa Indonesia baku tapi luwes, sapaan "Anda"; istilah yang dicari orang dijelaskan sekali; regulasi disebut nomor & tahunnya (versi terbaru); netral terhadap kompetitor; promosi LinovHR secukupnya di bagian relevan & CTA; tanpa klaim berlebihan tanpa data.';

function aiSettings_() {
  var s = {}; try { s = fsGet_('settings/ai') || {}; } catch (e) { s = {}; }
  var out = JSON.parse(JSON.stringify(AI_DEFAULTS));
  ['gate', 'cap', 'budget'].forEach(function (k) { if (s[k] !== undefined && s[k] !== null) out[k] = s[k]; });
  if (s.models) Object.keys(s.models).forEach(function (k) { if (s.models[k]) out.models[k] = s.models[k]; });
  if (s.prices) Object.keys(s.prices).forEach(function (k) { out.prices[k] = s.prices[k]; });
  if (s.pass) Object.keys(s.pass).forEach(function (k) { if (AI_RUBRIC[k] && Number(s.pass[k])) out['pass_' + k] = Number(s.pass[k]); });
  return out;
}
function aiPass_(stage, st) { return st['pass_' + stage] || AI_RUBRIC[stage].pass; }
function aiMonth_() { return Utilities.formatDate(new Date(), tz_(), 'yyyy-MM'); }
function aiUsage_() { return fsGet_('serverMeta/aiUsage_' + aiMonth_()) || { cost: 0, count: 0, inTok: 0, outTok: 0 }; }
function aiAddUsage_(model, usage, st, kind) {
  var p = st.prices[model] || [3, 15], inT = Number(usage.input_tokens || 0) + Number(usage.cache_creation_input_tokens || 0) + Number(usage.cache_read_input_tokens || 0), outT = Number(usage.output_tokens || 0);
  var searches = Number((usage.server_tool_use || {}).web_search_requests || 0);
  var cost = (inT * p[0] + outT * p[1]) / 1e6 + searches * 0.01, u = aiUsage_();
  var by = u.byKind || {}; by[kind] = Math.round(((by[kind] || 0) + cost) * 1e5) / 1e5;
  fsSet_('serverMeta/aiUsage_' + aiMonth_(), { cost: Math.round((Number(u.cost || 0) + cost) * 1e5) / 1e5, count: Number(u.count || 0) + 1,
    inTok: Number(u.inTok || 0) + inT, outTok: Number(u.outTok || 0) + outT, byKind: by, at: new Date() });
  return cost;
}

/** Panggil Claude. Hasil: { json, text, usage, model, cost, stop }.
 *  schema (opsional): JSON Structured Outputs (output_config.format) — Claude dipaksa menjawab JSON sesuai bentuk ini.
 *  Model 5.5 menolak temperature, tool_choice paksa, dan prefill; thinking aktif bila tidak diatur, jadi dimatikan
 *  (thinking: between_tools) supaya token tidak habis untuk berpikir. Bila API menolak salah satu pengaturan opsional,
 *  pengaturan itu dibuang lalu dicoba lagi. Bila jawaban terpotong/tidak terbaca, dicoba sekali lagi dengan batas token 2×. */
function aiCall_(model, system, user, maxTokens, st, kind, schema) {
  var key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!key) throw new Error('Kunci API Claude belum dipasang (Script Properties → ANTHROPIC_API_KEY).');
  var used = Number(aiUsage_().cost || 0);
  if (used >= Number(st.cap)) throw new Error('Batas biaya Penilaian Claude bulan ini sudah tercapai (US$' + used.toFixed(2) + '). Bisa dipakai lagi bulan depan, atau admin menaikkan batas di Pengaturan.');
  var tokens = maxTokens || 4000, cost = 0, out = null, tries = 0, reads = 0;
  var useSchema = !!schema, noThink = true;
  while (tries++ < 6) {
    var body = { model: model, max_tokens: tokens, system: system, messages: [{ role: 'user', content: user }] };
    if (noThink) body.thinking = { type: 'between_tools' };
    if (useSchema) body.output_config = { format: { type: 'json_schema', schema: schema } };
    var res = UrlFetchApp.fetch(AI_API, { method: 'post', muteHttpExceptions: true, contentType: 'application/json',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, payload: JSON.stringify(body) });
    var code = res.getResponseCode(), j = {};
    try { j = JSON.parse(res.getContentText() || '{}'); } catch (e) { j = {}; }
    if (code >= 300) {
      var m = (j.error && j.error.message) || res.getContentText().slice(0, 200);
      if (code === 400 && noThink && /thinking/i.test(m)) { noThink = false; continue; }
      if (code === 400 && useSchema && /output_config|json_schema|schema|format/i.test(m)) { Logger.log('Structured output ditolak: ' + m); useSchema = false; continue; }
      if (code === 401) throw new Error('Kunci API Claude ditolak. Periksa ANTHROPIC_API_KEY di Script Properties.');
      if (code === 429 || code === 529) throw new Error('Claude sedang sibuk. Coba lagi beberapa menit lagi.');
      if (/credit|billing|balance/i.test(m)) throw new Error('Saldo/batas akun Claude API habis. Cek console.anthropic.com.');
      throw new Error('Claude API ' + code + ': ' + m);
    }
    cost += aiAddUsage_(model, j.usage || {}, st, kind);
    var text = (j.content || []).filter(function (c) { return c.type === 'text'; }).map(function (c) { return c.text; }).join('');
    out = { json: aiJson_(text), text: text, usage: j.usage || {}, model: model, stop: j.stop_reason || '' };
    if ((out.json && out.stop !== 'max_tokens') || out.stop === 'refusal' || ++reads >= 2) break;
    Logger.log('Jawaban Claude belum lengkap (stop_reason=' + out.stop + '): ' + String(text).slice(0, 500));
    tokens = Math.min(tokens * 2, 16000);
  }
  if (!out) throw new Error('Claude API menolak permintaan. Coba lagi nanti.');
  out.cost = cost;
  return out;
}
/** Panggil Claude dengan akses web (web fetch untuk membuka tautan/PDF yang disebut, web search untuk mencari pembanding).
 *  Jawaban berupa teks biasa. Hasil: { text, sources: [{url,title}], model, cost, stop, fetched, searched }. */
// Pencarian hanya ke sumber berbobot: pemerintah & lembaga resmi, lembaga internasional, jurnal ilmiah, asosiasi industri (bukan berita/blog).
var AI_SRC_INTL = ['ilo.org', 'worldbank.org', 'oecd.org', 'imf.org', 'adb.org', 'unido.org', 'un.org'];
var AI_SRC_JOURNAL = ['doaj.org', 'sciencedirect.com', 'springer.com', 'tandfonline.com', 'emerald.com', 'mdpi.com', 'wiley.com', 'sagepub.com', 'jstor.org',
  'semanticscholar.org', 'researchgate.net', 'neliti.com', 'garuda.kemdikbud.go.id', 'sinta.kemdiktisaintek.go.id', 'repository.ui.ac.id', 'journal.ugm.ac.id'];
var AI_SRC_ASSOC = ['apindo.or.id', 'kadin.id', 'lpem.org', 'smeru.or.id', 'csis.or.id', 'cips-indonesia.org', 'ifg.id'];
// percobaan pertama memakai akhiran domain go.id & ac.id (semua situs pemerintah & kampus); bila API menolak, pakai daftar rinci
var AI_SRC_WIDE = ['go.id', 'ac.id'].concat(AI_SRC_INTL, AI_SRC_JOURNAL, AI_SRC_ASSOC);
var AI_SRC_LIST = ['bps.go.id', 'kemnaker.go.id', 'kemenperin.go.id', 'peraturan.bpk.go.id', 'peraturan.go.id', 'jdih.setneg.go.id', 'bi.go.id', 'ojk.go.id',
  'bpjsketenagakerjaan.go.id', 'kemenkeu.go.id', 'bappenas.go.id', 'ekon.go.id', 'kemendag.go.id', 'pertanian.go.id', 'esdm.go.id', 'kemkes.go.id', 'kemenkes.go.id',
  'kemenparekraf.go.id', 'bkpm.go.id', 'pu.go.id', 'dephub.go.id', 'kemenkopukm.go.id', 'kemdikbud.go.id', 'kemdiktisaintek.go.id', 'brin.go.id',
  'ui.ac.id', 'ugm.ac.id', 'itb.ac.id', 'ipb.ac.id', 'unair.ac.id', 'undip.ac.id', 'unpad.ac.id', 'its.ac.id', 'ub.ac.id', 'binus.ac.id', 'petra.ac.id', 'upi.edu']
  .concat(AI_SRC_INTL, AI_SRC_JOURNAL, AI_SRC_ASSOC);
var AI_WEB_TOOLS = function (wide) {
  return [
    { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 4, citations: { enabled: true }, max_content_tokens: 40000 },
    { type: 'web_search_20250305', name: 'web_search', max_uses: 5, allowed_domains: wide === false ? AI_SRC_LIST : AI_SRC_WIDE,
      user_location: { type: 'approximate', country: 'ID', timezone: 'Asia/Jakarta' } }
  ];
};
function aiCallWeb_(model, system, user, maxTokens, st, kind) {
  var key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!key) throw new Error('Kunci API Claude belum dipasang (Script Properties → ANTHROPIC_API_KEY).');
  var used = Number(aiUsage_().cost || 0);
  if (used >= Number(st.cap)) throw new Error('Batas biaya Penilaian Claude bulan ini sudah tercapai (US$' + used.toFixed(2) + '). Bisa dipakai lagi bulan depan, atau admin menaikkan batas di Pengaturan.');
  var narrow = false, tools = AI_WEB_TOOLS(), messages = [{ role: 'user', content: user }], cost = 0, noThink = true, j = null, all = [], tries = 0, fetched = 0, searched = 0;
  while (tries++ < 8) {
    var body = { model: model, max_tokens: maxTokens || 2000, system: system, messages: messages };
    if (tools.length) body.tools = tools;
    if (noThink) body.thinking = { type: 'between_tools' };
    var res = UrlFetchApp.fetch(AI_API, { method: 'post', muteHttpExceptions: true, contentType: 'application/json',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, payload: JSON.stringify(body) });
    var code = res.getResponseCode(), r = {};
    try { r = JSON.parse(res.getContentText() || '{}'); } catch (e) { r = {}; }
    if (code >= 300) {
      var m = (r.error && r.error.message) || res.getContentText().slice(0, 200);
      if (code === 400 && noThink && /thinking/i.test(m)) { noThink = false; tries--; continue; }
      // daftar domain akhiran (go.id/ac.id) ditolak: ganti ke daftar domain rinci
      if (code === 400 && /domain/i.test(m) && !narrow) { Logger.log('allowed_domains ditolak: ' + m); narrow = true; tools = AI_WEB_TOOLS(false).filter(function (t) { return tools.some(function (x) { return x.name === t.name; }); }); continue; }
      // alat web dimatikan admin organisasi di Claude Console: lanjut tanpa alat itu
      if (code === 400 && /web.?fetch/i.test(m) && tools.some(function (t) { return t.name === 'web_fetch'; })) { Logger.log('web_fetch ditolak: ' + m); tools = tools.filter(function (t) { return t.name !== 'web_fetch'; }); continue; }
      if (code === 400 && /web.?search/i.test(m) && tools.some(function (t) { return t.name === 'web_search'; })) { Logger.log('web_search ditolak: ' + m); tools = tools.filter(function (t) { return t.name !== 'web_search'; }); continue; }
      if (code === 401) throw new Error('Kunci API Claude ditolak. Periksa ANTHROPIC_API_KEY di Script Properties.');
      if (code === 429 || code === 529) throw new Error('Claude sedang sibuk. Coba lagi beberapa menit lagi.');
      if (/credit|billing|balance/i.test(m)) throw new Error('Saldo/batas akun Claude API habis. Cek console.anthropic.com.');
      throw new Error('Claude API ' + code + ': ' + m);
    }
    j = r; cost += aiAddUsage_(model, r.usage || {}, st, kind);
    var stu = (r.usage || {}).server_tool_use || {}; fetched += Number(stu.web_fetch_requests || 0); searched += Number(stu.web_search_requests || 0);
    all = all.concat(r.content || []);
    if (r.stop_reason === 'pause_turn') { messages = messages.concat([{ role: 'assistant', content: r.content }]); continue; }
    break;
  }
  if (!j) throw new Error('Claude API menolak permintaan. Coba lagi nanti.');
  // teks jawaban = blok teks setelah hasil alat terakhir (bila tidak ada, semua teks)
  var lastTool = -1;
  all.forEach(function (c, i) { if (/_tool_result$/.test(c.type || '')) lastTool = i; });
  var textOf = function (arr) { return arr.filter(function (c) { return c.type === 'text'; }).map(function (c) { return c.text; }).join('').trim(); };
  var text = textOf(all.slice(lastTool + 1)) || textOf(all);
  var seen = {}, sources = [];
  var add = function (url, title) { url = String(url || ''); if (!/^https?:\/\//.test(url) || seen[url]) return; seen[url] = 1; sources.push({ url: url.slice(0, 500), title: String(title || '').slice(0, 160) }); };
  all.forEach(function (c) {
    if (c.type === 'text' && c.citations) c.citations.forEach(function (x) { add(x.url || (x.document_title && ''), x.title || x.document_title); });
    if (c.type === 'web_fetch_tool_result' && c.content && c.content.url) add(c.content.url, c.content.content && c.content.content.title);
  });
  return { text: text, sources: sources.slice(0, 8), model: model, cost: cost, stop: j.stop_reason || '', fetched: fetched, searched: searched };
}
/** Ambil objek JSON dari teks jawaban (boleh dibungkus ``` atau diawali kalimat). */
function aiJson_(text) {
  var s = String(text || '').replace(/```(?:json)?/gi, ''), a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  var body = s.slice(a, b + 1);
  try { return JSON.parse(body); } catch (e) { /* coba rapikan */ }
  try { return JSON.parse(body.replace(/,\s*([}\]])/g, '$1').replace(/[\u201c\u201d]/g, '"')); } catch (e) { return null; }
}
/** Pesan error yang jelas bila jawaban tetap tidak bisa dibaca. */
function aiUnreadable_(r) {
  if (r && r.stop === 'refusal') return new Error('Claude menolak menilai isi ini. Periksa isi dokumen, lalu coba lagi.');
  return new Error(r && r.stop === 'max_tokens' ? 'Jawaban Claude terpotong karena terlalu panjang. Coba lagi; bila terus terjadi, hubungi admin.' : 'Jawaban Claude tidak bisa dibaca. Coba lagi.');
}
/** Bentuk JSON hasil penilaian (Structured Outputs: semua objek additionalProperties:false, semua kolom wajib). */
var AI_MAX_SUG = 15;
function aiCheckSchema_(stage) {
  var R = AI_RUBRIC[stage], props = {}, obj = function (p) { Object.keys(p).forEach(function (k) { if (p[k] === undefined) delete p[k]; }); return { type: 'object', properties: p, required: Object.keys(p), additionalProperties: false }; };
  R.crit.filter(function (c) { return c[3] !== 'auto'; }).forEach(function (c) {
    props[c[0]] = obj({ score: { type: 'number', description: 'Skor 0 sampai ' + c[2] }, note: { type: 'string', description: 'Alasan singkat, maks 20 kata' } });
  });
  return obj({
    criteria: obj(props),
    mustFail: { type: 'array', items: { type: 'string' }, description: 'Kunci kriteria wajib yang gagal' },
    summary: { type: 'string', description: 'Ringkasan 1–2 kalimat' },
    suggestions: { type: 'array', description: 'Maksimal ' + AI_MAX_SUG + ' saran, yang wajib dulu', items: obj({
      prio: { type: 'string', enum: ['wajib', 'sebaiknya', 'opsional'] },
      loc: { type: 'string' }, quote: { type: 'string' }, text: { type: 'string' },
      check: { description: 'Pemeriksaan otomatis, atau null bila tidak bisa dicek mesin', anyOf: [{ type: 'null' }, obj({
        type: { type: 'string', enum: ['contains', 'maxLen', 'minLen', 'link'] },
        field: { type: 'string', enum: ['h1', 'h2', 'h3', 'metaTitle', 'metaDesc', 'first150', 'body'] },
        value: { type: 'string', description: 'Teks yang harus ada, angka panjang, atau path/URL link' } })] } }) },
    coverage: stage === 'brief' ? undefined : { type: 'array', description: 'Satu baris per bagian brief (Pembuka, tiap H2, FAQ, CTA), urut sesuai brief', items: obj({
      part: { type: 'string', description: 'Nama bagian di brief' },
      status: { type: 'string', enum: ['lengkap', 'sebagian', 'tidak ada', 'menyimpang'] },
      note: { type: 'string', description: 'Poin brief yang kurang/menyimpang, maks 25 kata' } }) } });
}
var AI_FIX_SCHEMA = { type: 'object', additionalProperties: false, required: ['results'], properties: { results: { type: 'array', items: { type: 'object', additionalProperties: false,
  required: ['id', 'status', 'why'], properties: { id: { type: 'string' }, status: { type: 'string', enum: ['ok', 'part', 'no'] }, why: { type: 'string' } } } } } };

// ---------- isi yang dinilai ----------
function aiDecode_(s) {
  return String(s || '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"').replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&#(\d+);/g, function (m, n) { return String.fromCharCode(Number(n)); });
}
function aiStrip_(html) { return aiDecode_(String(html || '').replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d|tr|table|ul|ol)>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim(); }
/** HTML → markdown ringan: heading, daftar, tabel, gambar, cetak tebal. Hanya untuk dibaca Claude. */
function aiMarkdown_(html) {
  var h = String(html || '').replace(/<(script|style|noscript|svg|form|iframe)[\s\S]*?<\/\1>/gi, ' ');
  h = h.replace(/<t([dh])[^>]*>([\s\S]*?)<\/t\1>/gi, function (x, k, inner) { return ' ' + aiStrip_(inner).replace(/\s+/g, ' ').trim() + ' |'; });
  h = h.replace(/<tr[^>]*>/gi, '\n|').replace(/<\/tr>/gi, '').replace(/<\/?(table|thead|tbody)[^>]*>/gi, '\n');
  h = h.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, function (x, l, inner) { return '\n\n' + '#'.repeat(Number(l)) + ' ' + aiStrip_(inner).replace(/\s+/g, ' ').trim() + '\n'; });
  h = h.replace(/<img\s[^>]*>/gi, function (tag) { var a = /alt\s*=\s*(["\'])([\s\S]*?)\1/i.exec(tag); a = a ? aiDecode_(a[2]).trim() : ''; return '\n[gambar' + (a ? ': ' + a : ' tanpa alt') + ']\n'; });
  h = h.replace(/<li[^>]*>/gi, '\n- ').replace(/<\/(ul|ol)>/gi, '\n');
  h = h.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, function (x, t, inner) { var v = aiStrip_(inner).trim(); return v ? ' **' + v + '** ' : ' '; });
  h = h.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|section|blockquote)>/gi, '\n\n').replace(/<[^>]+>/g, ' ');
  return aiDecode_(h).split('\n').map(function (l) { return l.replace(/[ \t]+/g, ' ').trim(); }).join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\|\s*$/gm, '').trim();
}
function aiUnwrap_(u) {
  u = aiDecode_(u);
  var m = /^https?:\/\/(www\.)?google\.com\/url\?(.*)$/.exec(u);
  if (m) { var q = /(?:^|&)q=([^&]+)/.exec(m[2]); if (q) try { return decodeURIComponent(q[1]); } catch (e) { return q[1]; } }
  return u;
}
/** HTML (halaman live atau ekspor Google Docs) → model isi. */
function aiParseHtml_(html, preferArticle) {
  html = String(html || '');
  var head = (/<head[\s\S]*?<\/head>/i.exec(html) || [''])[0];
  var meta = function (name) { var m = new RegExp('<meta[^>]+(?:name|property)=["\']' + name + '["\'][^>]*>', 'i').exec(head); if (!m) return ''; var c = /content\s*=\s*(["\'])([\s\S]*?)\1/i.exec(m[0]); return c ? aiDecode_(c[2]).replace(/\s+/g, ' ').trim() : ''; };
  var body = (/<body[\s\S]*<\/body>/i.exec(html) || [html])[0], fullBody = body;
  // Isi utama = <article> dengan teks terbanyak. Halaman success-story punya beberapa <article> (kartu Tantangan/Solusi di atas isi lengkap).
  if (preferArticle) {
    var arts = body.match(/<article[\s\S]*?<\/article>/gi) || [], wc = function (x) { return aiStrip_(x).split(/\s+/).filter(Boolean).length; };
    var art = arts.sort(function (a, b) { return wc(b) - wc(a); })[0] || (/<main[\s\S]*?<\/main>/i.exec(body) || [])[0];
    if (art) body = art;
  }
  // Export HTML Google Docs: paragraf ber-style "Title" keluar sebagai <p class="... title">, bukan <h1>.
  // Di WordPress judul itu menjadi H1, jadi diperlakukan sebagai H1.
  if (!preferArticle) body = body.replace(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi, function (x, attrs, inner) {
    var cls = (/\bclass=["']([^"']*)["']/i.exec(attrs) || ['', ''])[1].split(/\s+/);
    return cls.indexOf('title') >= 0 ? '<h1' + attrs + '>' + inner + '</h1>' : x;
  });
  var heads = [], re = /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, m;
  while ((m = re.exec(body))) heads.push({ level: Number(m[1]), text: aiStrip_(m[2]).replace(/\s+/g, ' ').trim() });
  // H1 dinilai per halaman: di tema linovhr.com H1 ada di blok header, di luar <article>/<main> yang diambil sebagai isi.
  if (body !== fullBody && !heads.some(function (h) { return h.level === 1; })) {
    var r1 = /<h1[^>]*>([\s\S]*?)<\/h1>/gi, top = [];
    while ((m = r1.exec(fullBody))) top.push({ level: 1, text: aiStrip_(m[1]).replace(/\s+/g, ' ').trim() });
    heads = top.concat(heads);
  }
  var links = [], ra = /<a\s[^>]*href=["\']([^"\']+)["\'][^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = ra.exec(body))) links.push({ url: aiUnwrap_(m[1]), text: aiStrip_(m[2]).replace(/\s+/g, ' ').trim() });
  var allLinks = links;
  if (body !== fullBody) { allLinks = []; var ra2 = /<a\s[^>]*href=["\']([^"\']+)["\'][^>]*>([\s\S]*?)<\/a>/gi; while ((m = ra2.exec(fullBody))) allLinks.push({ url: aiUnwrap_(m[1]), text: aiStrip_(m[2]).replace(/\s+/g, ' ').trim() }); }
  var imgs = [], ri = /<img\s[^>]*>/gi;
  while ((m = ri.exec(body))) { var alt = /alt=["\']([^"\']*)["\']/i.exec(m[0]), src = /src=["\']([^"\']+)["\']/i.exec(m[0]); imgs.push({ src: src ? src[1] : '', alt: alt ? aiDecode_(alt[1]).trim() : '' }); }
  // teks per bagian (dipotong di setiap heading)
  var marked = body.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, function (x, l, t) { return '\n§§' + l + '|' + aiStrip_(t).replace(/\s+/g, ' ').trim() + '\n'; });
  var text = aiStrip_(marked), sections = [], cur = { heading: '', level: 0, text: '' };
  text.split('\n').forEach(function (line) {
    var h = /^§§(\d)\|(.*)$/.exec(line.trim());
    if (h) { if (cur.heading || cur.text.trim()) sections.push(cur); cur = { heading: h[2], level: Number(h[1]), text: '' }; }
    else cur.text += line + '\n';
  });
  if (cur.heading || cur.text.trim()) sections.push(cur);
  var plain = sections.map(function (s) { return (s.heading ? s.heading + '\n' : '') + s.text; }).join('\n').trim();
  var title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head) || ['', ''])[1];
  return { metaTitle: meta('og:title') && !title ? meta('og:title') : aiDecode_(title).trim(), metaDesc: meta('description') || meta('og:description'),
    h1: heads.filter(function (x) { return x.level === 1; }).map(function (x) { return x.text; }),
    h2: heads.filter(function (x) { return x.level === 2; }).map(function (x) { return x.text; }),
    h3: heads.filter(function (x) { return x.level === 3; }).map(function (x) { return x.text; }),
    heads: heads, links: links, allLinks: allLinks, imgs: imgs, md: aiMarkdown_(body), sections: sections, text: plain,
    words: plain ? plain.split(/\s+/).filter(Boolean).length : 0 };
}
function aiBriefOf_(taskId) {
  var b = fsWhere_('briefs', 'taskId', 'EQUAL', taskId).filter(function (x) { return x.type !== 'Request' && x.type !== 'Sosmed'; })[0];
  if (!b) throw new Error('Brief untuk task ini belum ada.');
  return b;
}
function aiBriefModel_(b) {
  var d = b.data || {}, secs = (d.sections || []);
  var sections = [{ heading: 'Intro', level: 2, text: d.intro || '' }].concat(secs.map(function (s) {
    return { heading: s.h2 || '', level: 2, text: [s.points || ''].concat((s.h3 || []).map(function (h) { return '### ' + (h.title || '') + ': ' + (h.points || ''); }))
      .concat((s.sources || []).filter(String).length ? ['Sumber: ' + (s.sources || []).filter(String).join('; ')] : []).join('\n') };
  }));
  if ((d.faq || []).length) sections.push({ heading: 'FAQ', level: 2, text: d.faq.map(function (f) { return 'T: ' + (f.q || '') + '\nJ: ' + (f.a || ''); }).join('\n') });
  return { kwMain: d.kwMain || '', kwSecondary: d.kwSecondary || [], h1: [d.h1 || ''], metaTitle: d.metaTitle || '', metaDesc: d.metaDesc || '',
    h2: secs.map(function (s) { return s.h2 || ''; }), h3: [].concat.apply([], secs.map(function (s) { return (s.h3 || []).map(function (h) { return h.title || ''; }); })),
    links: (d.internalLinks || []).concat(d.externalLinks || []).filter(function (l) { return l && l.url; }).map(function (l) { return { url: l.url, text: l.anchor || '' }; }),
    sections: sections, text: sections.map(function (s) { return s.heading + '\n' + s.text; }).join('\n'), data: d };
}
/** Brief lengkap untuk tahap draft & live: arahan per bagian, sumber, FAQ, link, CTA, kompetitor. */
function aiBriefFull_(b) {
  var d = b.data || {}, L = [], f = function (x) { return fv_(x); };
  L.push('Keyword utama: ' + f(d.kwMain) + (d.kwSecondary && d.kwSecondary.length ? '\nKeyword turunan: ' + d.kwSecondary.join(', ') : ''));
  L.push('Jenis konten: ' + f(d.contentType) + (f(d.wordEst) ? ' · target ' + f(d.wordEst) + ' kata' : ''));
  L.push('H1: ' + f(d.h1) + '\nMeta title: ' + f(d.metaTitle) + '\nMeta description: ' + f(d.metaDesc));
  if (f(d.intro)) L.push('ARAHAN PARAGRAF PEMBUKA:\n' + f(d.intro));
  var secs = (d.sections || []).filter(function (x) { return x && f(x.h2); });
  if (secs.length) L.push('KERANGKA & ARAHAN PEMBAHASAN (urutan ini adalah alur yang diminta):\n' + secs.map(function (x, i) {
    var out = (i + 1) + '. H2: ' + f(x.h2) + (f(x.points) ? '\n   Poin bahasan: ' + f(x.points).replace(/\n+/g, '; ') : '');
    (x.h3 || []).filter(function (h) { return h && f(h.title); }).forEach(function (h) { out += '\n   - H3: ' + f(h.title) + (f(h.points) ? ' — ' + f(h.points).replace(/\n+/g, '; ') : ''); });
    var src = (x.sources || []).filter(function (y) { return f(y); });
    if (src.length) out += '\n   Sumber yang harus dipakai: ' + src.join('; ');
    return out;
  }).join('\n'));
  var faq = (d.faq || []).filter(function (x) { return x && f(typeof x === 'string' ? x : x.q); });
  if (faq.length) L.push('FAQ yang diminta:\n' + faq.map(function (x, i) { return (i + 1) + '. ' + (typeof x === 'string' ? x : f(x.q) + (f(x.a) ? ' — arah jawaban: ' + f(x.a) : '')); }).join('\n'));
  var li = (d.internalLinks || []).filter(function (l) { return l && f(l.url); }), le = (d.externalLinks || []).filter(function (l) { return l && f(l.url); });
  if (li.length) L.push('Internal link wajib (anchor → URL):\n' + li.map(function (l) { return '- ' + (f(l.anchor) || '-') + ' → ' + f(l.url); }).join('\n'));
  if (le.length) L.push('External link / sumber:\n' + le.map(function (l) { return '- ' + (f(l.anchor) || '-') + ' → ' + f(l.url); }).join('\n'));
  if (f(d.ctaText) || f(d.ctaPage)) L.push('CTA: ' + f(d.ctaText) + (f(d.ctaPage) ? ' → ' + f(d.ctaPage) : ''));
  if ((d.extras || []).length || f(d.extraNote)) L.push('Elemen tambahan yang diminta: ' + (d.extras || []).join(', ') + (f(d.extraNote) ? ' — ' + f(d.extraNote) : ''));
  var comp = (d.competitors || []).filter(function (c) { return c && f(c.url); });
  if (comp.length) L.push('Kompetitor & celah yang harus ditutup:\n' + comp.map(function (c) { return '- ' + f(c.url) + (f(c.insight) ? ' — ' + f(c.insight) : ''); }).join('\n'));
  return aiTrim_(L.join('\n\n'), 20000);
}
function aiDocUrl_(t) {
  var list = (t.results || []).filter(function (r) { return /docs\.google\.com\/document\/d\//.test(r.url || ''); });
  var pick = list.filter(function (r) { return /draft|artikel|naskah/i.test(r.label || ''); })[0] || list[list.length - 1];
  return pick ? pick.url : '';
}
function aiDraftModel_(t) {
  var url = aiDocUrl_(t);
  if (!url) throw new Error('Link Google Docs draft belum ada di Hasil kerja.');
  var id = (/\/document\/d\/([\w-]+)/.exec(url) || [])[1];
  var res = UrlFetchApp.fetch('https://docs.google.com/feeds/download/documents/export/Export?id=' + id + '&exportFormat=html',
    { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) throw new Error('Google Docs draft tidak bisa dibuka server (' + res.getResponseCode() + '). Bagikan dokumen ke akun Apps Script atau atur "siapa pun yang punya link".');
  var m = aiParseHtml_(res.getContentText(), false); m.docUrl = url; return m;
}
function aiLiveModel_(t) {
  var url = String(t.liveUrl || '').trim();
  if (!/^https?:\/\//.test(url)) throw new Error('URL artikel live belum diisi (tahap Publish).');
  var res = UrlFetchApp.fetch(aiBust_(url), { muteHttpExceptions: true, followRedirects: true,
    headers: { 'User-Agent': 'Mozilla/5.0 (Project Tracker LinovHR; pemeriksa artikel)', 'Cache-Control': 'no-cache, no-store, max-age=0', 'Pragma': 'no-cache' } });
  if (res.getResponseCode() >= 300) throw new Error('Halaman live tidak bisa dibuka (' + res.getResponseCode() + ').');
  var m = aiParseHtml_(res.getContentText(), true); m.url = url; return m;
}
/** Tambah parameter unik supaya cache WordPress/CDN (dan cache UrlFetchApp) tidak mengirim versi lama halaman. */
function aiBust_(url) {
  var hash = '', i = url.indexOf('#'); if (i >= 0) { hash = url.slice(i); url = url.slice(0, i); }
  return url + (url.indexOf('?') >= 0 ? '&' : '?') + '_ptcheck=' + Date.now() + hash;
}

// ---------- pemeriksaan otomatis ----------
var aiLow_ = function (s) { return String(s || '').toLowerCase(); };
/** Samakan spasi (termasuk non-breaking), tanda kutip miring, dan tanda pisah supaya "contains" tidak gagal karena format. */
function aiNorm_(s) { return aiLow_(s).replace(/[   ]/g, ' ').replace(/[‘’‚′]/g, "'").replace(/[“”„″]/g, '"').replace(/[–—−]/g, '-').replace(/\s+/g, ' ').trim(); }
function aiHas_(hay, needle) { needle = aiNorm_(needle).replace(/[.\s]+$/, ''); return !!needle && aiNorm_(hay).indexOf(needle) >= 0; }
function aiLinkPath_(u) { u = String(u || '').trim(); try { return u.replace(/^https?:\/\/(www\.)?[^\/]+/i, '').replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase() || '/'; } catch (e) { return u; } }
function aiWordEst_(s) { var n = String(s || '').replace(/\./g, '').match(/\d+/g); if (!n) return 0; n = n.map(Number); return n.length > 1 ? (n[0] + n[1]) / 2 : n[0]; }
function aiShingles_(text) { var w = aiLow_(text).replace(/[^a-z0-9à-ÿ\s]/g, ' ').split(/\s+/).filter(Boolean), out = {}; for (var i = 0; i + 4 < w.length; i++) out[w.slice(i, i + 5).join(' ')] = 1; return out; }
function aiSimilar_(a, b) { var A = aiShingles_(a), B = aiShingles_(b), ka = Object.keys(A); if (!ka.length) return 0; var hit = ka.filter(function (k) { return B[k]; }).length; return hit / ka.length; }

/** Skor kriteria 'auto' + fakta untuk kriteria 'mix' yang dikirim ke Claude. */
function aiAuto_(stage, m, ctx) {
  var sc = {}, facts = [], note = {}, kw = (ctx.brief && ctx.brief.kwMain) || m.kwMain || '';
  var lenScore = function (s, lo, hi, max) { var n = fv_(s).length; if (n >= lo && n <= hi) return max; if (n >= lo - 10 && n <= hi + 10) return Math.round(max / 2); return 0; };
  if (stage === 'brief') {
    var d = m.data;
    sc.metaTitle = Math.min(6, lenScore(d.metaTitle, 50, 60, 4) + (aiHas_(d.metaTitle, kw) ? 2 : 0)); note.metaTitle = fv_(d.metaTitle).length + ' karakter' + (aiHas_(d.metaTitle, kw) ? ', memuat keyword' : ', keyword utama tidak ada');
    sc.metaDesc = Math.min(6, lenScore(d.metaDesc, 140, 155, 4) + (aiHas_(d.metaDesc, kw) ? 2 : 0)); note.metaDesc = fv_(d.metaDesc).length + ' karakter' + (aiHas_(d.metaDesc, kw) ? ', memuat keyword' : ', keyword utama tidak ada');
    var nIn = (d.internalLinks || []).filter(function (l) { return fv_(l.url); }).length;
    sc.internal = nIn >= 3 ? 5 : nIn ? 2 : 0; note.internal = nIn + ' internal link';
    sc.wordEst = fv_(d.wordEst) ? 2 : 0; note.wordEst = fv_(d.wordEst) || 'belum diisi';
    var comps = (d.competitors || []).filter(function (c) { return fv_(c.url); });
    facts.push('Kompetitor terisi: ' + comps.length + ' (dengan insight: ' + comps.filter(function (c) { return fv_(c.insight).length > 20; }).length + ')');
    facts.push('H1: ' + fv_(d.h1).length + ' karakter, ' + (aiHas_(d.h1, kw) ? 'memuat' : 'TIDAK memuat') + ' keyword utama');
    facts.push('FAQ: ' + (d.faq || []).filter(function (f) { return fv_(f.q); }).length + ' pertanyaan');
    facts.push('H2 dengan sumber: ' + (d.sections || []).filter(function (s) { return (s.sources || []).some(function (x) { return fv_(x); }); }).length + ' dari ' + (d.sections || []).length);
  } else if (stage === 'draft') {
    var b = ctx.brief, all = aiLow_(m.text), heads = m.heads.map(function (h) { return h.text; }).join(' | ');
    var sec = (b.kwSecondary || []).filter(String), got = sec.filter(function (k) { return aiHas_(all, k); });
    sc.kwSecondary = sec.length ? Math.round(6 * got.length / sec.length) : 6; note.kwSecondary = got.length + '/' + sec.length + ' keyword turunan muncul' + (sec.length > got.length ? ' (belum: ' + sec.filter(function (k) { return got.indexOf(k) < 0; }).slice(0, 4).join(', ') + ')' : '');
    var want = (b.data.internalLinks || []).filter(function (l) { return fv_(l.url); }).map(function (l) { return aiLinkPath_(l.url); });
    var have = m.links.map(function (l) { return aiLinkPath_(l.url); }), okL = want.filter(function (p) { return have.indexOf(p) >= 0; });
    sc.links = want.length ? Math.round(5 * okL.length / want.length) : 5; note.links = okL.length + '/' + want.length + ' internal link brief terpasang';
    var est = aiWordEst_(b.data.wordEst), dev = est ? Math.abs(m.words - est) / est : 0;
    sc.length = !est ? 4 : dev <= 0.15 ? 4 : dev <= 0.3 ? 2 : 0; note.length = m.words + ' kata' + (est ? ' (estimasi ' + est + ')' : '');
    var miss = b.h2.filter(function (h) { return fv_(h) && !m.h2.concat(m.h3).some(function (x) { return aiSimilar_(h, x) > 0 || aiHas_(x, h) || aiHas_(h, x); }); });
    facts.push('H2 brief yang tidak ditemukan di draft (perkiraan): ' + (miss.length ? miss.join(' | ') : 'tidak ada'));
    facts.push('Keyword utama "' + kw + '": H1 ' + (m.h1.some(function (h) { return aiHas_(h, kw); }) ? 'ya' : 'tidak') + ', 150 kata pertama ' + (aiHas_(m.text.split(/\s+/).slice(0, 150).join(' '), kw) ? 'ya' : 'tidak') + ', di H2 ' + m.h2.filter(function (h) { return aiHas_(h, kw); }).length + '×, total ' + (all.split(aiLow_(kw)).length - 1) + '× dalam ' + m.words + ' kata');
    var paras = m.sections.map(function (s) { return s.text; }).join('\n').split('\n').filter(function (p) { return p.trim().split(/\s+/).length > 8; });
    var longP = paras.filter(function (p) { return (p.match(/[.!?](\s|$)/g) || []).length > 4; }).length;
    var sentences = m.text.split(/[.!?]\s/), longS = sentences.filter(function (x) { return x.split(/\s+/).length > 25; }).length;
    facts.push('Keterbacaan: ' + longP + ' dari ' + paras.length + ' paragraf lebih dari 4 kalimat; ' + longS + ' dari ' + sentences.length + ' kalimat lebih dari 25 kata');
    facts.push('Heading draft: ' + heads.slice(0, 1500));
  } else {
    var b2 = ctx.brief, sim = ctx.draft ? aiSimilar_(ctx.draft.text, m.text) : null;
    sc.same = sim === null ? 8 : sim >= 0.95 ? 15 : sim >= 0.85 ? 10 : sim >= 0.7 ? 5 : 0; note.same = sim === null ? 'draft tidak bisa dibandingkan' : Math.round(sim * 100) + '% isi draft ditemukan di halaman';
    var tl = fv_(m.metaTitle).length, dl = fv_(m.metaDesc).length, tKw = aiHas_(m.metaTitle, kw), dKw = aiHas_(m.metaDesc, kw);
    var tLen = tl >= 30 && tl <= 65, dLen = dl >= 120 && dl <= 160;
    sc.meta = (tLen ? 3 : 0) + (tl && tKw ? 2 : 0) + (dLen ? 3 : 0) + (dl && dKw ? 2 : 0);
    var mp = [];
    mp.push(!tl ? 'meta title tidak ditemukan' : 'title ' + tl + ' kar.' + (tLen ? '' : tl > 65 ? ' (maks 65)' : ' (min 30)') + (tKw ? '' : ', tanpa keyword "' + kw + '"'));
    mp.push(!dl ? 'meta description tidak ditemukan' : 'description ' + dl + ' kar.' + (dLen ? '' : dl > 160 ? ' (maks 160)' : ' (min 120)') + (dKw ? '' : ', tanpa keyword'));
    note.meta = mp.join('; ');
    facts.push('Meta title terbaca (' + tl + ' kar.): ' + (m.metaTitle || '-'));
    facts.push('Meta description terbaca (' + dl + ' kar.): ' + (m.metaDesc || '-'));
    var empty = m.heads.filter(function (h) { return !h.text; }).length;
    sc.oneH1 = (m.h1.length === 1 ? 5 : 0) + (empty ? 0 : 5); note.oneH1 = m.h1.length + ' H1, ' + empty + ' heading kosong';
    var host2 = (/^https?:\/\/(www\.)?([^\/]+)/i.exec(m.url || '') || [])[2] || '';
    var internal = function (u) { u = fv_(u); var h = (/^https?:\/\/(www\.)?([^\/]+)/i.exec(u) || [])[2]; return /^\//.test(u) || (h && h.toLowerCase() === host2.toLowerCase()); };
    var want2 = (b2.data.internalLinks || []).filter(function (l) { return fv_(l.url); }).map(function (l) { return aiLinkPath_(l.url); });
    var cta2 = internal(b2.data.ctaPage) ? aiLinkPath_(b2.data.ctaPage) : '';
    if (cta2 && want2.indexOf(cta2) < 0) want2.push(cta2);
    var have2 = (m.allLinks || m.links).map(function (l) { return aiLinkPath_(l.url); });
    var ok2 = want2.filter(function (p) { return have2.indexOf(p) >= 0; }), miss2 = want2.filter(function (p) { return have2.indexOf(p) < 0; });
    var broken = aiBrokenLinks_(m.links, m.url);
    sc.links = Math.max(0, (want2.length ? Math.round(10 * ok2.length / want2.length) : 10) - broken.length * 3);
    note.links = ok2.length + '/' + want2.length + ' link brief' + (cta2 ? ' (termasuk CTA)' : '') + ' terpasang' + (miss2.length ? ', belum ada: ' + miss2.slice(0, 3).join(', ') : '') + ', ' + broken.length + ' link rusak' + (broken.length ? ' (' + broken.slice(0, 3).join(', ') + ')' : '');
    facts.push('Link brief di halaman (dicek aplikasi): ' + note.links + (cta2 ? '; link CTA ' + cta2 + ' ' + (have2.indexOf(cta2) >= 0 ? 'TERPASANG' : 'TIDAK ditemukan') : ''));
    ctx.broken = broken; ctx.linkMiss = miss2;
    var noAlt = m.imgs.filter(function (i) { return !i.alt; }).length;
    facts.push('Gambar: ' + m.imgs.length + ', tanpa alt: ' + noAlt);
    facts.push('URL: ' + m.url);
    facts.push('Heading halaman: ' + m.heads.map(function (h) { return 'H' + h.level + ' ' + h.text; }).join(' | ').slice(0, 1500));
  }
  return { scores: sc, notes: note, facts: facts };
}
function fv_(v) { return String(v == null ? '' : v).trim(); }
function aiBrokenLinks_(links, base) {
  var host = (/^https?:\/\/[^\/]+/.exec(base || '') || [''])[0], seen = {}, reqs = [], urls = [];
  links.forEach(function (l) {
    var u = String(l.url || ''); if (/^\//.test(u)) u = host + u;
    if (!/^https?:\/\//.test(u) || seen[u] || u.indexOf(host) !== 0 || urls.length >= 40) return;
    seen[u] = 1; urls.push(u); reqs.push({ url: u, method: 'get', muteHttpExceptions: true, followRedirects: true });
  });
  if (!reqs.length) return [];
  var out = [];
  try { UrlFetchApp.fetchAll(reqs).forEach(function (r, i) { if (r.getResponseCode() >= 400) out.push(aiLinkPath_(urls[i])); }); } catch (e) { Logger.log('Cek link: ' + e); }
  return out;
}

// ---------- prompt ----------
function aiSystem_(stage, st) {
  var R = AI_RUBRIC[stage];
  var list = R.crit.filter(function (c) { return c[3] !== 'auto'; }).map(function (c) { return '- ' + c[0] + ' (maks ' + c[2] + '): ' + c[1] + ' — ' + c[4]; }).join('\n');
  return 'Anda penilai konten SEO untuk blog linovhr.com (software HRIS & payroll Indonesia). Nilai ' + AI_STAGE_NAME[stage].toLowerCase() +
    ' artikel sesuai Standar SEO Artikel LinovHR. Bersikap tegas, adil, dan spesifik; jangan memberi nilai penuh bila standar tidak terpenuhi.\n\n' +
    'Kriteria yang Anda nilai (kriteria lain dihitung otomatis oleh aplikasi):\n' + list + '\n\nKriteria wajib: ' + R.must.join(', ') + '.\n' + AI_STYLE + '\n\n' +
    (stage === 'brief' ? '' :
    'CARA MEMBACA BRIEF: brief adalah kontrak penulisan. Bandingkan ' + (stage === 'draft' ? 'draft' : 'halaman') + ' dengan brief bagian per bagian, mengikuti urutan kerangka:\n' +
    '1. Pembuka: apakah mengikuti arahan paragraf pembuka dan langsung menjawab maksud pencarian.\n' +
    '2. Setiap H2/H3: apakah ada, apakah urutannya sesuai alur brief, dan apakah SEMUA "poin bahasan" benar-benar dibahas (bukan hanya judulnya). Sebut poin yang terlewat secara spesifik.\n' +
    '3. Pembahasan: apakah isinya mendalam dan akurat, memakai sumber yang diminta, punya contoh/konteks Indonesia, dan tidak melebar ke topik di luar brief.\n' +
    '4. Tulisan: alur antarbagian, pengulangan, kalimat rancu, ejaan sesuai KBBI (mis. praktik, karier, efektif), konsistensi istilah, dan format (daftar/tabel bila brief atau isinya membutuhkan).\n' +
    '5. FAQ, internal link beserta anchor-nya, CTA, dan elemen tambahan sesuai brief; cek apakah celah kompetitor sudah ditutup.\n' +
    'Isi "coverage" dengan satu baris per bagian brief (Pembuka, tiap H2, FAQ, CTA): lengkap / sebagian / tidak ada / menyimpang, plus poin yang kurang.\n\n') +
    'Saran perbaikan: maksimal ' + AI_MAX_SUG + '. Beri "prio": "wajib" (melanggar brief/standar atau salah fakta), "sebaiknya" (menaikkan kualitas jelas), atau "opsional" (pemolesan). Urutkan wajib → sebaiknya → opsional. Kelompokkan masalah sejenis (mis. semua salah ejaan) dalam satu saran dengan daftar contohnya. Setiap saran: lokasi (judul bagian/H2 atau elemen), kutipan teks bermasalah apa adanya (≤ 120 karakter, kosong bila tidak ada), dan instruksi perbaikan yang konkret. ' +
    'Bila perbaikannya bisa dicek mesin, isi "check": {"type":"contains","field":"h1|h2|h3|metaTitle|metaDesc|first150|body","value":"teks yang harus ada"} atau {"type":"maxLen"|"minLen","field":"metaTitle|metaDesc|h1","value":"angka"} atau {"type":"link","field":"body","value":"/path-atau-url"}; bila tidak, "check": null.\n\n' +
    'Jawab HANYA dengan JSON valid, tanpa teks lain:\n{"criteria":{"<kunci>":{"score":angka,"note":"alasan singkat ≤ 20 kata"}},"mustFail":["kunci kriteria wajib yang gagal"],"summary":"ringkasan 1–2 kalimat","suggestions":[{"prio":"wajib","loc":"","quote":"","text":"","check":null}]' + (stage === 'brief' ? '' : ',"coverage":[{"part":"","status":"lengkap","note":""}]') + '}';
}
function aiTrim_(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '\n[…dipotong]' : s; }
function aiUser_(stage, m, ctx, auto) {
  var b = ctx.brief, parts = [];
  if (stage === 'brief') {
    var d = m.data;
    parts.push('BRIEF\nKeyword utama: ' + d.kwMain + '\nKeyword turunan: ' + (d.kwSecondary || []).join(', ') + '\nJenis konten: ' + (d.contentType || '') + ' · estimasi ' + (d.wordEst || '-') + ' kata\nH1: ' + (d.h1 || '') +
      '\nMeta title: ' + (d.metaTitle || '') + '\nMeta description: ' + (d.metaDesc || '') + '\nCTA: ' + (d.ctaText || '') + ' → ' + (d.ctaPage || ''));
    parts.push('KOMPETITOR\n' + (d.competitors || []).filter(function (c) { return fv_(c.url); }).map(function (c, i) { return (i + 1) + '. ' + c.url + ' — ' + (c.insight || ''); }).join('\n'));
    parts.push('STRUKTUR\n' + m.sections.map(function (s) { return '## ' + s.heading + '\n' + s.text; }).join('\n'));
    parts.push('LINK\n' + m.links.map(function (l) { return (l.text || '-') + ' → ' + l.url; }).join('\n') + '\nElemen tambahan: ' + (d.extras || []).join(', ') + ' ' + (d.extraNote || ''));
    if (ctx.siblings) parts.push('KEYWORD UTAMA ARTIKEL LAIN DI BLOG (cek kanibalisasi): ' + ctx.siblings);
  } else {
    parts.push('BRIEF YANG DISETUJUI (acuan utama penilaian)\n' + aiBriefFull_(b));
    if (stage === 'live') parts.push('HALAMAN LIVE ' + m.url + '\nMeta title: ' + m.metaTitle + '\nMeta description: ' + m.metaDesc);
    parts.push((stage === 'draft' ? 'DRAFT ARTIKEL (' : 'ISI HALAMAN (') + m.words + ' kata; markdown: # heading, - daftar, | tabel |, [gambar: alt])\n' +
      aiTrim_(m.md || m.sections.map(function (s) { return (s.heading ? '\n' + '#'.repeat(Math.min(s.level || 2, 4)) + ' ' + s.heading + '\n' : '') + s.text.trim(); }).join('\n'), 110000));
    parts.push('LINK DI ' + (stage === 'draft' ? 'DRAFT' : 'HALAMAN') + '\n' + m.links.slice(0, 80).map(function (l) { return (l.text || '-') + ' → ' + l.url; }).join('\n'));
  }
  parts.push('HASIL PEMERIKSAAN OTOMATIS APLIKASI\n' + auto.facts.concat(Object.keys(auto.notes).map(function (k) { return k + ': ' + auto.notes[k]; })).join('\n'));
  return parts.join('\n\n');
}

// ---------- aksi ----------
function aiLoadTask_(me, taskId) {
  var t = fsGet_('tasks/' + taskId); if (!t) throw new Error('Task tidak ditemukan');
  t.id = t._id;
  if (me.role !== 'admin' && !PTLogic.isOn(t, me.username)) throw new Error('Hanya penanggung jawab task, anggota pendukung, dan admin yang bisa menjalankan penilaian ini');
  if (t.type !== 'Artikel') throw new Error('Penilaian Claude hanya untuk task artikel');
  return t;
}
function aiModelFor_(stage, t, ctx) { return stage === 'brief' ? aiBriefModel_(ctx.briefDoc) : stage === 'draft' ? aiDraftModel_(t) : aiLiveModel_(t); }
function aiContext_(stage, t) {
  var ctx = {};
  ctx.briefDoc = aiBriefOf_(t.id); ctx.brief = aiBriefModel_(ctx.briefDoc);
  if (stage === 'live') { try { ctx.draft = aiDraftModel_(t); } catch (e) { ctx.draft = null; } }
  if (stage === 'brief') {
    try { ctx.siblings = fsList_('briefs').filter(function (x) { return x._id !== ctx.briefDoc._id && x.keyword; }).map(function (x) { return x.keyword; }).slice(0, 120).join('; '); } catch (e) { ctx.siblings = ''; }
  }
  return ctx;
}
// ---------- Tahap Ide untuk Artikel TL industri (review & diskusi ide sebelum brief) ----------
var IDEA_MAX_REVIEW = 8, IDEA_MAX_REPLY = 10, IDEA_MAX_ADMIN = 20;
var IDEA_PT_LABEL = { fit: 'Kecocokan dengan industri', logic: 'Konsistensi alasan', unique: 'Pembeda', data: 'Data & regulasi', aio: 'Peluang AI Overview' };
var IDEA_CASE_LABEL = { story: 'Kekuatan cerita', proof: 'Bukti hasil', fit: 'Relevansi industri', role: 'Peran LinovHR', publish: 'Kesiapan publikasi' };
var IDEA_OPT_LABEL = { diagnose: 'Ketepatan diagnosis', intent: 'Kecocokan maksud pencarian', plan: 'Dampak rencana perubahan', gap: 'Celah kompetitor', aio: 'Peluang AI Overview' };
var IDEA_FORM_KEYS = { tl: ['problem', 'reason', 'angle', 'reader', 'title', 'data'], 'case': ['client', 'scale', 'before', 'solution', 'result', 'permit', 'title'],
  opt: ['url', 'keyword', 'problem', 'competitor', 'plan', 'title'], 'new': ['site', 'keyword', 'intent', 'gap', 'reader', 'module', 'title', 'data'] };
var IDEA_KIND_OF = { 'Artikel TL industri': 'tl', 'Studi kasus': 'case', 'Optimasi artikel': 'opt', 'Artikel biasa': 'new', 'Artikel Lawencon': 'new' };
var IDEA_NEW_LABEL = { intent: 'Kecocokan dengan pencarian', unique: 'Pembeda dari hasil teratas', cannibal: 'Tidak bentrok dengan artikel lain', data: 'Data & regulasi', aio: 'Peluang AI Overview' };
var IDEA_NEW_FIELD_LABEL = { keyword: 'Keyword utama', intent: 'Yang dicari orang', gap: 'Yang belum ada di hasil teratas', reader: 'Pembaca', module: 'Modul LinovHR yang relevan', title: 'Judul kerja', data: 'Data atau aturan pendukung' };
/** Prompt AI Overview per industri (sama dengan tab "Prompt AIO Industri"); dipakai Claude untuk menilai peluang AIO. */
var IDEA_PROMPTS = {"Startup": ["Software HR apa yang cocok untuk startup yang karyawannya bertambah cepat?","Bagaimana startup mengelola payroll, BPJS, dan PPh 21 tanpa tim finance yang besar?","Aplikasi absensi untuk startup dengan karyawan remote dan hybrid apa?","Apa tantangan HR terbesar di startup dan bagaimana HRIS membantu mengatasinya?","Kapan startup perlu mulai memakai HRIS, dan fitur apa yang wajib ada?"],"Teknologi": ["HRIS apa yang cocok untuk perusahaan teknologi dengan banyak tim proyek?","Bagaimana menghitung gaji dan tunjangan karyawan IT kontrak dan tetap dalam satu sistem?","Aplikasi absensi untuk perusahaan teknologi yang menerapkan jam kerja fleksibel apa?","Bagaimana perusahaan teknologi mengelola performa engineer dengan KPI atau OKR?","Fitur software HR apa yang penting untuk perusahaan IT dan software house?"],"Jasa Profesional": ["Software HR untuk firma konsultan, hukum, atau akuntan apa yang direkomendasikan?","Bagaimana menghitung payroll karyawan jasa profesional yang dibayar per proyek?","Aplikasi untuk mencatat jam kerja dan timesheet konsultan per klien apa?","Bagaimana perusahaan jasa profesional mengembangkan kompetensi dan jenjang karier karyawannya?","Apa yang perlu dicari dari HRIS untuk perusahaan jasa profesional?"],"Keuangan": ["HRIS apa yang aman untuk perusahaan keuangan seperti bank, asuransi, dan multifinance?","Software payroll yang memenuhi standar keamanan data industri keuangan apa?","Aplikasi absensi untuk kantor cabang bank yang tersebar di banyak kota apa?","Bagaimana perusahaan keuangan mengelola sertifikasi dan pelatihan wajib karyawan?","Kriteria memilih software HR untuk perusahaan yang diawasi OJK"],"Perhotelan": ["Software HR yang cocok untuk hotel dan resort apa?","Bagaimana menghitung gaji, service charge, dan lembur karyawan hotel?","Aplikasi untuk mengatur shift karyawan hotel yang beroperasi 24 jam apa?","Bagaimana hotel mengurangi turnover karyawan dengan sistem HR yang baik?","Fitur HRIS apa yang dibutuhkan grup hotel dengan banyak properti?"],"F&B": ["Aplikasi HR untuk restoran dan bisnis F&B dengan banyak outlet apa?","Bagaimana menghitung gaji karyawan restoran yang harian, part-time, dan tetap?","Aplikasi absensi dan jadwal shift untuk karyawan restoran apa yang bagus?","Bagaimana bisnis F&B mengatasi turnover karyawan yang tinggi?","Software HR apa yang cocok untuk bisnis franchise F&B?"],"Ritel": ["Software HR untuk perusahaan ritel dengan ratusan toko apa?","Bagaimana mengelola payroll karyawan toko yang mendapat komisi dan insentif penjualan?","Aplikasi absensi dan shift untuk karyawan toko ritel apa?","Bagaimana perusahaan ritel mengatur rotasi dan mutasi karyawan antar toko?","HRIS apa yang cocok untuk jaringan minimarket dan supermarket?"],"Kesehatan": ["Software HR untuk rumah sakit dan klinik apa yang direkomendasikan?","Bagaimana menghitung gaji dan jasa medis dokter serta perawat di rumah sakit?","Aplikasi pengaturan shift perawat dan tenaga medis rumah sakit apa?","Bagaimana rumah sakit memantau masa berlaku STR, SIP, dan sertifikasi tenaga kesehatan?","Fitur HRIS apa yang dibutuhkan rumah sakit?"],"Logistik": ["Software HR untuk perusahaan logistik dan ekspedisi apa?","Bagaimana menghitung gaji kurir dan sopir yang mendapat insentif per pengiriman?","Aplikasi absensi GPS untuk kurir dan sopir lapangan apa?","Bagaimana perusahaan logistik mengelola karyawan di banyak gudang dan hub?","HRIS apa yang cocok untuk perusahaan transportasi dan pergudangan?"],"Manufaktur": ["Software HR untuk pabrik manufaktur dengan ribuan karyawan apa?","Bagaimana menghitung lembur dan upah karyawan pabrik sesuai aturan ketenagakerjaan?","Aplikasi absensi dan shift untuk pabrik yang beroperasi 24 jam apa?","Bagaimana pabrik mengelola karyawan kontrak, harian, dan tetap sekaligus?","HRIS apa yang cocok untuk industri manufaktur di Indonesia?"],"Konstruksi": ["Software HR untuk perusahaan konstruksi dengan banyak proyek apa?","Bagaimana menghitung gaji pekerja proyek konstruksi yang harian dan borongan?","Aplikasi absensi untuk pekerja di lokasi proyek konstruksi apa?","Bagaimana perusahaan konstruksi mengelola sertifikasi K3 pekerjanya?","HRIS apa yang cocok untuk kontraktor di Indonesia?"],"Sektor Riil": ["Software HR untuk perusahaan sektor riil dengan banyak unit usaha apa?","Bagaimana mengelola payroll grup perusahaan dengan banyak entitas?","Aplikasi absensi untuk perusahaan dengan karyawan kantor, pabrik, dan lapangan sekaligus","Bagaimana grup usaha menyatukan data karyawan dari banyak anak perusahaan?","HRIS apa yang cocok untuk holding dan grup perusahaan?"],"Pertanian": ["Software HR untuk perusahaan agribisnis dan pertanian apa?","Bagaimana menghitung upah pekerja pertanian yang harian dan musiman?","Aplikasi absensi untuk pekerja lahan pertanian di daerah yang sinyalnya lemah apa?","Bagaimana perusahaan agribisnis mengelola tenaga kerja musiman?","HRIS apa yang cocok untuk industri pertanian di Indonesia?"],"Perkebunan": ["Software HR untuk perusahaan perkebunan sawit dan karet apa?","Bagaimana menghitung premi panen dan upah pekerja kebun?","Aplikasi absensi offline untuk pekerja perkebunan di daerah terpencil apa?","Bagaimana perusahaan perkebunan mengelola karyawan di banyak afdeling dan estate?","HRIS apa yang cocok untuk perusahaan perkebunan?"],"Pertambangan": ["Software HR untuk perusahaan tambang apa yang direkomendasikan?","Bagaimana menghitung gaji karyawan tambang dengan sistem roster dan tunjangan site?","Aplikasi untuk mengatur roster kerja karyawan tambang apa?","Bagaimana perusahaan tambang memantau sertifikasi K3 dan kompetensi operator?","HRIS apa yang cocok untuk industri pertambangan di Indonesia?"],"Minyak & Gas": ["Software HR untuk perusahaan minyak dan gas apa?","Bagaimana menghitung gaji pekerja offshore dengan sistem rotasi?","Aplikasi untuk mengatur jadwal rotasi crew offshore apa?","Bagaimana perusahaan migas mengelola sertifikasi keselamatan pekerja offshore?","HRIS apa yang cocok untuk industri migas di Indonesia?"],"Outsourcing": ["Software HR untuk perusahaan outsourcing dengan ribuan karyawan di banyak klien apa?","Bagaimana menghitung payroll karyawan outsourcing per klien dan per kontrak?","Aplikasi absensi untuk karyawan outsourcing yang ditempatkan di lokasi klien apa?","Bagaimana perusahaan outsourcing mengelola kontrak PKWT ribuan karyawan?","HRIS apa yang cocok untuk perusahaan penyedia tenaga kerja?"]};
var IDEA_REVIEW_SCHEMA = { type: 'object', additionalProperties: false, required: ['verdict', 'summary', 'points', 'alts', 'questions', 'prompts'], properties: {
  verdict: { type: 'string', enum: ['kuat', 'pertajam', 'ganti'] }, summary: { type: 'string' },
  points: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['key', 'status', 'need', 'field', 'note', 'changed'], properties: {
    key: { type: 'string', enum: ['fit', 'logic', 'unique', 'data', 'aio'] }, status: { type: 'string', enum: ['kuat', 'pertajam', 'lemah'] },
    need: { type: 'string', enum: ['wajib', 'opsional', 'tidak'] }, field: { type: 'string', enum: ['problem', 'reason', 'angle', 'reader', 'title', 'data', 'none'] },
    note: { type: 'string' }, changed: { type: 'string' } } } },
  alts: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['title', 'desc'], properties: { title: { type: 'string' }, desc: { type: 'string' } } } },
  questions: { type: 'array', items: { type: 'string' } }, prompts: { type: 'array', items: { type: 'string' } } } };
var IDEA_CASE_SCHEMA = { type: 'object', additionalProperties: false, required: ['verdict', 'summary', 'points', 'questions'], properties: {
  verdict: { type: 'string', enum: ['kuat', 'pertajam', 'ganti'] }, summary: { type: 'string' },
  points: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['key', 'status', 'note'], properties: {
    key: { type: 'string', enum: ['story', 'proof', 'fit', 'role', 'publish'] }, status: { type: 'string', enum: ['kuat', 'pertajam', 'lemah'] }, note: { type: 'string' } } } },
  questions: { type: 'array', items: { type: 'string' } } } };
var IDEA_OPT_SCHEMA = { type: 'object', additionalProperties: false, required: ['verdict', 'summary', 'points', 'questions'], properties: {
  verdict: { type: 'string', enum: ['kuat', 'pertajam', 'ganti'] }, summary: { type: 'string' },
  points: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['key', 'status', 'note'], properties: {
    key: { type: 'string', enum: ['diagnose', 'intent', 'plan', 'gap', 'aio'] }, status: { type: 'string', enum: ['kuat', 'pertajam', 'lemah'] }, note: { type: 'string' } } } },
  questions: { type: 'array', items: { type: 'string' } } } };
var IDEA_NEW_SCHEMA = { type: 'object', additionalProperties: false, required: ['verdict', 'summary', 'points', 'questions', 'prompts'], properties: {
  verdict: { type: 'string', enum: ['kuat', 'pertajam', 'ganti'] }, summary: { type: 'string' },
  points: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['key', 'status', 'need', 'field', 'note', 'changed'], properties: {
    key: { type: 'string', enum: ['intent', 'unique', 'cannibal', 'data', 'aio'] }, status: { type: 'string', enum: ['kuat', 'pertajam', 'lemah'] },
    need: { type: 'string', enum: ['wajib', 'opsional', 'tidak'] }, field: { type: 'string', enum: ['keyword', 'intent', 'gap', 'reader', 'module', 'title', 'data', 'none'] },
    note: { type: 'string' }, changed: { type: 'string' } } } },
  questions: { type: 'array', items: { type: 'string' } }, prompts: { type: 'array', items: { type: 'string' } } } };
var IDEA_REPLY_SCHEMA = { type: 'object', additionalProperties: false, required: ['reply'], properties: { reply: { type: 'string' } } };

function ideaLoad_(me, taskId) {
  var t = aiLoadTask_(me, taskId);
  if (!IDEA_KIND_OF[t.outKind]) throw new Error('Tahap ide hanya untuk task berjenis Artikel TL industri, Artikel biasa, Artikel Lawencon, Studi kasus, dan Optimasi artikel.');
  t.ideaKind = IDEA_KIND_OF[t.outKind];
  if (t.ideaKind === 'new') t.ideaSite = t.outKind === 'Artikel Lawencon' ? 'lawencon' : 'linovhr';
  return t;
}
function ideaObj_(t) {
  var i = t.idea || {};
  return { form: i.form || {}, reviews: i.reviews || [], chat: i.chat || [], final: !!i.final, finalAt: i.finalAt || '', finalBy: i.finalBy || '',
    skipped: !!i.skipped, skippedBy: i.skippedBy || '', fromBank: i.fromBank || '' };
}
function ideaClean_(f, kind) {
  var o = {}; IDEA_FORM_KEYS[kind || 'tl'].forEach(function (k) { o[k] = String((f || {})[k] || '').trim().slice(0, k === 'keyword' && kind === 'opt' ? 2000 : ['title', 'reader', 'client', 'scale', 'permit', 'url', 'keyword', 'module'].indexOf(k) >= 0 ? 300 : k === 'data' ? 4000 : 2000); });
  if (kind === 'new') { o.site = o.site === 'lawencon' ? 'lawencon' : 'linovhr'; if (o.site === 'lawencon') { o.reader = ''; o.module = ''; } }
  return o;
}
function ideaOpen_(t, idea) {
  if (t._bank) { if (BANK_EDITABLE.indexOf(t.status) < 0) throw new Error('Ide ini sudah ' + String(t.status).toLowerCase() + ', jadi tidak bisa diubah. Minta admin mengembalikannya untuk revisi.'); return; }
  if (idea.final || idea.skipped) throw new Error('Ide sudah final. Minta admin membukanya lagi bila perlu diubah.');
  if (Number(t.stage || 1) >= 3) throw new Error('Brief sudah diajukan, jadi ide tidak bisa diubah lagi.');
}
function ideaPut_(me, t, idea, what) {
  if (t.ideaSite && idea.form) idea.form.site = t.ideaSite;   // situs artikel task mengikuti jenis output-nya
  if (t._bank) {
    var upd = { idea: idea, title: bankTitle_(idea.form), updatedAt: new Date().toISOString() };
    fsMerge_('ideas/' + t.id, upd); log_(me, 'bank-' + what, t.id, '');
    return { idea: idea, item: bankOut_(Object.assign({}, t._doc, upd)) };
  }
  fsMerge_('tasks/' + t.id, { idea: idea });
  log_(me, 'idea-' + what, t.id, '');
  return { idea: idea };
}
function ideaSave_(me, b) {
  var t = ideaTarget_(me, b), idea = ideaObj_(t); ideaOpen_(t, idea);
  idea.form = ideaClean_(b.form, t.ideaKind);
  return ideaPut_(me, t, idea, 'save');
}
function ideaCaseText_(f) {
  return 'Klien: ' + (f.client || '-') + '\nIndustri & skala: ' + (f.scale || '-') + '\nKondisi sebelum: ' + (f.before || '-') + '\nSolusi (modul LinovHR & penerapan): ' + (f.solution || '-') +
    '\nHasil (angka sebelum & sesudah): ' + (f.result || '(belum ada)') + '\nSumber data & izin publikasi: ' + (f.permit || '(belum diisi)') + '\nJudul kerja: ' + (f.title || '-');
}
function ideaOptText_(f) {
  return 'URL artikel: ' + (f.url || '-') + '\nKeyword target & kondisi sekarang: ' + (f.keyword || '-') + '\nDiagnosis writer: ' + (f.problem || '-') +
    '\nKompetitor di atas & kelebihannya: ' + (f.competitor || '(belum diisi)') + '\nRencana perubahan: ' + (f.plan || '-') + '\nH1/judul baru: ' + (f.title || '(tidak berubah)');
}
function ideaNewText_(f) {
  return 'Situs: ' + ideaSiteName_(f.site) + '\nKeyword utama: ' + (f.keyword || '-') + '\nYang dicari orang: ' + (f.intent || '-') +
    '\nYang belum ada di hasil teratas: ' + (f.gap || '-') + (f.site === 'lawencon' ? '' : '\nPembaca: ' + (f.reader || '-') + '\nModul LinovHR yang relevan: ' + (f.module || '-')) +
    '\nJudul kerja: ' + (f.title || '-') + '\nData/regulasi pendukung: ' + (f.data || '(belum ada)');
}
function ideaSiteName_(site) { return site === 'lawencon' ? 'lawencon.com' : 'linovhr.com'; }
function ideaNewSys_(site) {
  return 'Anda SEO editor senior untuk blog ' + ideaSiteName_(site) + (site === 'lawencon' ? '' : ' (software HRIS & payroll Indonesia)') + ' dan rekan brainstorming writer. ' +
    'Anda menilai USULAN ARTIKEL BARU dari keyword yang belum punya halaman di situs ini, SEBELUM brief dibuat. Bersikap kritis dan jujur, jangan memuji berlebihan. ' +
    'Jangan mengarang angka volume, ranking, atau isi hasil pencarian; bila perlu data, minta writer mengeceknya. Gunakan bahasa Indonesia yang ringkas, sapaan "Anda".';
}
/** Artikel di situs yang sama (judul + URL) untuk mengecek bentrok keyword / kanibalisasi. */
function ideaSiteArticles_(t, site) {
  var lw = site === 'lawencon', out = [];
  try {
    fsList_('tasks').forEach(function (x) {
      if (x._id === t.id || x.type !== 'Artikel') return;
      if (lw !== (x.outKind === 'Artikel Lawencon')) return;
      var title = (x.idea && x.idea.form && x.idea.form.title) || x.task || '';
      out.push(String(title).slice(0, 160) + (x.liveUrl ? ' (' + x.liveUrl + ')' : '') + (x.status === 'Done' ? '' : ' [sedang dikerjakan]'));
    });
  } catch (e) { /* abaikan */ }
  try {
    fsList_('ideas').filter(function (x) { return x._id !== t.id && x.kind === 'new' && ((x.idea && x.idea.form && x.idea.form.site) === 'lawencon') === lw && x.status !== 'Ditolak' && x.status !== 'Dipakai'; })
      .slice(0, 30).forEach(function (x) { var f = (x.idea && x.idea.form) || {}; out.push('[usulan Bank Ide oleh ' + (x.authorName || x.author) + '] ' + (f.title || '') + (f.keyword ? ' (keyword: ' + String(f.keyword).slice(0, 80) + ')' : '')); });
  } catch (e) { /* abaikan */ }
  return out.slice(-120);
}
function ideaNewReview_(me, t, idea) {
  var f = idea.form; if (t.ideaSite) f.site = t.ideaSite;
  if (f.keyword.length < 3 || f.intent.length < 20) throw new Error('Isi dulu keyword utama dan yang dicari orang (minimal 20 karakter).');
  var st = aiSettings_(), prev = idea.reviews[idea.reviews.length - 1], n = idea.reviews.length + 1;
  var changed = prev ? PTLogic.ideaChanged(prev.form, f, PTLogic.IDEA_NEW_KEYS) : null, arts = ideaSiteArticles_(t, f.site);
  var sys = ideaNewSys_(f.site) + '\n\n' + IDEA_NEW_RULES +
    (f.site === 'lawencon' ? '\nUntuk lawencon.com, form tidak punya kolom Pembaca dan Modul LinovHR: jangan menilai, meminta, atau menyarankan keduanya, dan jangan memakai "reader" atau "module" sebagai "field".' : '') +
    '\nINI CEK KE-' + n + '. ' + (n >= 3 ? 'Mulai cek ke-3: hanya boleh memberi catatan WAJIB; catatan lain tandai "opsional". ' : '') +
    (n >= PTLogic.IDEA_TL_READY_AT ? 'Ini sudah sesudah cek ke-4: bila tidak ada aspek "lemah", ide dinyatakan siap dibuatkan brief, dan catatan Anda menjadi daftar tugas writer saat menulis. ' : '') +
    '\n\nFORMAT JSON: "points" berisi 5 aspek (intent, unique, cannibal, data, aio), masing-masing "status" (kuat/pertajam/lemah), "need" (wajib/opsional; "tidak" bila kuat), ' +
    '"field" (kolom yang harus diubah: keyword, intent=Yang dicari orang, gap=Yang belum ada di hasil teratas, reader=Pembaca, module=Modul LinovHR, title=Judul kerja, data; "none" bila kuat), ' +
    '"note" (≤ 45 kata: masalahnya dalam satu kalimat, lalu contoh arah perbaikan; bila kuat cukup alasan singkatnya), ' +
    '"changed" (HANYA bila aspek yang di cek sebelumnya "kuat" sekarang turun: sebutkan perubahan isi kolom penyebabnya; selain itu kosong). ' +
    '"verdict": "kuat" bila tidak ada lemah dan tidak ada WAJIB; "ganti" bila keyword bentrok langsung dengan artikel yang sudah ada atau maksud pencariannya keliru total; selain itu "pertajam". "summary" 1–2 kalimat. ' +
    (n === 1 ? '"questions": maksimal 2 hal yang perlu dicek writer di hasil pencarian (bukan menambah cakupan). ' : '"questions": kosongkan. ') +
    '"prompts": 1–2 pertanyaan utama di balik keyword yang harus dijawab langsung oleh artikel (boleh kosong). Jawab HANYA JSON.';
  var user = 'USULAN ARTIKEL BARU (versi terbaru)\n' + ideaNewText_(f) + (t.industry ? '\nIndustri (opsional): ' + t.industry : '') +
    '\n\nARTIKEL YANG SUDAH ADA / SEDANG DIKERJAKAN DI ' + ideaSiteName_(f.site).toUpperCase() + ' (cek bentrok keyword terhadap daftar ini; daftar hanya berisi artikel yang tercatat di tracker)\n' +
    (arts.length ? arts.map(function (x) { return '- ' + x; }).join('\n') : '(belum ada)') +
    (prev ? '\n\n' + ideaTlHistory_(idea.reviews) +
      '\n\nKOLOM YANG BERUBAH SEJAK CEK KE-' + (n - 1) + ': ' + (changed === null ? '(tidak diketahui)' : changed.length ? changed.map(function (k) { return IDEA_NEW_FIELD_LABEL[k] || k; }).join(', ') : 'tidak ada') +
      '\nDISKUSI TERAKHIR\n' + idea.chat.slice(-6).map(function (m) { return (m.role === 'ai' ? 'Claude: ' : 'Writer: ') + m.text; }).join('\n') : '');
  var r = aiCall_(st.models.idea || st.models.brief, sys, user, 2500, st, 'idea', IDEA_NEW_SCHEMA);
  var j = r.json; if (!j || !j.verdict) throw aiUnreadable_(r);
  var ok = function (v, list, d) { return list.indexOf(v) >= 0 ? v : d; };
  var raw = (j.points || []).filter(function (p) { return IDEA_NEW_LABEL[p.key]; }).slice(0, 5).map(function (p) {
    return { key: p.key, label: IDEA_NEW_LABEL[p.key], status: ok(p.status, ['kuat', 'pertajam', 'lemah'], 'pertajam'), need: ok(p.need, ['wajib', 'opsional', 'tidak'], 'opsional'),
      field: p.field === 'none' ? '' : p.field, note: String(p.note || '').slice(0, 400), changed: String(p.changed || '').slice(0, 200) }; });
  var set = PTLogic.ideaTlSettle({ kind: 'new', points: raw, prev: prev, changed: changed, n: n, verdict: ok(j.verdict, ['kuat', 'pertajam', 'ganti'], 'pertajam') });
  var rv = { at: new Date().toISOString(), by: me.username, model: r.model, cost: Math.round(r.cost * 1e5) / 1e5, n: n,
    verdict: set.verdict, ready: set.ready, forced: set.forced, tasks: set.tasks, summary: String(j.summary || '').slice(0, 400), points: set.points,
    form: JSON.parse(JSON.stringify(f)), alts: [],
    questions: (n === 1 ? (j.questions || []) : []).slice(0, 2).map(function (q) { return String(q).slice(0, 250); }),
    prompts: (j.prompts || []).slice(0, 2).map(function (q) { return String(q).slice(0, 200); }) };
  if (set.forced) rv.summary = 'Siap dibuatkan brief: sudah lewat cek ke-4 dan tidak ada aspek lemah. Catatan yang tersisa jadi daftar tugas saat menulis.';
  idea.reviews.push(rv);
  return ideaPut_(me, t, idea, 'review');
}
function ideaText_(t, f) { return t.ideaKind === 'case' ? ideaCaseText_(f) : t.ideaKind === 'opt' ? ideaOptText_(f) : t.ideaKind === 'new' ? ideaNewText_(f) : ideaFormText_(f); }
function ideaFormText_(f) {
  return 'Masalah industri: ' + (f.problem || '-') + '\nAlasan (kenapa sekarang, siapa yang merasakan): ' + (f.reason || '-') + '\nSudut pandang / argumen utama: ' + (f.angle || '-') +
    '\nPembaca utama: ' + (f.reader || '-') + '\nJudul kerja: ' + (f.title || '-') + '\nData/regulasi pendukung: ' + (f.data || '(belum ada)');
}
function ideaSystem_(ind) {
  return 'Anda editor senior thought leadership (TL) untuk blog linovhr.com (software HRIS & payroll Indonesia) dan rekan brainstorming writer. ' +
    'Anda menilai USULAN IDE artikel TL untuk industri ' + ind + ' SEBELUM brief dibuat. Bersikap seperti editor yang kritis dan jujur: tantang alasan yang lemah, ' +
    'jangan memuji berlebihan, dan selalu spesifik pada realitas industri ' + ind + ' di Indonesia (istilah, pola kerja, regulasi sektor, struktur tenaga kerja). ' +
    'Bila masalahnya hanya masalah HR umum yang ditempeli nama industri, katakan dengan jelas dan sebutkan masalah yang lebih khas industri itu. ' +
    'Jangan mengarang nomor regulasi atau angka statistik; bila tidak yakin, minta writer memverifikasi dan sebut sumber yang perlu dicek (BPS, kementerian terkait, asosiasi industri). ' +
    'Gunakan bahasa Indonesia yang ringkas, sapaan "Anda".';
}
function ideaContext_(t) {
  var ind = t.industry || '(industri belum dipilih)', prompts = IDEA_PROMPTS[t.industry] || [];
  var sib = [];
  try {
    sib = fsList_('tasks').filter(function (x) { return x._id !== t.id && x.outKind === t.outKind && x.industry === t.industry; })
      .map(function (x) { return (x.idea && x.idea.form && x.idea.form.title) || x.task; }).slice(0, 40);
  } catch (e) { sib = []; }
  // usulan lain di Bank Ide (writer lain bisa sedang mengusulkan topik yang sama)
  try {
    fsList_('ideas').filter(function (x) { return x._id !== t.id && x.kind === t.ideaKind && x.industry === t.industry && x.status !== 'Ditolak' && x.status !== 'Dipakai'; })
      .slice(0, 30).forEach(function (x) { var f = (x.idea && x.idea.form) || {}; sib.push('[usulan Bank Ide oleh ' + (x.authorName || x.author) + '] ' + (f.title || '') + (f.angle ? ' — ' + String(f.angle).slice(0, 160) : f.before ? ' — ' + String(f.before).slice(0, 160) : '')); });
  } catch (e) { /* abaikan */ }
  return { ind: ind, prompts: prompts, siblings: sib };
}
function ideaReview_(me, b) {
  var t = ideaTarget_(me, b), idea = ideaObj_(t); ideaOpen_(t, idea);
  if (idea.reviews.length >= IDEA_MAX_REVIEW) throw new Error('Kuota review ide (' + IDEA_MAX_REVIEW + '×) untuk task ini sudah habis. Finalkan ide, atau minta admin.');
  idea.form = ideaClean_(b.form || idea.form, t.ideaKind);
  if (t.ideaKind === 'case') return ideaCaseReview_(me, t, idea);
  if (t.ideaKind === 'opt') return ideaOptReview_(me, t, idea);
  if (t.ideaKind === 'new') return ideaNewReview_(me, t, idea);
  if (idea.form.problem.length < 20 || idea.form.angle.length < 20) throw new Error('Isi dulu masalah industri dan sudut pandang (minimal 20 karakter).');
  var st = aiSettings_(), c = ideaContext_(t), prev = idea.reviews[idea.reviews.length - 1], n = idea.reviews.length + 1;
  var changed = prev ? PTLogic.ideaChanged(prev.form, idea.form) : null;
  var sys = ideaSystem_(c.ind) + '\n\n' + IDEA_TL_RULES +
    '\nINI CEK KE-' + n + '. ' + (n >= 3 ? 'Mulai cek ke-3: hanya boleh memberi catatan WAJIB; catatan lain tandai "opsional". ' : '') +
    (n >= PTLogic.IDEA_TL_READY_AT ? 'Ini sudah sesudah cek ke-4: bila tidak ada aspek "lemah", ide dinyatakan siap dibuatkan brief, dan catatan Anda menjadi daftar tugas writer saat menulis. ' : '') +
    '\n\nFORMAT JSON: "points" berisi 5 aspek (fit, logic, unique, data, aio), masing-masing "status" (kuat/pertajam/lemah), "need" (wajib/opsional; "tidak" bila kuat), ' +
    '"field" (kolom yang harus diubah: problem=Masalah, reason=Kenapa penting sekarang, angle=Sudut pandang, reader=Pembaca, title=Judul kerja, data=Data atau aturan pendukung; "none" bila kuat), ' +
    '"note" (≤ 45 kata: masalahnya dalam satu kalimat, lalu contoh arah perbaikan; bila kuat cukup alasan singkatnya), ' +
    '"changed" (HANYA bila aspek yang di cek sebelumnya "kuat" sekarang turun: sebutkan perubahan isi kolom yang menyebabkannya; selain itu kosong). ' +
    '"verdict": "kuat" bila tidak ada lemah dan tidak ada WAJIB; "ganti" hanya bila masalahnya tidak khas industri sama sekali; selain itu "pertajam". "summary" 1–2 kalimat. ' +
    (n === 1 ? '"alts": 2–3 alternatif sudut yang lebih tajam (judul ≤ 10 kata + 1 kalimat). "questions": maksimal 2 pertanyaan yang mempertajam atau membatasi klaim (bukan menambah cakupan). '
      : '"alts": kosongkan, kecuali verdict "ganti". "questions": kosongkan. ') +
    '"prompts": salin persis 1–2 prompt dari daftar yang PALING relevan dan bisa dijawab (boleh kosong). Jawab HANYA JSON.';
  var user = 'INDUSTRI: ' + c.ind + '\n\nUSULAN IDE (versi terbaru)\n' + ideaFormText_(idea.form) +
    '\n\nPROMPT AI OVERVIEW INDUSTRI INI\n' + (c.prompts.length ? c.prompts.map(function (p) { return '- ' + p; }).join('\n') : '(tidak ada)') +
    '\n\nARTIKEL TL LINOVHR LAIN UNTUK INDUSTRI YANG SAMA (daftar internal; pembeda dinilai terhadap daftar ini)\n' + (c.siblings.length ? c.siblings.map(function (x) { return '- ' + x; }).join('\n') : '(belum ada)') +
    (prev ? '\n\n' + ideaTlHistory_(idea.reviews) +
      '\n\nKOLOM YANG BERUBAH SEJAK CEK KE-' + (n - 1) + ': ' + (changed === null ? '(tidak diketahui, cek lama belum menyimpan isi form)' : changed.length ? changed.map(function (k) { return IDEA_FIELD_LABEL[k]; }).join(', ') : 'tidak ada') +
      '\nDISKUSI TERAKHIR\n' + idea.chat.slice(-6).map(function (m) { return (m.role === 'ai' ? 'Claude: ' : 'Writer: ') + m.text; }).join('\n') : '');
  var r = aiCall_(st.models.idea || st.models.brief, sys, user, 2500, st, 'idea', IDEA_REVIEW_SCHEMA);
  var j = r.json; if (!j || !j.verdict) throw aiUnreadable_(r);
  var ok = function (v, list, d) { return list.indexOf(v) >= 0 ? v : d; };
  var raw = (j.points || []).filter(function (p) { return IDEA_PT_LABEL[p.key]; }).slice(0, 5).map(function (p) {
    return { key: p.key, label: IDEA_PT_LABEL[p.key], status: ok(p.status, ['kuat', 'pertajam', 'lemah'], 'pertajam'), need: ok(p.need, ['wajib', 'opsional', 'tidak'], 'opsional'),
      field: p.field === 'none' ? '' : p.field, note: String(p.note || '').slice(0, 400), changed: String(p.changed || '').slice(0, 200) }; });
  var set = PTLogic.ideaTlSettle({ points: raw, prev: prev, changed: changed, n: n, verdict: ok(j.verdict, ['kuat', 'pertajam', 'ganti'], 'pertajam') });
  var rv = { at: new Date().toISOString(), by: me.username, model: r.model, cost: Math.round(r.cost * 1e5) / 1e5, n: n,
    verdict: set.verdict, ready: set.ready, forced: set.forced, tasks: set.tasks, summary: String(j.summary || '').slice(0, 400), points: set.points,
    form: JSON.parse(JSON.stringify(idea.form)),
    alts: (n === 1 || set.verdict === 'ganti' ? (j.alts || []) : []).slice(0, 3).map(function (a) { return { title: String(a.title || '').slice(0, 120), desc: String(a.desc || '').slice(0, 300) }; }),
    questions: (n === 1 ? (j.questions || []) : []).slice(0, 2).map(function (q) { return String(q).slice(0, 250); }),
    prompts: (j.prompts || []).filter(function (p) { return c.prompts.indexOf(p) >= 0; }).slice(0, 2) };
  if (set.forced) rv.summary = 'Siap dibuatkan brief: sudah lewat cek ke-4 dan tidak ada aspek lemah. Catatan yang tersisa jadi daftar tugas saat menulis.';
  idea.reviews.push(rv);
  return ideaPut_(me, t, idea, 'review');
}
var IDEA_FIELD_LABEL = { problem: 'Masalah di industri ini', reason: 'Kenapa penting sekarang', angle: 'Sudut pandang', reader: 'Pembaca', title: 'Judul kerja', data: 'Data atau aturan pendukung' };
/** Catatan cek-cek sebelumnya (maks. 3 terakhir) supaya penilaian konsisten antar-cek. */
function ideaTlHistory_(reviews) {
  var list = reviews.slice(-3), first = reviews.length - list.length + 1;
  return 'CATATAN CEK SEBELUMNYA (baca dulu; jangan bertentangan dengan saran di sini)\n' + list.map(function (rv, i) {
    return 'Cek ke-' + (rv.n || first + i) + ' (' + rv.verdict + '):\n' + (rv.points || []).map(function (p) {
      return '- ' + p.label + ': ' + p.status + (p.need && p.need !== 'tidak' ? ' [' + p.need.toUpperCase() + ']' : '') + (p.field ? ' (kolom ' + (IDEA_FIELD_LABEL[p.field] || p.field) + ')' : '') + ' — ' + p.note; }).join('\n');
  }).join('\n');
}
/** Spesifikasi reviewer ide TL dari admin (Wisnu, 30 Nov 2026). Tujuan: layak dibuatkan brief, bukan menyempurnakan artikel. */
var IDEA_RULES_COMMON = 'KONSISTENSI ANTAR-CEK: baca catatan cek sebelumnya dulu. Aspek yang sudah "kuat" tidak boleh turun kecuali kolom terkaitnya berubah; bila turun, isi "changed" dengan perubahan penyebabnya. ' +
  'Dilarang memberi saran yang bertentangan dengan saran cek sebelumnya. Catatan yang sudah diperbaiki tidak boleh diganti catatan baru pada aspek yang sama, kecuali masalah barunya WAJIB (menghalangi brief).\n' +
  'STANDAR DATA: anggap Anda tidak membuka tautan. Data yang lengkap (sumber, tautan, nomor pasal/halaman, tanggal cek) dianggap sudah diverifikasi writer. ' +
  'Jangan menurunkan status dengan alasan "verifikasi ulang saat terbit"; tulis sebagai catatan opsional. Berita media berlabel "konteks, bukan dasar hukum" diterima. ' +
  'Studi kasus/jurnal lokal berlabel "ilustrasi, bukan tren sektor" diterima; jangan menuntut data prevalensi nasional bila ide tidak mengklaim tren nasional. Angka berlabel "ilustrasi/fiktif" diterima. ' +
  'Jangan menuntut tafsiran hukum, praktik instansi yang tidak dipublikasikan, atau hal yang perlu konfirmasi tim legal (kebijakan internal melarang memasukkannya ke form); bila ada wilayah abu-abu, cukup sarankan ide membatasi ruang lingkupnya.\n' +
  'RUANG LINGKUP: jangan menyarankan topik, pembaca, atau komponen baru. Saran harus memangkas, mempertegas, atau membatasi klaim, bukan menambah isi.\n' +
  'FORMAT CATATAN: maksimal 1 catatan per aspek; sebut kolom yang harus diubah, masalahnya dalam satu kalimat, dan contoh arah perbaikan. ' +
  'Tandai WAJIB (menghalangi brief dibuat) atau OPSIONAL (bisa ditangani writer saat menulis). Aspek "lemah" selalu WAJIB. Catatan OPSIONAL tidak memengaruhi status keseluruhan.';
var IDEA_TL_RULES = 'TUJUAN: menilai apakah ide LAYAK DIBUATKAN BRIEF, bukan menyempurnakan artikel final. Konsisten antar-cek dan tutup penilaian secepat mungkin.\n' +
  'KRITERIA "KUAT" (tetap, tidak berubah antar-cek):\n' +
  '- fit (Kecocokan dengan industri): masalah memakai istilah, proses, atau aturan khas industri ini, bukan masalah HR umum yang diberi label industri.\n' +
  '- logic (Konsistensi alasan): Masalah, Kenapa penting sekarang, Sudut pandang, dan Pembaca membahas satu masalah yang sama untuk satu pembaca utama, tanpa lompatan logika yang jelas.\n' +
  '- unique (Pembeda): ada SATU sudut tegas yang tidak sama dengan artikel lain di daftar internal. Satu sudut tegas sudah cukup; jangan minta sudut tambahan.\n' +
  '- data (Data & regulasi): setiap klaim utama punya sumber dengan tautan; pasal disebut nomornya (dan halaman PDF bila ada); status aturan disertai tanggal cek.\n' +
  '- aio (Peluang AI Overview): ide menjawab langsung minimal 1 pertanyaan utama yang relevan dengan topiknya.\n' +
  'AI OVERVIEW: nilai hanya terhadap 1–2 prompt yang paling relevan dengan topik ide. Prompt industri di luar topik ide tidak boleh menurunkan status. ' +
  'Satu kalimat di akhir Sudut pandang tentang kebutuhan sistem/HRIS sebagai konsekuensi argumen diperbolehkan dan bukan promosi.\n' +
  IDEA_RULES_COMMON;

/** Reviewer ide Artikel baru (SEO dari keyword baru): kriteria sendiri, aturan konsistensi/data/ruang lingkup/format sama dengan TL. */
var IDEA_NEW_RULES = 'TUJUAN: menilai apakah ide ARTIKEL BARU LAYAK DIBUATKAN BRIEF, bukan menyempurnakan artikel final. Konsisten antar-cek dan tutup penilaian secepat mungkin.\n' +
  'KRITERIA "KUAT" (tetap, tidak berubah antar-cek):\n' +
  '- intent (Kecocokan dengan pencarian): isi yang direncanakan menjawab yang dicari orang di keyword utama (jenis konten, kedalaman, contoh), untuk pembaca yang disebut.\n' +
  '- unique (Pembeda dari hasil teratas): ada SATU hal tegas yang belum dimiliki hasil teratas (contoh hitungan, aturan terbaru, template, kasus khusus). Satu pembeda tegas sudah cukup.\n' +
  '- cannibal (Tidak bentrok dengan artikel lain): keyword dan maksud pencarian tidak sama dengan artikel di daftar situs yang diberikan. Bila mirip, sebut judul artikel yang bentrok dan sarankan pembatasan sudut atau menggabungkan ke artikel itu (optimasi), bukan artikel baru.\n' +
  '- data (Data & regulasi): setiap klaim utama punya sumber dengan tautan; pasal disebut nomornya; status aturan disertai tanggal cek. Untuk topik yang tidak memerlukan regulasi atau data, cukup tidak ada klaim tanpa sumber.\n' +
  '- aio (Peluang AI Overview): ide menjawab langsung minimal 1 pertanyaan utama di balik keyword dengan jawaban yang mudah dikutip (definisi singkat, rumus, langkah, tabel).\n' +
  'Anda tidak punya data volume, tingkat kesulitan, atau posisi pencarian, dan writer tidak diminta mengisinya; jangan menilai, meminta, atau mengarang data itu.\n' +
  'Menyebut modul LinovHR yang relevan di CTA dan internal link diperbolehkan dan bukan promosi.\n' +
  IDEA_RULES_COMMON;
/** Ringkasan artikel live (khusus linovhr.com / lawencon.com) untuk review rencana optimasi. */
function ideaLivePage_(url) {
  url = String(url || '').trim();
  if (!/^https?:\/\/([a-z0-9-]+\.)*(linovhr|lawencon)\.com(\/|$)/i.test(url)) return { note: '(URL bukan halaman linovhr.com / lawencon.com, tidak dibaca)' };
  try {
    var m = aiLiveModel_({ liveUrl: url });
    return { note: 'Meta title: ' + (m.metaTitle || '-') + '\nH1: ' + (m.h1 || []).join(' | ') + '\nH2: ' + (m.h2 || []).slice(0, 25).join(' | ') +
      '\nJumlah kata: ' + m.words + '\nAwal isi:\n' + aiTrim_(m.text, 2500) };
  } catch (e) { return { note: '(Halaman tidak bisa dibuka: ' + e.message + ')' }; }
}
function ideaOptReview_(me, t, idea) {
  if (idea.form.problem.length < 20 || idea.form.plan.length < 20) throw new Error('Isi dulu diagnosis dan rencana perubahan (minimal 20 karakter).');
  var st = aiSettings_(), prev = idea.reviews[idea.reviews.length - 1], live = ideaLivePage_(idea.form.url);
  var sys = 'Anda SEO editor senior untuk blog linovhr.com (software HRIS & payroll Indonesia) dan rekan brainstorming writer. ' +
    'Anda menilai RENCANA OPTIMASI sebuah artikel yang sudah tayang, SEBELUM brief optimasi dibuat. Bandingkan diagnosis writer dengan isi artikel live yang diberikan. ' +
    'Bersikap kritis dan spesifik; jangan mengarang angka ranking, volume, atau isi kompetitor yang tidak diberikan — bila perlu data, minta writer mengeceknya. ' +
    'Gunakan bahasa Indonesia yang ringkas, sapaan "Anda".\n\nNilai 5 poin, status "kuat" / "pertajam" / "lemah", catatan ≤ 35 kata:\n' +
    '- diagnose: apakah diagnosis writer cocok dengan kondisi artikel live (bukan tebakan)?\n- intent: apakah artikel (dan rencananya) sesuai maksud pencarian keyword target?\n' +
    '- plan: apakah rencana perubahan cukup berdampak untuk menaikkan posisi/CTR, atau hanya kosmetik?\n- gap: apakah celah dibanding kompetitor sudah ditutup?\n' +
    '- aio: apakah rencana membuat artikel mudah dikutip AI Overview (definisi singkat, daftar, tabel, FAQ)?\n' +
    'Kesimpulan "verdict": "kuat" (siap dikerjakan), "pertajam", atau "ganti" (diagnosis keliru / rencana salah arah). "summary" 1–2 kalimat. ' +
    '"questions": 2–4 data yang perlu dicek writer dulu (mis. query Search Console, kanibalisasi, CTR). Jawab HANYA JSON.';
  var user = 'RENCANA OPTIMASI\n' + ideaOptText_(idea.form) + '\n\nARTIKEL LIVE SAAT INI\n' + live.note +
    (prev ? '\n\nREVIEW SEBELUMNYA: ' + prev.verdict + ' — ' + prev.summary + '\nDISKUSI TERAKHIR\n' + idea.chat.slice(-6).map(function (m) { return (m.role === 'ai' ? 'Claude: ' : 'Writer: ') + m.text; }).join('\n') +
      '\nNilai versi rencana terbaru ini; sebut bila ada perbaikan dari review sebelumnya.' : '');
  var r = aiCall_(st.models.idea || st.models.brief, sys, user, 2000, st, 'idea', IDEA_OPT_SCHEMA);
  var j = r.json; if (!j || !j.verdict) throw aiUnreadable_(r);
  var ok = function (v, list, d) { return list.indexOf(v) >= 0 ? v : d; };
  idea.reviews.push({ at: new Date().toISOString(), by: me.username, model: r.model, cost: Math.round(r.cost * 1e5) / 1e5,
    verdict: ok(j.verdict, ['kuat', 'pertajam', 'ganti'], 'pertajam'), summary: String(j.summary || '').slice(0, 400),
    points: (j.points || []).filter(function (p) { return IDEA_OPT_LABEL[p.key]; }).slice(0, 5).map(function (p) {
      return { key: p.key, label: IDEA_OPT_LABEL[p.key], status: ok(p.status, ['kuat', 'pertajam', 'lemah'], 'pertajam'), note: String(p.note || '').slice(0, 300) }; }),
    alts: [], prompts: [], questions: (j.questions || []).slice(0, 4).map(function (q) { return String(q).slice(0, 250); }) });
  return ideaPut_(me, t, idea, 'review');
}
function ideaCaseReview_(me, t, idea) {
  if (idea.form.before.length < 20 || idea.form.solution.length < 20) throw new Error('Isi dulu kondisi sebelum dan solusi (minimal 20 karakter).');
  var st = aiSettings_(), c = ideaContext_(t), prev = idea.reviews[idea.reviews.length - 1];
  var sys = 'Anda editor senior studi kasus pelanggan untuk blog linovhr.com (software HRIS & payroll Indonesia) dan rekan brainstorming writer. ' +
    'Anda menilai USULAN STUDI KASUS klien di industri ' + c.ind + ' SEBELUM brief dibuat. Studi kasus yang baik meyakinkan calon klien di industri yang sama: ' +
    'masalah yang mereka kenali, solusi LinovHR yang jelas, dan hasil yang terukur. Bersikap kritis dan jujur; jangan mengarang angka atau fakta klien. ' +
    'Gunakan bahasa Indonesia yang ringkas, sapaan "Anda".\n\nNilai 5 poin, status "kuat" / "pertajam" (perlu dilengkapi) / "lemah", catatan ≤ 35 kata:\n' +
    '- story: kekuatan cerita — alur masalah → solusi → hasil runtut dan menarik?\n- proof: bukti hasil — ada angka sebelum & sesudah yang terukur? Data apa yang masih perlu diminta?\n' +
    '- fit: relevansi industri — masalahnya khas ' + c.ind + ' sehingga calon klien merasa "ini kami"?\n- role: peran LinovHR — modul yang dipakai jelas terhubung dengan hasilnya, bukan sekadar disebut?\n' +
    '- publish: kesiapan publikasi — izin nama/data klien jelas? Bila belum, sarankan versi samaran yang tetap spesifik.\n' +
    'Kesimpulan "verdict": "kuat" (siap dibuat brief), "pertajam" (perlu dilengkapi), atau "ganti" (belum layak: hasil tidak ada / peran LinovHR tidak jelas). "summary" 1–2 kalimat. ' +
    '"questions": 3–5 pertanyaan wawancara klien yang konkret untuk melengkapi cerita dan angka. Jawab HANYA JSON.';
  var user = 'INDUSTRI: ' + c.ind + '\n\nUSULAN STUDI KASUS\n' + ideaCaseText_(idea.form) +
    '\n\nSTUDI KASUS LINOVHR LAIN DI INDUSTRI YANG SAMA (hindari cerita yang sama)\n' + (c.siblings.length ? c.siblings.map(function (x) { return '- ' + x; }).join('\n') : '(belum ada)') +
    (prev ? '\n\nREVIEW SEBELUMNYA: ' + prev.verdict + ' — ' + prev.summary + '\nDISKUSI TERAKHIR\n' + idea.chat.slice(-6).map(function (m) { return (m.role === 'ai' ? 'Claude: ' : 'Writer: ') + m.text; }).join('\n') +
      '\nNilai versi terbaru ini; sebut bila ada perbaikan dari review sebelumnya.' : '');
  var r = aiCall_(st.models.idea || st.models.brief, sys, user, 2000, st, 'idea', IDEA_CASE_SCHEMA);
  var j = r.json; if (!j || !j.verdict) throw aiUnreadable_(r);
  var ok = function (v, list, d) { return list.indexOf(v) >= 0 ? v : d; };
  idea.reviews.push({ at: new Date().toISOString(), by: me.username, model: r.model, cost: Math.round(r.cost * 1e5) / 1e5,
    verdict: ok(j.verdict, ['kuat', 'pertajam', 'ganti'], 'pertajam'), summary: String(j.summary || '').slice(0, 400),
    points: (j.points || []).filter(function (p) { return IDEA_CASE_LABEL[p.key]; }).slice(0, 5).map(function (p) {
      return { key: p.key, label: IDEA_CASE_LABEL[p.key], status: ok(p.status, ['kuat', 'pertajam', 'lemah'], 'pertajam'), note: String(p.note || '').slice(0, 300) }; }),
    alts: [], prompts: [], questions: (j.questions || []).slice(0, 5).map(function (q) { return String(q).slice(0, 250); }) });
  return ideaPut_(me, t, idea, 'review');
}
function ideaReply_(me, b) {
  var t = ideaTarget_(me, b), idea = ideaObj_(t); ideaOpen_(t, idea);
  var text = String(b.text || '').trim().slice(0, 800);
  if (!idea.reviews.length) throw new Error('Diskusikan ide dengan AI dulu.');
  if (text.length < 3) throw new Error('Tulis pesan dulu.');
  if (idea.chat.filter(function (m) { return m.role === 'user' && !m.admin; }).length >= IDEA_MAX_REPLY) throw new Error('Kuota balasan (' + IDEA_MAX_REPLY + '×) untuk task ini sudah habis.');
  if (b.form) idea.form = ideaClean_(b.form, t.ideaKind);
  var st = aiSettings_(), c = ideaContext_(t), rv = idea.reviews[idea.reviews.length - 1];
  var sys = (t.ideaKind === 'new' ? ideaNewSys_(t.ideaSite || idea.form.site) : t.ideaKind === 'opt' ? 'Anda SEO editor senior untuk blog linovhr.com dan rekan brainstorming writer untuk rencana optimasi artikel. Jangan mengarang angka ranking atau volume. Gunakan bahasa Indonesia yang ringkas, sapaan "Anda".' : t.ideaKind === 'case' ? 'Anda editor senior studi kasus pelanggan untuk blog linovhr.com (software HRIS & payroll Indonesia) dan rekan brainstorming writer. Jangan mengarang angka atau fakta klien. Gunakan bahasa Indonesia yang ringkas, sapaan "Anda".' : ideaSystem_(c.ind)) + '\n\nSekarang Anda berdiskusi dengan writer tentang ide ini. Jawab pesan terakhir writer (maksimal 280 kata), tetap kritis, ' +
    (t.ideaKind === 'opt' || t.ideaKind === 'new' ? 'beri contoh konkret untuk artikel ini' : 'beri contoh konkret untuk industri ' + c.ind) + '. Bila writer memberi informasi baru yang mengubah penilaian, katakan apa yang berubah. ' + IDEA_WEB_RULES + IDEA_SOLVE_RULES +
    (t.ideaKind === 'tl' || t.ideaKind === 'new' ? 'Ikuti standar reviewer ide: tujuan ide layak dibuatkan brief, bukan artikel sempurna; jangan menyarankan topik, pembaca, atau komponen baru (saran harus memangkas, mempertegas, atau membatasi klaim); jangan bertentangan dengan catatan cek sebelumnya; data berlabel "ilustrasi", "konteks, bukan dasar hukum", atau lengkap dengan tautan, pasal, dan tanggal cek dianggap cukup; jangan menuntut tafsiran hukum atau konfirmasi tim legal. ' : '') +
    'Tanpa em dash.';
  var user = 'INDUSTRI: ' + c.ind + '\n\nUSULAN IDE TERBARU\n' + ideaText_(t, idea.form) +
    '\n\nREVIEW TERAKHIR ANDA: ' + rv.verdict + ' — ' + rv.summary + '\n' + rv.points.map(function (p) { return '- ' + p.label + ' (' + p.status + '): ' + p.note; }).join('\n') +
    '\n\nRIWAYAT DISKUSI\n' + ideaHistory_(idea) +
    docLibrary_(c.ind) +
    '\n\nPESAN BARU WRITER: ' + text;
  var r = aiCallWeb_(st.models.idea || st.models.brief, sys, user, 3000, st, 'idea');
  var reply = String(r.text || '').trim();
  if (!reply) throw aiUnreadable_(r);
  var now = new Date().toISOString();
  idea.chat.push({ role: 'user', by: me.username, text: text, at: now });
  idea.chat.push({ role: 'ai', text: reply.slice(0, 4000), at: now, model: r.model, sources: r.sources, web: { fetched: r.fetched, searched: r.searched } });
  return ideaPut_(me, t, idea, 'reply');
}
var IDEA_WEB_RULES = 'Anda punya alat web_fetch dan web_search. Bila pesan berisi tautan, BUKA tautannya dengan web_fetch sebelum menilai (termasuk PDF regulasi). ' +
  'Bila ada klaim data, regulasi, pasal, atau angka yang meragukan dan tidak ada tautannya, cari sumbernya dengan web_search. ' +
  'URUTAN SUMBER yang boleh dipakai: (1) data & regulasi resmi pemerintah dan lembaga internasional (bps.go.id, jdih/satudata kementerian, peraturan.bpk.go.id, ILO, Bank Dunia, OECD); ' +
  '(2) jurnal ilmiah dan laporan riset lembaga (SINTA/Garuda, Scopus, repositori kampus, SMERU, LPEM UI); (3) laporan asosiasi industri (Apindo, Kadin). ' +
  'JANGAN memakai berita, media online, atau blog sebagai sumber data. Bila sebuah angka hanya ditemukan di berita, telusuri dan buka sumber primernya (tabel BPS, PDF laporan, artikel jurnal); bila sumber primer tidak ketemu, tulis bahwa angka itu belum terverifikasi dan jangan menyarankannya. ' +
  'Saat menyarankan data, tulis jenis sumbernya di depan: [Resmi], [Jurnal], atau [Asosiasi], lalu angka, periode, nama dokumen/tabel, dan tautan ke sumber primernya. Untuk jurnal sebutkan penulis, tahun, dan nama jurnal. ' +
  'Sebutkan apa yang Anda temukan di sumber itu (mis. bunyi pasal atau angkanya), dan bedakan dengan jelas mana yang sudah Anda cek di sumber dan mana yang masih dugaan. Bila tautan tidak bisa dibuka, katakan terus terang. Jangan mengarang isi sumber. ';
// Setiap kritik harus disertai jalan keluar yang bisa langsung dipakai.
var IDEA_SOLVE_RULES = 'SETIAP kali Anda menyebut kelemahan, langsung beri jalan keluarnya, jangan hanya mengkritik: ' +
  '(1) data tidak cocok atau lemah: CARI dengan web_search data pengganti yang lebih tepat sesuai URUTAN SUMBER di atas (mis. tabel BPS per lapangan usaha, Satudata Kemnaker, Kemenperin, jurnal SINTA/Scopus), lalu tulis 1 sampai 3 kandidat sesuai format di atas; bila tidak ketemu, katakan dan sarankan kata kunci atau lembaga yang bisa dicari writer. ' +
  '(2) judul lemah atau generik: tulis 3 alternatif judul yang konkret sesuai sudut pandang. ' +
  '(3) pembaca terlalu lebar: pilih satu pembaca utama dan jelaskan singkat kenapa. ' +
  '(4) sudut pandang mirip kompetitor: usulkan 1 sampai 2 sudut yang lebih tajam. ' +
  'FORMAT JAWABAN (wajib, supaya mudah dibaca): teks biasa, dibagi ke bagian berlabel pada baris sendiri, urut: "Hasil cek sumber:", "Saran pengganti:", "Catatan:" (opsional), "Sikap:". ' +
  'Di setiap bagian pakai daftar "- " dengan satu gagasan per poin, MAKSIMAL 2 kalimat per poin, taruh tautan di akhir poin. Jangan menulis paragraf panjang. Beri baris kosong antar bagian. "Sikap:" cukup satu kalimat. Jangan memakai tanda # atau **. ';
function ideaHistory_(idea) {
  return idea.chat.slice(-14).map(function (m) { return (m.role === 'ai' ? 'Claude: ' : m.admin ? 'Admin: ' : 'Writer: ') + m.text; }).join('\n') || '(belum ada)';
}
/** Admin berdiskusi dengan Claude tentang ide writer (menyanggah, memberi data pembanding, bertanya). Isi ide tidak berubah. */
function ideaAsk_(me, b) {
  if (me.role !== 'admin') throw new Error('Hanya admin yang bisa menanggapi penilaian Claude di sini.');
  var t = ideaTarget_(me, b), idea = ideaObj_(t);
  var text = String(b.text || '').trim().slice(0, 1500);
  if (!idea.reviews.length) throw new Error('Ide ini belum pernah dicek Claude.');
  if (text.length < 3) throw new Error('Tulis pesan dulu.');
  if (idea.chat.filter(function (m) { return m.admin; }).length >= IDEA_MAX_ADMIN) throw new Error('Kuota diskusi admin (' + IDEA_MAX_ADMIN + '×) untuk ide ini sudah habis.');
  var st = aiSettings_(), c = ideaContext_(t), rv = idea.reviews[idea.reviews.length - 1];
  var sys = (t.ideaKind === 'new' ? ideaNewSys_(t.ideaSite || idea.form.site) : t.ideaKind === 'opt' ? 'Anda SEO editor senior untuk blog linovhr.com. Jangan mengarang angka ranking atau volume.' : t.ideaKind === 'case' ? 'Anda editor senior studi kasus pelanggan untuk blog linovhr.com (software HRIS & payroll Indonesia). Jangan mengarang angka atau fakta klien.' : ideaSystem_(c.ind)) +
    '\n\nSekarang Anda berdiskusi dengan ADMIN, yaitu lead konten yang menilai ide writer (bukan penulis ide). Admin bisa menyanggah penilaian Anda, memberi data pembanding, atau bertanya. ' +
    'Tanggapi dengan jujur: bila sanggahan atau datanya masuk akal, akui dan jelaskan apa yang berubah pada penilaian Anda; bila tidak, pertahankan pendapat Anda dengan alasan yang jelas. Jangan sekadar setuju agar menyenangkan. ' +
    IDEA_WEB_RULES + IDEA_SOLVE_RULES +
    'Gunakan bahasa Indonesia yang lugas tanpa basa-basi, sapaan "Anda", maksimal 300 kata, tanpa em dash. Tutup dengan satu kalimat sikap yang jelas: layak disetujui, perlu revisi (sebutkan revisinya), atau sebaiknya ditolak.';
  var user = 'INDUSTRI: ' + c.ind + '\n\nUSULAN IDE WRITER\n' + ideaText_(t, idea.form) +
    '\n\nREVIEW TERAKHIR ANDA: ' + rv.verdict + ': ' + rv.summary + '\n' + rv.points.map(function (p) { return '- ' + p.label + ' (' + p.status + '): ' + p.note; }).join('\n') +
    '\n\nRIWAYAT DISKUSI\n' + ideaHistory_(idea) +
    docLibrary_(c.ind) +
    '\n\nPESAN BARU ADMIN: ' + text;
  var r = aiCallWeb_(st.models.idea || st.models.brief, sys, user, 3500, st, 'idea');
  var reply = String(r.text || '').trim();
  if (!reply) throw aiUnreadable_(r);
  var now = new Date().toISOString();
  idea.chat.push({ role: 'user', admin: true, by: me.username, byName: me.name || me.username, text: text, at: now });
  idea.chat.push({ role: 'ai', text: reply.slice(0, 4000), at: now, model: r.model, toAdmin: true, sources: r.sources, web: { fetched: r.fetched, searched: r.searched } });
  return ideaPut_(me, t, idea, 'ask');
}
// ---------- Dokumen tim (koleksi docs/): unggah ke Google Drive, isi otomatis & tanya Claude ----------
var DOC_CATS = ['Regulasi', 'Data & riset', 'Panduan tim', 'Template', 'Brand & aset', 'Data klien'];
var DOC_INDUSTRIES = ['Startup', 'Teknologi', 'Jasa Profesional', 'Keuangan', 'Perhotelan', 'F&B', 'Ritel', 'Kesehatan', 'Logistik', 'Manufaktur',
  'Konstruksi', 'Sektor Riil', 'Pertanian', 'Perkebunan', 'Pertambangan', 'Minyak & Gas', 'Outsourcing'];
var DOC_MAX_BYTES = 10 * 1024 * 1024;
/** Jalankan sekali dari editor Apps Script (pilih fungsi ini lalu Run) untuk memberi izin Google Drive. */
function izinkanDrive() { var f = docFolder_(); Logger.log('Folder dokumen siap: ' + f.getName() + ' ' + f.getUrl()); }
function docFolder_() {
  var props = PropertiesService.getScriptProperties(), id = props.getProperty('DOCS_FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* folder dihapus: buat lagi */ } }
  var f = DriveApp.createFolder('Project Tracker · Dokumen tim');
  props.setProperty('DOCS_FOLDER_ID', f.getId());
  return f;
}
function docGetFs_(me, id) {
  var d = fsGet_('docs/' + String(id || ''));
  if (!d || (me.role !== 'admin' && d.visibility === 'admin')) throw new Error('Dokumen tidak ditemukan. Muat ulang data.');
  return d;
}
function docUpload_(me, b) {
  var name = String(b.name || '').trim().slice(0, 200), data = String(b.data || '');
  if (!name || !data) throw new Error('Pilih file dulu.');
  var bytes = Utilities.base64Decode(data);
  if (bytes.length > DOC_MAX_BYTES) throw new Error('Ukuran file maksimal 10 MB. Untuk file lebih besar, simpan di Google Drive lalu tambahkan sebagai tautan.');
  var file = docFolder_().createFile(Utilities.newBlob(bytes, String(b.mime || 'application/octet-stream'), name));
  file.setDescription('Diunggah ' + (me.name || me.username) + ' lewat Project Tracker');
  if (b.visibility !== 'admin' || me.role !== 'admin') {
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
    catch (e) { try { file.setSharing(DriveApp.Access.DOMAIN_WITH_LINK, DriveApp.Permission.VIEW); } catch (e2) { Logger.log('Berbagi file gagal: ' + e2); } }
  }
  log_(me, 'doc-upload', file.getId(), name);
  return { fileId: file.getId(), url: file.getUrl(), name: name, mime: file.getMimeType(), size: bytes.length };
}
function docTrash_(me, b) {
  var d = docGetFs_(me, b.id);
  if (me.role !== 'admin' && d.createdBy !== me.username) throw new Error('Hanya penambah dokumen atau admin yang bisa menghapus.');
  if (d.fileId) { try { DriveApp.getFileById(d.fileId).setTrashed(true); } catch (e) { Logger.log('File Drive tidak bisa dibuang: ' + e); } }
  log_(me, 'doc-trash', b.id, d.fileId || '');
  return { ok: true };
}
/** Isi bahan untuk Claude: PDF/gambar dari Drive dikirim sebagai dokumen; tautan dibuka Claude dengan web_fetch. */
function docContent_(fileId, url, text) {
  if (fileId) {
    var blob = DriveApp.getFileById(fileId).getBlob(), mime = blob.getContentType();
    if (blob.getBytes().length > DOC_MAX_BYTES) throw new Error('File terlalu besar untuk dibaca Claude.');
    var data = Utilities.base64Encode(blob.getBytes());
    if (mime === 'application/pdf') return [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: data } }, { type: 'text', text: text }];
    if (/^image\/(png|jpe?g|gif|webp)$/.test(mime)) return [{ type: 'image', source: { type: 'base64', media_type: mime.replace('jpg', 'jpeg'), data: data } }, { type: 'text', text: text }];
    if (/^text\//.test(mime)) return 'ISI FILE:\n' + blob.getDataAsString().slice(0, 60000) + '\n\n' + text;
    throw new Error('Claude baru bisa membaca file PDF, gambar, atau teks. Isi ringkasannya secara manual.');
  }
  return (url ? 'TAUTAN DOKUMEN (buka dengan web_fetch): ' + url + '\n\n' : '') + text;
}
var DOC_ANALYZE_SYS = 'Anda pustakawan riset untuk tim konten LinovHR (software HRIS & payroll Indonesia). Tugas Anda membaca satu dokumen lalu menyiapkan kartu katalognya. ' +
  'Bila diberi tautan, BUKA dengan web_fetch dulu. Jangan mengarang isi: tulis hanya yang benar-benar ada di dokumen. Bila dokumen tidak bisa dibuka, isi summary dengan penjelasan singkat itu dan biarkan kolom lain kosong. ' +
  'Jawab HANYA satu objek JSON tanpa teks lain: {"title": judul resmi dokumen, "category": salah satu dari ' + JSON.stringify(DOC_CATS) +
  ', "industry": salah satu dari ' + JSON.stringify(DOC_INDUSTRIES) + ' atau "" bila berlaku umum, "tags": maks 5 kata kunci pendek, ' +
  '"summary": 3 sampai 6 poin penting, tiap poin diawali "- " dan dipisah baris baru, sebut nomor pasal/tabel/halaman dan angkanya bila ada, ' +
  '"quote": satu kutipan persis dari dokumen yang paling sering berguna untuk artikel (boleh ""), "effective": tanggal terbit/berlaku bila ada (boleh "")}. Bahasa Indonesia, tanpa em dash.';
function docAnalyze_(me, b) {
  var ctx = String(b.context || '').trim().slice(0, 3000);
  var ask = 'Siapkan kartu katalog untuk dokumen ini.' + (b.name ? ' Nama file: ' + b.name : '') +
    (ctx ? '\n\nDokumen ini ditemukan saat diskusi ide artikel di bawah. Isi "summary" dengan poin penting dari dokumen yang relevan untuk ide ini (angka, tahun, pasal), ' +
      'lalu satu poin terakhir yang diawali "Dipakai untuk:" berisi cara dokumen ini mendukung ide tersebut. Jangan menulis angka yang tidak ada di dokumen.\n' + ctx : '');
  var st = aiSettings_(), user = docContent_(b.fileId, b.url, ask);
  var r = aiCallWeb_(st.models.idea || st.models.brief, DOC_ANALYZE_SYS, user, 2500, st, 'docs');
  var j = aiJson_(r.text);
  if (!j) throw aiUnreadable_(r);
  var tags = (Array.isArray(j.tags) ? j.tags : []).map(function (x) { return String(x).slice(0, 30); }).filter(String).slice(0, 5);
  return { suggest: { title: String(j.title || '').slice(0, 200), category: DOC_CATS.indexOf(j.category) >= 0 ? j.category : '',
    industry: DOC_INDUSTRIES.indexOf(j.industry) >= 0 ? j.industry : '', tags: tags, summary: String(j.summary || '').slice(0, 4000),
    quote: String(j.quote || '').slice(0, 1000), effective: String(j.effective || '').slice(0, 60) }, sources: r.sources };
}
function docAsk_(me, b) {
  var d = docGetFs_(me, b.id), q = String(b.question || '').trim().slice(0, 1500);
  if (q.length < 3) throw new Error('Tulis pertanyaan dulu.');
  var st = aiSettings_();
  var sys = 'Anda rekan riset tim konten LinovHR. Jawab pertanyaan tentang SATU dokumen tim. Baca dokumennya (buka tautan dengan web_fetch bila ada). ' +
    'Jawab hanya berdasarkan isi dokumen; bila jawabannya tidak ada di dokumen, katakan terus terang lalu sarankan sumber resmi atau jurnal yang mungkin memuatnya. ' +
    IDEA_WEB_RULES + 'FORMAT: teks biasa dengan bagian berlabel "Jawaban:", "Kutipan:" (opsional, kutip persis dan sebut pasal/halaman), "Catatan:" (opsional). Poin "- " maksimal 2 kalimat. Maksimal 250 kata, tanpa em dash, tanpa # atau **.';
  var info = 'DOKUMEN: ' + d.title + '\nKategori: ' + d.category + (d.industry ? '\nIndustri: ' + d.industry : '') + '\nRingkasan tim:\n' + (d.summary || '-') + '\n\nPERTANYAAN: ' + q;
  var user;
  try { user = docContent_(d.fileId, d.url, info); } catch (e) { user = info + '\n(Catatan: file tidak bisa dibaca langsung: ' + e.message + ')'; }
  var r = aiCallWeb_(st.models.idea || st.models.brief, sys, user, 2500, st, 'docs');
  if (!String(r.text || '').trim()) throw aiUnreadable_(r);
  log_(me, 'doc-ask', b.id, q.slice(0, 80));
  return { answer: String(r.text).slice(0, 4000), sources: r.sources };
}
/** Dokumen terverifikasi tim yang relevan, untuk dibaca Claude sebelum mencari di web. */
function docLibrary_(ind) {
  var list = [];
  try { list = fsList_('docs'); } catch (e) { return ''; }
  list = list.filter(function (d) { return d.visibility !== 'admin' && d.verified && (!d.industry || d.industry === ind) && d.category !== 'Brand & aset'; })
    .sort(function (a, b) { return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')); }).slice(0, 10);
  if (!list.length) return '';
  return '\n\nDOKUMEN TIM YANG SUDAH DIVERIFIKASI ADMIN (pakai ini lebih dulu sebelum mencari di web; sebut judulnya bila dipakai):\n' +
    list.map(function (d) { return '- [' + d.category + '] ' + d.title + (d.url ? ' (' + d.url + ')' : '') + ': ' + String(d.summary || '').replace(/\s+/g, ' ').slice(0, 400); }).join('\n');
}
// ---------- Bank Ide: brainstorming topik tanpa task (koleksi ideas/) ----------
// Status: Draft → Diajukan → Disetujui / Revisi / Ditolak → Dipakai (jadi task). Review & diskusi Claude memakai fungsi tahap ide yang sama.
var BANK_KIND_OUT = { tl: 'Artikel TL industri', 'case': 'Studi kasus', opt: 'Optimasi artikel', 'new': 'Artikel biasa' };
/** Jenis output task dari ide Bank Ide (Artikel baru untuk lawencon.com = Artikel Lawencon). */
function bankOutKind_(d) { return d.kind === 'new' && d.idea && d.idea.form && d.idea.form.site === 'lawencon' ? 'Artikel Lawencon' : BANK_KIND_OUT[d.kind]; }
var BANK_EDITABLE = ['Draft', 'Revisi'];
function bankTitle_(f) { f = f || {}; return String(f.title || f.client || f.url || f.problem || f.before || '').trim().slice(0, 200); }
function bankOut_(d) { var o = {}; Object.keys(d || {}).forEach(function (k) { if (k !== '_id' && k !== '_doc') o[k] = d[k]; }); o.id = d._id || d.id; return o; }
function bankGet_(id) { var d = fsGet_('ideas/' + String(id || '')); if (!d) throw new Error('Ide tidak ditemukan. Muat ulang halaman.'); return d; }
/** Ide di Bank Ide sebagai "task semu" agar fungsi review/diskusi tahap ide bisa dipakai ulang. */
function bankLoad_(me, id) {
  var d = bankGet_(id);
  if (me.role !== 'admin' && d.author !== me.username) throw new Error('Hanya pengusul ide dan admin yang bisa mengubah ide ini.');
  if (!BANK_KIND_OUT[d.kind]) throw new Error('Jenis ide tidak dikenal');
  return { id: d._id, _bank: true, _doc: d, status: d.status || 'Draft', outKind: bankOutKind_(d), ideaKind: d.kind, industry: d.industry || '', idea: d.idea || {}, stage: 1, type: 'Artikel' };
}
function ideaTarget_(me, b) { return b.ideaId ? bankLoad_(me, b.ideaId) : ideaLoad_(me, b.taskId); }
function bankList_() { return { ideas: fsList_('ideas').map(bankOut_) }; }
function bankSave_(me, b) {
  var d = b.item || {}, kind = String(d.kind || ''), now = new Date().toISOString();
  if (!BANK_KIND_OUT[kind]) throw new Error('Pilih jenis ide: Artikel TL industri, Artikel baru, Studi kasus, atau Optimasi artikel.');
  var ind = kind === 'opt' ? '' : String(d.industry || '').trim().slice(0, 60);
  if ((kind === 'tl' || kind === 'case') && !ind) throw new Error('Pilih industri untuk ide ini.');
  if (!d.id) {
    var id = 'I' + newId_().slice(1);
    var doc = { kind: kind, industry: ind, author: me.username, authorName: me.name || me.username, status: 'Draft',
      idea: { form: ideaClean_(d.form, kind), reviews: [], chat: [] }, createdAt: now, updatedAt: now, period: String(d.period || '').slice(0, 20) };
    doc.title = bankTitle_(doc.idea.form);
    fsSet_('ideas/' + id, doc); log_(me, 'bank-new', id, kind + ' ' + ind);
    doc._id = id; return { item: bankOut_(doc) };
  }
  var t = bankLoad_(me, d.id), idea = ideaObj_(t); ideaOpen_(t, idea);
  if (kind !== t.ideaKind && idea.reviews.length) throw new Error('Jenis ide tidak bisa diganti setelah direview Claude. Buat ide baru.');
  idea.form = ideaClean_(d.form || idea.form, kind);
  var upd = { kind: kind, industry: ind, idea: idea, title: bankTitle_(idea.form), updatedAt: now };
  fsMerge_('ideas/' + t.id, upd); log_(me, 'bank-save', t.id, '');
  return { item: bankOut_(Object.assign({}, t._doc, upd)) };
}
function bankSubmit_(me, b) {
  var t = bankLoad_(me, b.ideaId), idea = ideaObj_(t); ideaOpen_(t, idea);
  if (b.form) idea.form = ideaClean_(b.form, t.ideaKind);
  if (!idea.reviews.length) throw new Error('Diskusikan ide dengan AI dulu sebelum diajukan.');
  var upd = { idea: idea, title: bankTitle_(idea.form), status: 'Diajukan', submittedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  fsMerge_('ideas/' + t.id, upd); log_(me, 'bank-submit', t.id, '');
  return { item: bankOut_(Object.assign({}, t._doc, upd)) };
}
/** Admin: setujui / minta revisi / tolak, atau tarik kembali ke Draft (pengusul, sebelum diputuskan). */
function bankDecide_(me, b) {
  var d = bankGet_(b.ideaId), act = String(b.decision || ''), note = String(b.note || '').trim().slice(0, 4000), now = new Date().toISOString();
  var next = { approve: 'Disetujui', revise: 'Revisi', reject: 'Ditolak', withdraw: 'Draft' }[act];
  if (!next) throw new Error('Keputusan tidak dikenal');
  if (act === 'withdraw') {
    if (d.author !== me.username && me.role !== 'admin') throw new Error('Hanya pengusul yang bisa menarik ide.');
    if (d.status !== 'Diajukan') throw new Error('Hanya ide yang sedang diajukan yang bisa ditarik kembali.');
  } else {
    if (me.role !== 'admin') throw new Error('Hanya admin yang bisa memutuskan ide.');
    if (d.status === 'Dipakai') throw new Error('Ide ini sudah dijadikan task.');
    if ((act === 'revise' || act === 'reject') && note.length < 5) throw new Error('Tulis catatan untuk pengusul (minimal 5 karakter).');
  }
  var upd = { status: next, updatedAt: now };
  if (act !== 'withdraw') upd.decision = { status: next, by: me.username, byName: me.name || me.username, at: now, note: note };
  fsMerge_('ideas/' + d._id, upd); log_(me, 'bank-' + act, d._id, note);
  return { item: bankOut_(Object.assign({}, d, upd)) };
}
function bankDelete_(me, b) {
  var d = bankGet_(b.ideaId);
  if (me.role !== 'admin' && !(d.author === me.username && BANK_EDITABLE.indexOf(d.status) >= 0)) throw new Error('Hanya draf milik Anda yang bisa dihapus.');
  fsCommit_([{ path: 'ideas/' + d._id, del: true }]); log_(me, 'bank-delete', d._id, '');
  return { removed: d._id };
}
/** Ide yang disetujui dipakai untuk task: oleh admin (saat membuat task dari Bank Ide), atau oleh writer pemilik ide
 *  dari tahap ide di task-nya sendiri. Ide masuk ke task sebagai ide final. */
function bankUse_(me, b) {
  var d = bankGet_(b.ideaId), t = fsGet_('tasks/' + String(b.taskId || ''));
  if (!t) throw new Error('Task tidak ditemukan');
  if (me.role !== 'admin') {
    if (d.author !== me.username) throw new Error('Hanya ide milik Anda sendiri yang bisa dipakai.');
    if (!PTLogic.isOn(t, me.username)) throw new Error('Task ini bukan task Anda.');
    if (d.status !== 'Disetujui') throw new Error('Hanya ide yang sudah disetujui admin yang bisa dipakai.');
    var ti = t.idea || {};
    if (ti.final || ti.skipped) throw new Error('Ide task ini sudah final.');
    if (Number(t.stage || 1) >= 3) throw new Error('Brief sudah diajukan, jadi ide tidak bisa diganti.');
    if (IDEA_KIND_OF[t.outKind] !== d.kind) throw new Error('Jenis ide tidak sama dengan jenis task.');
    if (d.kind === 'new' && ((d.idea && d.idea.form && d.idea.form.site) === 'lawencon') !== (t.outKind === 'Artikel Lawencon')) throw new Error('Situs ide (linovhr.com / lawencon.com) tidak sama dengan jenis task.');
  }
  if (d.status === 'Dipakai' && d.taskId && d.taskId !== t._id) throw new Error('Ide ini sudah dipakai di task lain.');
  var now = new Date().toISOString(), i = d.idea || {};
  fsMerge_('tasks/' + t._id, { idea: { form: i.form || {}, reviews: i.reviews || [], chat: i.chat || [], final: true, finalAt: now, finalBy: me.username, skipped: false, skippedBy: '', fromBank: d._id } });
  var upd = { status: 'Dipakai', taskId: t._id, usedAt: now, updatedAt: now };
  fsMerge_('ideas/' + d._id, upd); log_(me, 'bank-use', d._id, t._id);
  return { item: bankOut_(Object.assign({}, d, upd)) };
}
/** Ide yang difinalkan di dalam task ikut disimpan ke Bank Ide (status Dipakai), supaya semua ide tim ada di satu tempat. */
function bankMirror_(me, t, idea) {
  var now = new Date().toISOString(), id = idea.fromBank, old = id ? fsGet_('ideas/' + id) : null;
  if (t.ideaKind === 'new') idea.form.site = t.outKind === 'Artikel Lawencon' ? 'lawencon' : 'linovhr';
  var doc = { kind: t.ideaKind, industry: t.ideaKind === 'opt' ? '' : String(t.industry || '').slice(0, 60), status: 'Dipakai', taskId: t.id,
    idea: { form: idea.form, reviews: idea.reviews, chat: idea.chat }, title: bankTitle_(idea.form), usedAt: now, updatedAt: now };
  if (old) { if (old.taskId && old.taskId !== t.id) old = null; }
  if (!old) {
    id = 'I' + newId_().slice(1);
    Object.assign(doc, { author: t.owner || me.username, authorName: t.ownerName || t.owner || me.name || me.username, createdAt: now, submittedAt: now, period: '', fromTask: true });
    fsSet_('ideas/' + id, doc);
  } else fsMerge_('ideas/' + id, doc);
  doc._id = id; log_(me, 'bank-mirror', id, t.id);
  return bankOut_(Object.assign({}, old || {}, doc));
}
function ideaFinal_(me, b) {
  var t = ideaLoad_(me, b.taskId), idea = ideaObj_(t);
  if (b.undo) {
    if (me.role !== 'admin') throw new Error('Hanya admin yang bisa membuka lagi ide.');
    if (Number(t.stage || 1) >= 3) throw new Error('Brief sudah diajukan, jadi ide tidak bisa dibuka lagi.');
    idea.final = false; idea.skipped = false; idea.finalAt = ''; idea.finalBy = '';
    return ideaPut_(me, t, idea, 'reopen');
  }
  ideaOpen_(t, idea);
  if (b.form) idea.form = ideaClean_(b.form, t.ideaKind);
  if (!idea.reviews.length) throw new Error('Diskusikan ide dengan AI dulu sebelum difinalkan.');
  idea.final = true; idea.finalAt = new Date().toISOString(); idea.finalBy = me.username;
  var item = null;
  try { item = bankMirror_(me, t, idea); idea.fromBank = item.id; } catch (e) { console.warn('Ide tidak tersalin ke Bank Ide: ' + e); }
  var r = ideaPut_(me, t, idea, 'final'); if (item) r.item = item;
  return r;
}
function ideaSkip_(me, b) {
  if (me.role !== 'admin') throw new Error('Hanya admin yang bisa melewati tahap ide.');
  var t = ideaLoad_(me, b.taskId), idea = ideaObj_(t);
  idea.skipped = true; idea.skippedBy = me.username;
  return ideaPut_(me, t, idea, 'skip');
}

/** Cek dengan AI: 1× per tahap (admin bisa mengizinkan cek ulang). */
function aiCheck_(me, taskId, stage) {
  if (!AI_RUBRIC[stage]) throw new Error('Tahap tidak dikenal');
  var t = aiLoadTask_(me, taskId), prev = t[AI_FIELD[stage]];
  if (prev && prev.score !== undefined && !prev.allowRecheck) throw new Error('Tahap ini sudah diperiksa. Pakai "Cek perbaikan", atau minta admin mengizinkan cek ulang.');
  var st = aiSettings_(), ctx = aiContext_(stage, t), m = stage === 'brief' ? ctx.brief : aiModelFor_(stage, t, ctx);
  if (stage !== 'brief' && m.words < 150) throw new Error('Isi ' + (stage === 'draft' ? 'draft' : 'halaman') + ' terlalu sedikit untuk dinilai (' + m.words + ' kata).');
  var auto = aiAuto_(stage, m, ctx), R = AI_RUBRIC[stage];
  var r = aiCall_(st.models[stage], aiSystem_(stage, st), aiUser_(stage, m, ctx, auto), stage === 'brief' ? 6000 : 10000, st, stage, aiCheckSchema_(stage));
  if (!r.json || !r.json.criteria) throw aiUnreadable_(r);
  var crit = R.crit.map(function (c) {
    var a = c[3] === 'auto' ? { score: auto.scores[c[0]], note: auto.notes[c[0]] } : (r.json.criteria[c[0]] || {});
    var s = Math.max(0, Math.min(c[2], Math.round(Number(a.score) || 0)));
    return { key: c[0], name: c[1], max: c[2], mode: c[3], score: s, note: String(a.note || auto.notes[c[0]] || '').slice(0, 200) };
  });
  var score = crit.reduce(function (x, c) { return x + c.score; }, 0);
  var mustFail = (r.json.mustFail || []).filter(function (k) { return R.must.indexOf(k) >= 0; });
  if (stage === 'live') {
    mustFail = mustFail.filter(function (k) { return ['oneH1', 'links', 'meta'].indexOf(k) < 0; });   // dihitung aplikasi dari HTML, bukan dinilai AI
    if (auto.scores.oneH1 < 5) mustFail.push('oneH1');
    if ((ctx.broken || []).length || (ctx.linkMiss || []).length) mustFail.push('links');
    if (auto.scores.meta < 6) mustFail.push('meta');
  }
  mustFail = mustFail.filter(function (k, i) { return mustFail.indexOf(k) === i; });
  var PR = { wajib: 0, sebaiknya: 1, opsional: 2 };
  var sug = (r.json.suggestions || []).slice(0, AI_MAX_SUG).map(function (x) { var p = String(x.prio || '').toLowerCase(); x.prio = PR[p] === undefined ? 'sebaiknya' : p; return x; })
    .sort(function (a, b) { return PR[a.prio] - PR[b.prio]; }).map(function (x, i) {
    return { id: 's' + (i + 1), prio: x.prio, loc: String(x.loc || '').slice(0, 120), quote: String(x.quote || '').slice(0, 160), text: String(x.text || '').slice(0, 500),
      check: aiCleanCheck_(x.check), status: 'open', why: '' };
  });
  var review = { stage: stage, score: score, pass: score >= aiPass_(stage, st) && !mustFail.length, passMark: aiPass_(stage, st), mustFail: mustFail,
    summary: String(r.json.summary || '').slice(0, 500), criteria: crit, suggestions: sug,
    coverage: (r.json.coverage || []).slice(0, 25).map(function (c) { return { part: String(c.part || '').slice(0, 120), status: ['lengkap', 'sebagian', 'tidak ada', 'menyimpang'].indexOf(c.status) >= 0 ? c.status : 'sebagian', note: String(c.note || '').slice(0, 220) }; }), model: r.model, cost: Math.round(r.cost * 1e5) / 1e5,
    at: new Date().toISOString(), by: me.username, checks: Number(prev && prev.checks || 0) + 1, allowRecheck: false, fixAt: '', fixed: 0,
    source: stage === 'draft' ? m.docUrl : stage === 'live' ? m.url : '' };
  var patch = {}; patch[AI_FIELD[stage]] = review;
  fsMerge_('tasks/' + t.id, patch);
  log_(me, 'ai-check', t.id, stage + ' ' + score);
  return { review: review, field: AI_FIELD[stage] };
}
function aiCleanCheck_(c) {
  if (!c || typeof c !== 'object') return null;
  var type = String(c.type || ''), field = String(c.field || 'body');
  if (['contains', 'maxLen', 'minLen', 'link'].indexOf(type) < 0) return null;
  if (['h1', 'h2', 'h3', 'metaTitle', 'metaDesc', 'first150', 'body'].indexOf(field) < 0) field = 'body';
  var v = type === 'maxLen' || type === 'minLen' ? Number(c.value) || 0 : String(c.value || '').slice(0, 200);
  if (!v) return null;
  return { type: type, field: field, value: v };
}
function aiFieldText_(m, field) {
  if (field === 'h1') return (m.h1 || []).join(' | ');
  if (field === 'h2') return (m.h2 || []).join(' | ');
  if (field === 'h3') return (m.h3 || []).join(' | ');
  if (field === 'metaTitle') return m.metaTitle || (m.data && m.data.metaTitle) || '';
  if (field === 'metaDesc') return m.metaDesc || (m.data && m.data.metaDesc) || '';
  if (field === 'first150') return String(m.text || '').split(/\s+/).slice(0, 150).join(' ');
  return m.text || '';
}
/** Kemiripan dua teks pendek (0–1) berbasis jarak edit, setelah dinormalkan & tanda baca diabaikan. */
function aiRatio_(a, b) {
  var clean = function (x) { return aiNorm_(x).replace(/[^a-z0-9à-ÿ ]+/g, ' ').replace(/\s+/g, ' ').trim(); };
  a = clean(a); b = clean(b);
  if (!a || !b) return 0; if (a === b) return 1;
  var prev = [], cur, i, j;
  for (j = 0; j <= b.length; j++) prev[j] = j;
  for (i = 1; i <= a.length; i++) {
    cur = [i];
    for (j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length);
}
var AI_HEAD_TOLERANCE = 0.9;   // heading dianggap sesuai bila ≥ 90% mirip (mis. "Strategi" vs "Strateginya")
function aiEvalCheck_(c, m) {
  var s = aiFieldText_(m, c.field);
  if (c.type === 'contains' && /^h[123]$/.test(c.field)) {
    return aiHas_(s, c.value) || (m[c.field] || []).some(function (h) { return aiRatio_(h, c.value) >= AI_HEAD_TOLERANCE; });
  }
  if (c.type === 'contains') return aiHas_(s, c.value);
  if (c.type === 'maxLen') return fv_(s).length > 0 && fv_(s).length <= c.value;
  if (c.type === 'minLen') return fv_(s).length >= c.value;
  if (c.type === 'link') { var p = aiLinkPath_(c.value); return (m.links || []).some(function (l) { return aiLinkPath_(l.url) === p || aiHas_(l.url, c.value); }); }
  return false;
}
/** Bagian isi baru yang paling cocok dengan lokasi/kutipan saran. */
function aiExcerpt_(m, sug) {
  var words = aiLow_(sug.loc + ' ' + sug.quote).split(/[^a-z0-9à-ÿ]+/).filter(function (w) { return w.length > 3; });
  var best = null, bestN = -1;
  (m.sections || []).forEach(function (s) {
    var h = aiLow_(s.heading + ' ' + s.text.slice(0, 400)), n = words.filter(function (w) { return h.indexOf(w) >= 0; }).length;
    if (n > bestN) { bestN = n; best = s; }
  });
  if (!best) return aiTrim_(m.text, 2500);
  return aiTrim_((best.heading ? best.heading + '\n' : '') + best.text, 2500);
}
/** Cek perbaikan: verifikasi setiap saran pada versi terbaru (mesin dulu, sisanya Haiku dengan potongan bagian terkait). */
function aiFix_(me, taskId, stage) {
  var t = aiLoadTask_(me, taskId), rv = t[AI_FIELD[stage]];
  if (!rv || !rv.suggestions) throw new Error('Tahap ini belum diperiksa Claude.');
  var st = aiSettings_(), ctx = aiContext_(stage, t), m = stage === 'brief' ? ctx.brief : aiModelFor_(stage, t, ctx), ask = [];
  rv.suggestions.forEach(function (s) {
    if (s.status === 'na') return;
    if (s.check) { var ok = aiEvalCheck_(s.check, m); s.status = ok ? 'ok' : 'no'; s.why = ok ? 'Terverifikasi otomatis.' : 'Belum terpenuhi: ' + (s.check.type === 'link' ? 'link ' + s.check.value + ' belum ada' : s.check.type === 'contains' ? '"' + s.check.value + '" belum ada di ' + s.check.field : 'panjang ' + s.check.field + ' belum sesuai'); return; }
    ask.push(s);
  });
  if (ask.length) {
    var user = ask.map(function (s) { return '### ' + s.id + '\nLokasi: ' + s.loc + '\nKutipan lama: ' + (s.quote || '-') + '\nSaran: ' + s.text + '\nBagian terbaru:\n' + aiExcerpt_(m, s); }).join('\n\n');
    var sys = 'Anda memeriksa apakah penulis sudah menjalankan saran perbaikan pada ' + AI_STAGE_NAME[stage].toLowerCase() + ' artikel blog LinovHR. Untuk setiap saran, bandingkan dengan bagian terbaru. Status: "ok" (sudah diperbaiki), "part" (sebagian), "no" (belum). Alasan ≤ 20 kata, bahasa Indonesia. Jawab HANYA JSON: {"results":[{"id":"s1","status":"ok","why":""}]}';
    var r = aiCall_(st.models.fix, sys, user, 2500, st, 'fix', AI_FIX_SCHEMA);
    var res = (r.json && r.json.results) || [];
    ask.forEach(function (s) { var x = res.filter(function (y) { return y.id === s.id; })[0]; if (x && /^(ok|part|no)$/.test(x.status)) { s.status = x.status; s.why = String(x.why || '').slice(0, 200); } });
    rv.fixCost = Math.round((Number(rv.fixCost || 0) + r.cost) * 1e5) / 1e5;
  }
  rv.fixAt = new Date().toISOString();
  rv.fixed = rv.suggestions.filter(function (s) { return s.status === 'ok' || s.status === 'na'; }).length;
  var patch = {}; patch[AI_FIELD[stage]] = rv;
  fsMerge_('tasks/' + t.id, patch);
  return { review: rv, field: AI_FIELD[stage] };
}
function aiMark_(me, taskId, stage, sid, reason, undo) {
  var t = aiLoadTask_(me, taskId), rv = t[AI_FIELD[stage]];
  if (!rv) throw new Error('Tahap ini belum diperiksa Claude.');
  var s = (rv.suggestions || []).filter(function (x) { return x.id === sid; })[0]; if (!s) throw new Error('Saran tidak ditemukan');
  if (undo) { s.status = 'open'; s.why = ''; }
  else { if (fv_(reason).length < 5) throw new Error('Tulis alasan singkat kenapa saran ini tidak relevan.'); s.status = 'na'; s.why = 'Ditandai tidak relevan oleh ' + (me.name || me.username) + ': "' + fv_(reason).slice(0, 200) + '"'; }
  rv.fixed = rv.suggestions.filter(function (x) { return x.status === 'ok' || x.status === 'na'; }).length;
  var patch = {}; patch[AI_FIELD[stage]] = rv; fsMerge_('tasks/' + t.id, patch);
  return { review: rv, field: AI_FIELD[stage] };
}
function aiAllow_(me, taskId, stage) {
  if (me.role !== 'admin') throw new Error('Hanya admin');
  var t = fsGet_('tasks/' + taskId), rv = t && t[AI_FIELD[stage]]; if (!rv) throw new Error('Tahap ini belum diperiksa');
  rv.allowRecheck = true; var patch = {}; patch[AI_FIELD[stage]] = rv; fsMerge_('tasks/' + taskId, patch);
  return { review: rv, field: AI_FIELD[stage] };
}
function aiStatus_(me) {
  var st = aiSettings_(), u = aiUsage_();
  return { keySet: !!PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY'), settings: st, usage: { cost: Number(u.cost || 0), count: Number(u.count || 0), byKind: u.byKind || {}, month: aiMonth_() },
    pass: { brief: aiPass_('brief', st), draft: aiPass_('draft', st), live: aiPass_('live', st) } };
}
function aiSaveSettings_(me, s) {
  if (me.role !== 'admin') throw new Error('Hanya admin');
  var cur = fsGet_('settings/ai') || {}, out = {};
  if (s.gate !== undefined) out.gate = !!s.gate;
  if (s.cap !== undefined) out.cap = Math.max(0, Math.min(100, Number(s.cap) || 0));
  if (s.models) { out.models = Object.assign({}, cur.models || {}); Object.keys(s.models).forEach(function (k) { if (/^claude-[\w.-]+$/.test(String(s.models[k]))) out.models[k] = s.models[k]; }); }
  if (s.pass) { out.pass = Object.assign({}, cur.pass || {}); Object.keys(s.pass).forEach(function (k) { if (AI_RUBRIC[k]) out.pass[k] = Math.max(0, Math.min(100, Number(s.pass[k]) || AI_RUBRIC[k].pass)); }); }
  fsMerge_('settings/ai', out);
  return aiStatus_(me);
}

// ===== LOGIKA BERSAMA (salinan otomatis web/js/logic.js — jangan diedit di sini) =====
/* Logika bersama: dipakai proses utama (notifikasi) dan tampilan (dashboard).
 * Semua tanggal ditafsirkan pada zona waktu lokal komputer pengguna. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PTLogic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  var DEFAULT_START = '09:00';
  var DEFAULT_END = '18:00';
  var OVERPERFORM_RATIO = 0.8; // selesai ≤ deadline dan memakai ≤ 80% durasi rencana
  var HOUR = 36e5;
  // KPI task Artikel: hanya jam kerja Senin–Jumat 09:00–18:00 WIB; toleransi terlambat 2 jam kerja
  var WORK = { startH: 9, endH: 18, tzOffsetMin: 7 * 60, days: [1, 2, 3, 4, 5] };
  var GRACE_MS = 2 * HOUR;
  var STAGES = ['', 'Ditugaskan', 'Menyusun brief', 'Review brief', 'Menulis artikel', 'Review artikel', 'Publish', 'Cek ulang dengan AI', 'Review cek AI', 'Selesai'];
  var REVIEW_STAGES = [3, 5, 8];
  var STAGE_STATUS = ['', 'Backlog', 'On-Progress', 'Review', 'On-Progress', 'Review', 'On-Progress', 'On-Progress', 'Review', 'Done'];

  function isArticle(t) { return String(t && t.type || '').toLowerCase() === 'artikel'; }
  function isRequest(t) { return String(t && t.type || '').toLowerCase() === 'request'; }
  /** Anggota pendukung task (selain penanggung jawab). KPI tetap dihitung untuk penanggung jawab (owner). */
  function members(t) { return t && Array.isArray(t.members) ? t.members.filter(function (u, i, a) { return u && u !== t.owner && a.indexOf(u) === i; }) : []; }
  /** Apakah username ini ikut mengerjakan task (penanggung jawab atau anggota pendukung)? */
  function isOn(t, u) { return !!(t && u) && (t.owner === u || members(t).indexOf(u) >= 0); }
  /** KPI request: waktu klarifikasi (pertanyaan penerima → jawaban/terima) dijeda dan menggeser deadline.
   *  Tepat waktu bila pengajuan terakhir ≤ deadline + jeda. Waktu respon = dibuat → terima/klarifikasi pertama. */
  function requestKpi(task, now) {
    now = now || new Date();
    var log = (Array.isArray(task.stageLog) ? task.stageLog : []).map(function (x) { return { e: x.e, t: stamp(x.t) }; })
      .filter(function (x) { return x.e && x.t; }).sort(function (a, b) { return a.t - b.t; });
    var created = null, pauseMs = 0, pausedAt = null, firstResp = null, lastSub = null, doneAt = null, revisions = 0, acceptedAt = null;
    log.forEach(function (x) {
      if (x.e === 'created') { created = x.t; pauseMs = 0; pausedAt = null; firstResp = null; acceptedAt = null; }
      else if (x.e === 'clar') { if (!firstResp) firstResp = x.t; if (!pausedAt) pausedAt = x.t; }
      else if (x.e === 'ans' || x.e === 'acc') {
        if (pausedAt) { pauseMs += x.t - pausedAt; pausedAt = null; }
        if (x.e === 'acc') { if (!firstResp) firstResp = x.t; acceptedAt = x.t; }
      } else if (x.e === 'sub') lastSub = x.t;
      else if (x.e === 'ret') revisions++;
      else if (x.e === 'done') doneAt = x.t;
    });
    var paused = !!pausedAt;
    if (pausedAt) pauseMs += Math.max(now - pausedAt, 0);
    var s = schedule(task), effEnd = s.end ? new Date(s.end.getTime() + pauseMs) : null;
    var done = isDone(task);
    var finish = done ? (lastSub || stamp(task.reviewAt) || doneAt || stamp(task.doneAt)) : null;
    return { created: created, acceptedAt: acceptedAt, responseMs: created && firstResp ? Math.max(firstResp - created, 0) : null,
      pauseMs: pauseMs, paused: paused, effEnd: effEnd, finishAt: finish, revisions: revisions, done: done,
      late: done ? !!(finish && effEnd && finish > effEnd) : !!(effEnd && now > effEnd && task.status !== 'Review' && !paused) };
  }
  function evaluateRequest(task, now) {
    var s = schedule(task), k = requestKpi(task, now);
    var r = { request: true, plannedStart: s.start, plannedEnd: k.effEnd, startedAt: k.acceptedAt, doneAt: stamp(task.doneAt), reviewAt: stamp(task.reviewAt),
      finishAt: k.finishAt, plannedMs: null, durationMs: k.acceptedAt && k.finishAt ? Math.max(k.finishAt - k.acceptedAt, 0) : null,
      slackMs: null, responseMs: k.responseMs, revisions: k.revisions, pauseMs: k.pauseMs, outcome: null };
    if (k.done) { r.slackMs = k.finishAt && k.effEnd ? k.effEnd - k.finishAt : null; r.outcome = k.finishAt && k.effEnd ? (k.late ? 'late' : 'ontime') : 'done-nodate'; }
    else if (task.status === 'Review') r.outcome = 'review';
    else if (k.late) { r.outcome = 'overdue'; r.slackMs = k.effEnd - (now || new Date()); }
    else r.outcome = 'open';
    return r;
  }
  /** Ringkasan KPI kategori Request (per orang penerima). */
  function requestSummary(tasks, range, now) {
    now = now || new Date();
    var from = range && range.from, to = range && range.to;
    var rows = tasks.filter(isRequest).map(function (t) { return { t: t, e: evaluateRequest(t, now) }; }).filter(function (x) {
      var ref = x.e.finishAt || x.e.plannedEnd || stamp(x.t.startDate);
      if (!from && !to) return true;
      if (!ref) return !from;
      return (!from || ref >= from) && (!to || ref <= to);
    });
    var done = rows.filter(function (x) { return isDone(x.t); });
    var judged = done.filter(function (x) { return x.e.outcome === 'ontime' || x.e.outcome === 'late'; });
    var resp = rows.filter(function (x) { return x.e.responseMs !== null; });
    return { rows: rows, total: rows.length, done: done.length,
      ontime: judged.filter(function (x) { return x.e.outcome === 'ontime'; }).length, late: judged.filter(function (x) { return x.e.outcome === 'late'; }).length,
      onTimeRate: judged.length ? judged.filter(function (x) { return x.e.outcome === 'ontime'; }).length / judged.length : null,
      avgResponseMs: resp.length ? resp.reduce(function (a, x) { return a + x.e.responseMs; }, 0) / resp.length : null,
      firstPassRate: done.length ? done.filter(function (x) { return !x.e.revisions; }).length / done.length : null,
      overdue: rows.filter(function (x) { return x.e.outcome === 'overdue'; }).length,
      waiting: rows.filter(function (x) { return !isDone(x.t) && x.e.outcome !== 'overdue'; }).length };
  }
  function stageOf(t) { var n = Number(t && t.stage); return n >= 1 && n <= 9 ? n : (isDone(t) ? 9 : 1); }

  /** Lama jam kerja (ms) di antara a dan b — hanya Senin–Jumat 09:00–18:00 WIB. */
  function workMs(a, b) {
    if (!a || !b || b <= a) return 0;
    var off = WORK.tzOffsetMin * 60000, DAY = 864e5;
    var A = a.getTime() + off, B = b.getTime() + off, total = 0;
    for (var d = Math.floor(A / DAY) * DAY; d < B; d += DAY) {
      if (WORK.days.indexOf(new Date(d).getUTCDay()) < 0) continue;
      var s = Math.max(A, d + WORK.startH * HOUR), e = Math.min(B, d + WORK.endH * HOUR);
      if (e > s) total += e - s;
    }
    return total;
  }

  /** Riwayat tahap: [{s: tahap, t: ISO}] diurutkan waktu. */
  function stageLog(t) {
    var log = t && t.stageLog;
    if (typeof log === 'string') { try { log = JSON.parse(log); } catch (e) { log = []; } }
    return (Array.isArray(log) ? log : []).map(function (x) { return { s: Number(x.s), t: stamp(x.t) }; })
      .filter(function (x) { return x.t; }).sort(function (a, b) { return a.t - b.t; });
  }

  /** KPI satu task Artikel: waktu murni = jam kerja (mulai → selesai/sekarang) − jam kerja selama review admin. */
  function articleKpi(task, now) {
    now = now || new Date();
    var s = schedule(task), log = stageLog(task);
    var assigned = log.length ? log[0].t : (stamp(task.startedAt) || s.start);
    var clockStart = assigned && s.start ? new Date(Math.max(assigned, s.start)) : (assigned || s.start);
    var doneAt = isDone(task) ? (stamp(task.doneAt) || (log.length && log[log.length - 1].s === 9 ? log[log.length - 1].t : null)) : null;
    var endAt = doneAt || now;
    var reviewMs = 0, perStage = {};
    log.forEach(function (x, i) {
      if (REVIEW_STAGES.indexOf(x.s) < 0) return;
      var a = clockStart && x.t < clockStart ? clockStart : x.t;
      var b = i + 1 < log.length ? log[i + 1].t : endAt;
      if (b > endAt) b = endAt;
      var w = workMs(a, b);
      reviewMs += w; perStage[x.s] = (perStage[x.s] || 0) + w;
    });
    var gross = clockStart ? workMs(clockStart, endAt) : null;
    var net = gross === null ? null : Math.max(gross - reviewMs, 0);
    var allowance = s.start && s.end ? workMs(s.start, s.end) : null;
    return { clockStart: clockStart, doneAt: doneAt, grossMs: gross, reviewMs: reviewMs, reviewByStage: perStage, netMs: net, allowanceMs: allowance,
      late: net !== null && allowance !== null && net > allowance + GRACE_MS };
  }

  function at(dateStr, timeStr) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
    var p = dateStr.split('-').map(Number);
    var t = String(timeStr || '').split(':').map(Number);
    var d = new Date(p[0], p[1] - 1, p[2], t[0] || 0, t[1] || 0, 0, 0);
    return isNaN(d) ? null : d;
  }

  function stamp(s) { if (!s) return null; var d = new Date(s); return isNaN(d) ? null : d; }

  function schedule(task) {
    var end = at(task.endDate, task.endTime || DEFAULT_END);
    if (end && task.leaveDays > 0) end = addWorkdays(end, task.leaveDays);   // deadline mundur sebanyak hari kerja cuti/izin yang disetujui
    return {
      start: at(task.startDate, task.startTime || DEFAULT_START),
      end: end
    };
  }
  function addWorkdays(d, n) {
    var x = new Date(d.getTime());
    while (n > 0) { x.setDate(x.getDate() + 1); var w = x.getDay(); if (w !== 0 && w !== 6) n--; }
    return x;
  }
  function ymd(d) { return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  /** Tandai task dengan jumlah hari kerja cuti/izin (disetujui) pemiliknya di antara tanggal mulai dan deadline. */
  function applyLeaves(tasks, leaves) {
    var by = {};
    (leaves || []).forEach(function (l) { if (l && l.username && l.from && l.to) (by[l.username] = by[l.username] || []).push(l); });
    (tasks || []).forEach(function (t) {
      var ls = by[t.owner], s = t.startDate || t.endDate, e = t.endDate || t.startDate;
      if (!ls || !/^\d{4}-\d{2}-\d{2}$/.test(String(s)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(e))) { if (t.leaveDays) delete t.leaveDays; return; }
      var d = at(s, '12:00'), end = at(e, '12:00'), n = 0, guard = 0;
      while (d && end && d <= end && guard++ < 400) {
        var w = d.getDay(), key = ymd(d);
        if (w !== 0 && w !== 6 && ls.some(function (l) { return l.from <= key && key <= l.to; })) n++;
        d.setDate(d.getDate() + 1);
      }
      if (n) t.leaveDays = n; else if (t.leaveDays) delete t.leaveDays;
    });
    return tasks;
  }

  function isDone(t) { return String(t.status).toLowerCase() === 'done'; }

  /** Ringkasan performa satu task. */
  function evaluate(task, now) {
    now = now || new Date();
    if (isArticle(task)) return evaluateArticle(task, now);
    if (isRequest(task)) return evaluateRequest(task, now);
    var s = schedule(task);
    var startedAt = stamp(task.startedAt);
    var doneAt = stamp(task.doneAt);
    var reviewAt = stamp(task.reviewAt);
    // waktu selesai = saat anggota mengajukan review (lama review admin tidak dihitung)
    var finishAt = doneAt && reviewAt && reviewAt <= doneAt ? reviewAt : doneAt;
    var actualStart = startedAt || s.start;
    var planned = s.start && s.end ? Math.max(s.end - s.start, 0) : null;
    var r = {
      plannedStart: s.start, plannedEnd: s.end, startedAt: startedAt, doneAt: doneAt, reviewAt: reviewAt, finishAt: finishAt,
      plannedMs: planned, durationMs: null, slackMs: null, outcome: null
    };
    if (isDone(task)) {
      if (finishAt && actualStart) r.durationMs = Math.max(finishAt - actualStart, 0);
      if (finishAt && s.end) {
        r.slackMs = s.end - finishAt; // positif = lebih cepat dari deadline
        if (finishAt > s.end) r.outcome = 'late';
        else if (planned && r.durationMs !== null && r.durationMs <= planned * OVERPERFORM_RATIO) r.outcome = 'over';
        else r.outcome = 'ontime';
      } else {
        r.outcome = 'done-nodate';
      }
    } else if (task.status === 'Review') {
      r.outcome = 'review';
    } else if (s.end && now > s.end && String(task.status) !== 'Recurring') {
      r.outcome = 'overdue';
      r.slackMs = s.end - now;
    } else {
      r.outcome = 'open';
    }
    return r;
  }

  function evaluateArticle(task, now) {
    var s = schedule(task), k = articleKpi(task, now);
    var r = {
      article: true, stage: stageOf(task), plannedStart: s.start, plannedEnd: s.end, startedAt: k.clockStart, doneAt: k.doneAt, reviewAt: stamp(task.reviewAt),
      finishAt: k.doneAt, plannedMs: k.allowanceMs, durationMs: null, slackMs: null, reviewMs: k.reviewMs, reviewByStage: k.reviewByStage,
      netSoFarMs: k.netMs, outcome: null
    };
    if (isDone(task)) {
      r.durationMs = k.netMs;
      if (k.netMs !== null && k.allowanceMs !== null) {
        r.slackMs = k.allowanceMs - k.netMs;
        r.outcome = k.late ? 'late' : (k.netMs <= k.allowanceMs * OVERPERFORM_RATIO ? 'over' : 'ontime');
      } else r.outcome = 'done-nodate';
    } else if (task.status === 'Review') r.outcome = 'review';
    else if (k.late) { r.outcome = 'overdue'; r.slackMs = k.allowanceMs - k.netMs; }
    else r.outcome = 'open';
    return r;
  }

  /** Kelompok tampilan untuk daftar "Task Saya". */
  function bucket(task, now) {
    now = now || new Date();
    if (isDone(task)) return 'done';
    if (task.status === 'Review') return 'review';
    var s = schedule(task);
    if (isArticle(task)) { if (articleKpi(task, now).late) return 'overdue'; }
    else if (isRequest(task)) { var rk = requestKpi(task, now); if (rk.late) return 'overdue'; if (rk.effEnd) s = { start: s.start, end: rk.effEnd }; }
    else if (s.end && now > s.end && task.status !== 'Recurring') return 'overdue';
    if (s.start && s.end && now >= s.start && now <= s.end) return 'today';
    if (s.end && s.end - now <= 24 * HOUR) return 'today';
    if (task.status === 'On-Progress') return 'today';
    if (s.start && s.start > now) return 'upcoming';
    return 'backlog';
  }

  /** Daftar notifikasi yang seharusnya sudah muncul saat ini. */
  function dueNotifications(tasks, opts, now) {
    now = now || new Date();
    var reminders = (opts && opts.reminders) || [1440, 60];
    var out = [];
    tasks.forEach(function (t) {
      if (isDone(t) || t.status === 'Recurring' || t.status === 'Review') return;
      var s = schedule(t);
      if (s.start && now >= s.start && now - s.start < 6 * HOUR && t.status !== 'On-Progress') {
        out.push({ key: t.id + '|start|' + s.start.toISOString(), task: t, type: 'start',
          title: 'Task dimulai sekarang', body: t.task });
      }
      if (s.end) {
        var left = s.end - now;
        reminders.forEach(function (m) {
          if (left > 0 && left <= m * 60000) {
            out.push({ key: t.id + '|due' + m + '|' + s.end.toISOString(), task: t, type: 'due', minutes: m,
              title: 'Deadline ' + humanDuration(left) + ' lagi', body: t.task });
          }
        });
        if (left <= 0 && -left < 24 * HOUR) {
          out.push({ key: t.id + '|overdue|' + s.end.toISOString(), task: t, type: 'overdue',
            title: 'Task melewati deadline', body: t.task });
        }
      }
    });
    // untuk satu task, cukup satu pengingat deadline (yang paling dekat)
    var seen = {};
    return out.sort(function (a, b) {
      if (a.type === 'due' && b.type === 'due' && a.task.id === b.task.id) return a.minutes - b.minutes;
      return a.key < b.key ? -1 : 1;
    }).filter(function (n) {
      if (n.type !== 'due') return true;
      var k = n.task.id;
      if (seen[k]) return false;
      seen[k] = true; return true;
    });
  }

  /** Statistik untuk dashboard. range: {from: Date|null, to: Date|null} */
  function summarize(tasks, range, now) {
    now = now || new Date();
    var from = range && range.from, to = range && range.to;
    var rows = tasks.map(function (t) { return { t: t, e: evaluate(t, now) }; }).filter(function (x) {
      if (!from && !to) return true;
      var ref = x.e.finishAt || x.e.plannedEnd || x.e.plannedStart;
      if (!ref) return !from; // tanpa tanggal hanya ikut di "Semua waktu"
      return (!from || ref >= from) && (!to || ref <= to);
    });
    var k = { total: rows.length, done: 0, over: 0, ontime: 0, late: 0, overdue: 0, open: 0, review: 0,
      durSum: 0, durN: 0, slackSum: 0, slackN: 0, revSum: 0, revN: 0 };
    rows.forEach(function (x) {
      var o = x.e.outcome;
      if (isDone(x.t)) k.done++;
      if (o === 'over') k.over++;
      else if (o === 'ontime') k.ontime++;
      else if (o === 'late') k.late++;
      else if (o === 'overdue') k.overdue++;
      else if (o === 'open') k.open++;
      else if (o === 'review') k.review++;
      if (x.e.durationMs !== null) { k.durSum += x.e.durationMs; k.durN++; }
      if (isDone(x.t) && x.e.slackMs !== null) { k.slackSum += x.e.slackMs; k.slackN++; }
      if (x.e.article && isDone(x.t)) { k.revSum += x.e.reviewMs || 0; k.revN++; }
    });
    var judged = k.over + k.ontime + k.late;
    return {
      rows: rows,
      total: k.total, done: k.done, over: k.over, ontime: k.ontime, late: k.late,
      overdue: k.overdue, open: k.open, review: k.review,
      completionRate: k.total ? k.done / k.total : 0,
      onTimeRate: judged ? (k.over + k.ontime) / judged : null,
      avgDurationMs: k.durN ? k.durSum / k.durN : null,
      avgSlackMs: k.slackN ? k.slackSum / k.slackN : null,
      articleDone: k.revN, avgReviewMs: k.revN ? k.revSum / k.revN : null
    };
  }

  function byPerson(tasks, range, now) {
    var groups = {};
    tasks.forEach(function (t) {
      var key = t.owner || '-';
      (groups[key] = groups[key] || { owner: key, name: t.ownerName || key, tasks: [] }).tasks.push(t);
    });
    return Object.keys(groups).map(function (k) {
      var g = groups[k];
      var s = summarize(g.tasks, range, now);
      s.owner = g.owner; s.name = g.name;
      return s;
    });
  }

  function humanDuration(ms) {
    if (ms === null || ms === undefined || isNaN(ms)) return '–';
    var neg = ms < 0; ms = Math.abs(ms);
    var min = Math.round(ms / 60000), out;
    if (min < 60) out = min + ' menit';
    else if (min < 48 * 60) { var h = Math.floor(min / 60), m = min % 60; out = h + ' jam' + (m && h < 10 ? ' ' + m + ' mnt' : ''); }
    else { var th = Math.round(min / 60), d = Math.floor(th / 24), hh = th % 24; out = d + ' hari' + (hh ? ' ' + hh + ' jam' : ''); }
    return (neg ? '-' : '') + out;
  }

  /** Durasi jam kerja: 1 hari kerja = 9 jam. */
  function humanWork(ms) {
    if (ms === null || ms === undefined || isNaN(ms)) return '–';
    var neg = ms < 0; ms = Math.abs(ms);
    var min = Math.round(ms / 60000), dayMin = (WORK.endH - WORK.startH) * 60, out;
    if (min < 60) out = min + ' menit';
    else if (min < dayMin) { var h = Math.floor(min / 60), m = min % 60; out = h + ' jam' + (m ? ' ' + m + ' mnt' : ''); }
    else { var th = Math.round(min / 60), dh = Math.round(dayMin / 60), d = Math.floor(th / dh), hh = th % dh; out = d + ' hari kerja' + (hh ? ' ' + hh + ' jam' : ''); }
    return (neg ? '-' : '') + out;
  }

  /** Beban kerja per orang: hanya task yang sedang dikerjakan (status On-Progress, termasuk tahap artikel yang sedang dikerjakan),
   *  dipecah menjadi terlambat, deadline ≤ 7 hari ke depan, dan lainnya. */
  var WORKLOAD_FULL = 6, WORKLOAD_LIGHT = 1;
  function workload(tasks, now) {
    now = now || new Date();
    var out = {};
    (tasks || []).forEach(function (t) {
      if (!t || !t.owner || t.status !== 'On-Progress') return;
      var w = out[t.owner] || (out[t.owner] = { owner: t.owner, active: 0, overdue: 0, dueWeek: 0 });
      w.active++;
      if (bucket(t, now) === 'overdue') { w.overdue++; return; }
      var e = schedule(t).end;
      if (e && e - now <= 7 * 24 * HOUR) w.dueWeek++;
    });
    Object.keys(out).forEach(function (k) { var w = out[k]; w.level = w.active >= WORKLOAD_FULL ? 'full' : w.active <= WORKLOAD_LIGHT ? 'light' : 'normal'; });
    return out;
  }
  /* ---------- Reviewer ide Artikel TL: aturan konsistensi antar-cek ----------
   * Aspek yang sudah "kuat" tetap kuat selama kolom terkait tidak berubah. Lemah selalu WAJIB.
   * Status keseluruhan: kuat bila tidak ada lemah & tidak ada WAJIB. Mulai cek ke-5 (sesudah cek ke-4),
   * tanpa aspek lemah = "Siap dibuatkan brief" dan sisa catatan jadi daftar tugas writer. */
  var IDEA_TL_KEYS = ['problem', 'reason', 'angle', 'reader', 'title', 'data'];
  var IDEA_TL_FIELDS = { fit: ['problem'], logic: ['problem', 'reason', 'angle', 'reader'], unique: ['angle', 'title'], data: ['data', 'reason'], aio: ['angle', 'title', 'problem'] };
  // Artikel baru (SEO dari keyword baru): aturan reviewer yang sama, aspek & kolomnya berbeda.
  var IDEA_NEW_KEYS = ['keyword', 'intent', 'gap', 'reader', 'module', 'title', 'data'];
  var IDEA_NEW_FIELDS = { intent: ['keyword', 'intent', 'reader'], unique: ['gap', 'title'], cannibal: ['keyword', 'title', 'intent'], data: ['data', 'gap'], aio: ['intent', 'title', 'keyword'] };
  var IDEA_TL_READY_AT = 5;
  function ideaChanged(prevForm, form, keys) {
    if (!prevForm) return null;
    return (keys || IDEA_TL_KEYS).filter(function (k) { return String(prevForm[k] || '').trim() !== String((form || {})[k] || '').trim(); });
  }
  function ideaTlSettle(o) {
    var FIELDS = o.kind === 'new' ? IDEA_NEW_FIELDS : IDEA_TL_FIELDS, KEYS = o.kind === 'new' ? IDEA_NEW_KEYS : IDEA_TL_KEYS;
    var prevPts = {};
    ((o.prev && o.prev.points) || []).forEach(function (p) { prevPts[p.key] = p; });
    var changed = o.changed;
    var pts = (o.points || []).filter(function (p) { return FIELDS[p.key]; }).map(function (p) {
      var q = { key: p.key, label: p.label, status: p.status, note: p.note || '', need: p.need, field: KEYS.indexOf(p.field) >= 0 ? p.field : '', changed: p.changed || '' };
      var pp = prevPts[p.key];
      if (pp && pp.status === 'kuat' && changed && !FIELDS[p.key].some(function (k) { return changed.indexOf(k) >= 0; })) {
        q.status = 'kuat'; q.note = pp.note || q.note; q.field = ''; q.changed = ''; q.locked = true;
      }
      if (q.status === 'kuat') q.need = 'tidak';
      else if (q.status === 'lemah') q.need = 'wajib';
      else if (q.need !== 'wajib') q.need = 'opsional';
      if (!(pp && pp.status === 'kuat' && q.status !== 'kuat')) q.changed = '';
      return q;
    });
    var lemah = pts.some(function (p) { return p.status === 'lemah'; });
    var wajib = pts.some(function (p) { return p.need === 'wajib'; });
    var ready = !lemah && (!wajib || (o.n || 0) >= IDEA_TL_READY_AT);
    var verdict = ready ? 'kuat' : lemah ? (o.verdict === 'ganti' ? 'ganti' : 'pertajam') : 'pertajam';
    var tasks = pts.filter(function (p) { return p.need === 'opsional' || (ready && p.need === 'wajib'); })
      .map(function (p) { return { key: p.key, label: p.label, field: p.field, note: p.note }; });
    return { points: pts, verdict: verdict, ready: ready, forced: ready && wajib, tasks: tasks };
  }
  return {
    IDEA_TL_FIELDS: IDEA_TL_FIELDS, IDEA_NEW_FIELDS: IDEA_NEW_FIELDS, IDEA_NEW_KEYS: IDEA_NEW_KEYS, IDEA_TL_READY_AT: IDEA_TL_READY_AT, ideaChanged: ideaChanged, ideaTlSettle: ideaTlSettle,
    WORK: WORK, GRACE_MS: GRACE_MS, STAGES: STAGES, REVIEW_STAGES: REVIEW_STAGES, STAGE_STATUS: STAGE_STATUS,
    isArticle: isArticle, isRequest: isRequest, members: members, isOn: isOn, requestKpi: requestKpi, evaluateRequest: evaluateRequest, requestSummary: requestSummary, stageOf: stageOf, workMs: workMs, stageLog: stageLog, articleKpi: articleKpi, humanWork: humanWork,
    DEFAULT_START: DEFAULT_START, DEFAULT_END: DEFAULT_END, OVERPERFORM_RATIO: OVERPERFORM_RATIO,
    at: at, schedule: schedule, evaluate: evaluate, bucket: bucket, isDone: isDone,
    dueNotifications: dueNotifications, summarize: summarize, byPerson: byPerson,
    humanDuration: humanDuration, workload: workload, applyLeaves: applyLeaves, WORKLOAD_FULL: WORKLOAD_FULL, WORKLOAD_LIGHT: WORKLOAD_LIGHT
  };
});
// ===== AKHIR LOGIKA BERSAMA =====
