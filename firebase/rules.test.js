// Uji aturan keamanan Firestore dengan emulator. Jalankan: npm run test:rules
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, updateDoc, deleteDoc, serverTimestamp, Timestamp, arrayUnion, setLogLevel } = require('firebase/firestore');
const step = (st) => ({ stage: st, stageLog: arrayUnion({ s: st, t: Timestamp.now() }) });
setLogLevel('silent');
const by = (u, o) => Object.assign({}, o, { updatedBy: u, updatedAt: serverTimestamp() });

const DOMAIN = 'linovhr-tracker.firebaseapp.com';
let n = 0;
const it = async (name, fn) => { await fn(); n++; console.log('  ✓ ' + name); };

(async () => {
  const env = await initializeTestEnvironment({
    projectId: 'demo-tracker',
    firestore: { rules: fs.readFileSync(path.join(__dirname, 'firestore.rules'), 'utf8') }
  });
  const as = (u) => env.authenticatedContext('uid-' + u, { email: `${u}@${DOMAIN}` }).firestore();
  const anon = env.unauthenticatedContext().firestore();
  const seed = (fn) => env.withSecurityRulesDisabled((ctx) => fn(ctx.firestore()));

  await seed(async (db) => {
    const u = (name, role, extra) => setDoc(doc(db, 'users', name), Object.assign({ name, role, active: true, hasTasks: true, mustChange: false }, extra || {}));
    await u('admin', 'admin'); await u('ari', 'member'); await u('ammar', 'member'); await u('nadia', 'member');
    await u('lama', 'member', { active: false }); await u('owner', 'member', { orgOnly: true, hasTasks: false });
    await setDoc(doc(db, 'tasks', 'T1'), { owner: 'ari', task: 'Tugas Ari', status: 'Backlog', type: 'Non-artikel' });
    await setDoc(doc(db, 'tasks', 'T2'), { owner: 'ammar', task: 'Artikel Ammar', status: 'On-Progress', type: 'Artikel', stage: 2, stageLog: [{ s: 1, t: '2026-11-01T02:00:00.000Z' }, { s: 2, t: '2026-11-02T02:00:00.000Z' }], aiBrief: { score: 82, pass: true, fixed: 2, suggestions: [{ id: 's1', status: 'ok' }, { id: 's2', status: 'na' }] } });
    await setDoc(doc(db, 'tasks', 'T4'), { owner: 'ammar', task: 'Artikel tanpa cek AI', status: 'On-Progress', type: 'Artikel', stage: 2, stageLog: [{ s: 2, t: '2026-11-02T02:00:00.000Z' }] });
    await setDoc(doc(db, 'tasks', 'T6'), { owner: 'ammar', task: 'Artikel skor lulus, saran tersisa', status: 'On-Progress', type: 'Artikel', stage: 2, stageLog: [], aiBrief: { score: 80, pass: true, fixed: 1, suggestions: [{ id: 's1', status: 'ok' }, { id: 's2', status: 'open' }] } });
    await setDoc(doc(db, 'tasks', 'T5'), { owner: 'ammar', task: 'Artikel saran belum beres', status: 'On-Progress', type: 'Artikel', stage: 2, stageLog: [], aiBrief: { score: 60, fixed: 1, suggestions: [{ id: 's1', status: 'ok' }, { id: 's2', status: 'open' }] } });
    await setDoc(doc(db, 'tasks', 'T3'), { owner: 'ari', task: 'Selesai', status: 'Done', type: 'Non-artikel' });
    await setDoc(doc(db, 'tasks', 'TM'), { owner: 'ari', members: ['nadia'], task: 'Campaign bersama', status: 'Backlog', type: 'Non-artikel' });
    await setDoc(doc(db, 'tasks', 'TMA'), { owner: 'ari', members: ['nadia'], task: 'Artikel bersama', status: 'On-Progress', type: 'Artikel', stage: 2, stageLog: [], aiBrief: { score: 75, fixed: 0, suggestions: [] } });
    await setDoc(doc(db, 'briefs', 'BM'), { taskId: 'TMA', createdBy: 'ari', owner: 'ari', type: 'Artikel', data: {} });
    await setDoc(doc(db, 'tasks', 'RQ1'), { owner: 'nadia', createdBy: 'ari', task: 'Request desain', status: 'Review', type: 'Request' });
    await setDoc(doc(db, 'comments', 'C1'), { taskId: 'T1', author: 'ari', kind: 'user', text: 'halo', deleted: false, createdAt: Timestamp.fromMillis(Date.now() - 60 * 6e4) });
    await setDoc(doc(db, 'leaves', 'L1'), { username: 'ammar', kind: 'Cuti', status: 'Menunggu', reason: 'pribadi' });
    await setDoc(doc(db, 'leaves', 'L2'), { username: 'ammar', kind: 'Sakit', status: 'Disetujui' });
  });
  const ari = as('ari'), ammar = as('ammar'), admin = as('admin'), nadia = as('nadia');

  await it('tanpa login / akun nonaktif / tanpa akun tidak bisa membaca', async () => {
    await assertFails(getDoc(doc(anon, 'tasks', 'T1')));
    await assertFails(getDoc(doc(as('lama'), 'tasks', 'T1')));
    await assertFails(getDoc(doc(as('owner'), 'tasks', 'T1')));
    await assertFails(getDoc(doc(as('penyusup'), 'tasks', 'T1')));
    await assertSucceeds(getDoc(doc(ammar, 'tasks', 'T1')));
  });

  await it('pengguna: hanya admin mengubah profil; pemilik hanya skills/onboard; tidak bisa jadi admin', async () => {
    await assertFails(updateDoc(doc(ari, 'users', 'ari'), { role: 'admin' }));
    await assertFails(updateDoc(doc(ari, 'users', 'ammar'), { skills: 'x' }));
    await assertSucceeds(updateDoc(doc(ari, 'users', 'ari'), { skills: 'SEO teknis' }));
    await assertFails(updateDoc(doc(ari, 'users', 'ari'), { mustChange: true }));
    await assertSucceeds(updateDoc(doc(admin, 'users', 'ammar'), { position: 'Writer' }));
    await assertFails(setDoc(doc(ari, 'users', 'baru'), { name: 'x', role: 'admin', active: true }));
  });

  await it('data pribadi (email) hanya pemilik & admin', async () => {
    await assertSucceeds(setDoc(doc(ari, 'private', 'ari'), { email: 'ari@x.com' }));
    await assertFails(getDoc(doc(ammar, 'private', 'ari')));
    await assertSucceeds(getDoc(doc(admin, 'private', 'ari')));
    await assertFails(setDoc(doc(ari, 'private', 'ari'), { email: 'a@x.com', role: 'admin' }));
  });

  await it('task: pemilik mengerjakan, tidak bisa Done, tidak bisa ubah task orang lain atau deadline', async () => {
    await assertSucceeds(updateDoc(doc(ari, 'tasks', 'T1'), by('ari', { status: 'On-Progress', startedAt: serverTimestamp() })));
    await assertFails(updateDoc(doc(ari, 'tasks', 'T1'), by('ari', { status: 'Done' })));
    await assertFails(updateDoc(doc(ari, 'tasks', 'T1'), by('ari', { endDate: '2030-01-01' })));
    await assertFails(updateDoc(doc(ari, 'tasks', 'T1'), { status: 'Review' }), 'harus mencatat updatedBy & waktu');
    await assertFails(updateDoc(doc(ari, 'tasks', 'T1'), { status: 'Review', updatedBy: 'ari', updatedAt: Timestamp.fromMillis(0) }), 'waktu palsu');
    await assertFails(updateDoc(doc(ari, 'tasks', 'T3'), by('ari', { status: 'On-Progress' })), 'task Done terkunci');
    await assertFails(updateDoc(doc(ammar, 'tasks', 'T1'), by('ammar', { status: 'Review' })));
    await assertFails(deleteDoc(doc(ari, 'tasks', 'T1')));
    await assertSucceeds(updateDoc(doc(admin, 'tasks', 'T3'), { status: 'On-Progress' }));
  });

  await it('artikel: maju satu tahap kerja, tidak bisa menyetujui review sendiri', async () => {
    await assertFails(updateDoc(doc(ammar, 'tasks', 'T2'), by('ammar', Object.assign(step(4), { status: 'On-Progress' }))), 'lompat review brief');
    await assertFails(updateDoc(doc(ammar, 'tasks', 'T2'), by('ammar', { status: 'Review' })), 'status artikel tanpa tahap');
    await assertFails(updateDoc(doc(ammar, 'tasks', 'T2'), by('ammar', { stage: 3, status: 'Review', reviewAt: serverTimestamp() })), 'pindah tahap tanpa riwayat');
    await assertSucceeds(updateDoc(doc(ammar, 'tasks', 'T2'), by('ammar', Object.assign(step(3), { status: 'Review', reviewAt: serverTimestamp() }))));
    await assertFails(updateDoc(doc(ammar, 'tasks', 'T2'), by('ammar', Object.assign(step(4), { status: 'On-Progress' }))), 'setujui brief sendiri');
    await assertSucceeds(updateDoc(doc(admin, 'tasks', 'T2'), { stage: 4, status: 'On-Progress' }));
  });

  await it('KPI tidak bisa diakali: waktu & riwayat tahap dari server, syarat cek AI dijaga aturan', async () => {
    const T = (ms) => Timestamp.fromMillis(Date.now() + ms);
    await assertFails(updateDoc(doc(ammar, 'tasks', 'T4'), by('ammar', { stageLog: [{ s: 1, t: '2026-11-01T02:00:00.000Z' }, { s: 3, t: '2026-11-01T03:00:00.000Z' }, { s: 2, t: '2026-11-06T02:00:00.000Z' }] })), 'tulis ulang riwayat');
    await assertFails(updateDoc(doc(ammar, 'tasks', 'T4'), by('ammar', { stageLog: arrayUnion({ s: 2, t: T(-3 * 864e5) }) })), 'tambah riwayat tanpa pindah tahap');
    await assertFails(updateDoc(doc(ari, 'tasks', 'T1'), by('ari', { startedAt: '2026-11-24T10:00:00.000Z' })), 'waktu mulai karangan');
    await assertFails(updateDoc(doc(ari, 'tasks', 'T1'), by('ari', { status: 'Review', reviewAt: T(-2 * 864e5) })), 'waktu diajukan karangan');
    await assertFails(updateDoc(doc(ammar, 'tasks', 'T4'), by('ammar', Object.assign(step(3), { status: 'Review', reviewAt: serverTimestamp() }))), 'ajukan brief tanpa cek AI');
    await assertFails(updateDoc(doc(ammar, 'tasks', 'T5'), by('ammar', Object.assign(step(3), { status: 'Review', reviewAt: serverTimestamp() }))), 'saran AI belum beres');
    await assertSucceeds(updateDoc(doc(ammar, 'tasks', 'T6'), by('ammar', Object.assign(step(3), { status: 'Review', reviewAt: serverTimestamp() }))), 'skor brief lulus boleh diajukan');
    await assertFails(updateDoc(doc(ammar, 'tasks', 'T5'), by('ammar', { stage: 3, status: 'Review', stageLog: arrayUnion({ s: 3, t: T(-2 * 3600e3) }), reviewAt: serverTimestamp() })), 'waktu riwayat mundur 2 jam');
    await seed((db) => setDoc(doc(db, 'settings', 'ai'), { gate: false }));
    await assertSucceeds(updateDoc(doc(ammar, 'tasks', 'T4'), by('ammar', Object.assign(step(3), { status: 'Review', reviewAt: serverTimestamp() }))), 'syarat AI dimatikan admin');
    await seed((db) => setDoc(doc(db, 'settings', 'ai'), { gate: true }));
  });

  await it('dokumen tim: semua anggota menambah, admin memverifikasi, dokumen admin tersembunyi', async () => {
    const base = { kind: 'link', title: 'UU contoh', url: 'https://jdih.kemnaker.go.id/x.pdf', category: 'Regulasi', industry: '', tags: ['Lembur'], summary: '- poin', quote: '', visibility: 'all' };
    await assertSucceeds(setDoc(doc(ammar, 'docs', 'D1'), Object.assign({}, base, { verified: null, pinned: false, createdBy: 'ammar', createdAt: serverTimestamp(), updatedBy: 'ammar', updatedAt: serverTimestamp() })));
    await assertFails(setDoc(doc(ammar, 'docs', 'D2'), Object.assign({}, base, { verified: { by: 'ammar' }, pinned: false, createdBy: 'ammar', createdAt: serverTimestamp(), updatedBy: 'ammar', updatedAt: serverTimestamp() })), 'verifikasi sendiri');
    await assertFails(setDoc(doc(ammar, 'docs', 'D3'), Object.assign({}, base, { visibility: 'admin', verified: null, pinned: false, createdBy: 'ammar', createdAt: serverTimestamp(), updatedBy: 'ammar', updatedAt: serverTimestamp() })), 'anggota membuat dokumen admin');
    await assertFails(setDoc(doc(ammar, 'docs', 'D4'), Object.assign({}, base, { category: 'Lain-lain', verified: null, pinned: false, createdBy: 'ammar', createdAt: serverTimestamp(), updatedBy: 'ammar', updatedAt: serverTimestamp() })), 'kategori tidak dikenal');
    await assertSucceeds(updateDoc(doc(admin, 'docs', 'D1'), { verified: { by: 'admin', at: 'x' }, pinned: true, updatedBy: 'admin', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(ari, 'docs', 'D1'), { title: 'Ganti', updatedBy: 'ari', updatedAt: serverTimestamp() }), 'ubah dokumen orang lain');
    await assertFails(updateDoc(doc(ammar, 'docs', 'D1'), { title: 'Judul baru', updatedBy: 'ammar', updatedAt: serverTimestamp() }), 'ubah tanpa menggugurkan verifikasi');
    await assertSucceeds(updateDoc(doc(ammar, 'docs', 'D1'), { title: 'Judul baru', verified: null, updatedBy: 'ammar', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(ammar, 'docs', 'D1'), { pinned: false, updatedBy: 'ammar', updatedAt: serverTimestamp() }), 'anggota menyematkan');
    await assertSucceeds(setDoc(doc(admin, 'docs', 'DA'), Object.assign({}, base, { title: 'Data klien', category: 'Data klien', visibility: 'admin', verified: null, pinned: false, createdBy: 'admin', createdAt: serverTimestamp(), updatedBy: 'admin', updatedAt: serverTimestamp() })));
    await assertFails(getDoc(doc(ammar, 'docs', 'DA')), 'anggota membaca dokumen admin');
    await assertSucceeds(getDoc(doc(ammar, 'docs', 'D1')));
    await assertFails(deleteDoc(doc(ari, 'docs', 'D1')), 'hapus dokumen orang lain');
    await assertSucceeds(deleteDoc(doc(ammar, 'docs', 'D1')));
  });

  await it('anggota pendukung: ikut mengerjakan & ubah brief, tapi tidak bisa Done / ubah anggota / deadline', async () => {
    await assertSucceeds(updateDoc(doc(nadia, 'tasks', 'TM'), by('nadia', { status: 'On-Progress', startedAt: serverTimestamp() })));
    await assertSucceeds(updateDoc(doc(nadia, 'tasks', 'TM'), by('nadia', { results: [{ url: 'https://a.b' }] })));
    await assertFails(updateDoc(doc(nadia, 'tasks', 'TM'), by('nadia', { status: 'Done' })));
    await assertFails(updateDoc(doc(nadia, 'tasks', 'TM'), by('nadia', { members: ['nadia', 'ammar'] })), 'ubah anggota');
    await assertFails(updateDoc(doc(nadia, 'tasks', 'TM'), by('nadia', { endDate: '2030-01-01' })));
    await assertFails(updateDoc(doc(ammar, 'tasks', 'TM'), by('ammar', { status: 'Review' })), 'bukan anggota');
    await assertSucceeds(updateDoc(doc(nadia, 'tasks', 'TMA'), by('nadia', Object.assign(step(3), { status: 'Review', reviewAt: serverTimestamp() }))));
    await assertFails(updateDoc(doc(nadia, 'tasks', 'TMA'), by('nadia', Object.assign(step(4), { status: 'On-Progress' }))), 'setujui sendiri');
    await assertSucceeds(updateDoc(doc(nadia, 'briefs', 'BM'), { data: { kwMain: 'payroll' } }));
    await assertFails(updateDoc(doc(ammar, 'briefs', 'BM'), { data: { kwMain: 'x' } }), 'bukan anggota');
    await assertFails(updateDoc(doc(ari, 'tasks', 'T1'), by('ari', { members: ['ammar'] })), 'PJ tidak bisa menambah anggota');
    await assertSucceeds(updateDoc(doc(admin, 'tasks', 'T1'), { members: ['ammar'] }));
  });

  await it('request: siapa saja membuat untuk orang lain; pembuat menyetujui; penerima tidak bisa Done', async () => {
    await assertSucceeds(setDoc(doc(ari, 'tasks', 'RQ2'), { owner: 'nadia', createdBy: 'ari', type: 'Request', status: 'Backlog', task: 'Banner' }));
    await assertFails(setDoc(doc(ari, 'tasks', 'RQ3'), { owner: 'ari', createdBy: 'ari', type: 'Request', status: 'Backlog', task: 'x' }), 'ke diri sendiri');
    await assertFails(setDoc(doc(ari, 'tasks', 'T9'), { owner: 'nadia', createdBy: 'ari', type: 'Non-artikel', status: 'Backlog', task: 'x' }), 'task biasa hanya admin');
    await assertFails(setDoc(doc(ari, 'tasks', 'RQ4'), { owner: 'nadia', createdBy: 'ammar', type: 'Request', status: 'Backlog', task: 'x' }), 'atas nama orang lain');
    await assertFails(updateDoc(doc(nadia, 'tasks', 'RQ1'), by('nadia', { status: 'Done' })));
    await assertSucceeds(updateDoc(doc(ari, 'tasks', 'RQ1'), by('ari', { status: 'Done', doneAt: serverTimestamp() })));
    await assertFails(updateDoc(doc(ammar, 'tasks', 'RQ1'), by('ammar', { status: 'Backlog' })));
    await assertSucceeds(updateDoc(doc(ari, 'tasks', 'RQ2'), by('ari', { owner: 'ammar', status: 'Backlog', stageLog: [] })), 'alihkan request');
    await assertFails(deleteDoc(doc(nadia, 'tasks', 'RQ2')), 'penerima tidak bisa menghapus');
    await assertSucceeds(deleteDoc(doc(ari, 'tasks', 'RQ2')), 'pembuat menghapus selama belum dikerjakan');
    await assertFails(deleteDoc(doc(ari, 'tasks', 'RQ1')), 'sudah berjalan → hanya admin');
  });

  await it('komentar: tulis atas nama sendiri, ubah ≤ 15 menit, admin menghapus', async () => {
    await assertSucceeds(setDoc(doc(ammar, 'comments', 'C2'), { taskId: 'T1', author: 'ammar', kind: 'user', text: '@Ari cek', deleted: false, createdAt: serverTimestamp() }));
    await assertFails(setDoc(doc(ammar, 'comments', 'C3'), { taskId: 'T1', author: 'ari', kind: 'user', text: 'palsu', deleted: false, createdAt: serverTimestamp() }));
    await assertFails(setDoc(doc(ammar, 'comments', 'C4'), { taskId: 'T1', author: 'ammar', kind: 'user', text: 'mundur', deleted: false, createdAt: Timestamp.fromMillis(0) }));
    await assertSucceeds(updateDoc(doc(ammar, 'comments', 'C2'), { text: '@Ari cek ya', editedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(ari, 'comments', 'C1'), { text: 'diubah setelah 1 jam' }));
    await assertFails(updateDoc(doc(ari, 'comments', 'C2'), { deleted: true }));
    await assertSucceeds(updateDoc(doc(admin, 'comments', 'C1'), { deleted: true }));
  });

  await it('notifikasi: hanya penerima yang membaca; pengirim tidak bisa memalsukan nama', async () => {
    await assertSucceeds(setDoc(doc(ammar, 'notifications', 'N1'), { to: 'ari', from: 'ammar', type: 'mention', text: 'x', read: false, createdAt: serverTimestamp() }));
    await assertFails(setDoc(doc(ammar, 'notifications', 'N2'), { to: 'ari', from: 'admin', type: 'mention', text: 'x', read: false, createdAt: serverTimestamp() }));
    await assertSucceeds(getDoc(doc(ari, 'notifications', 'N1')));
    await assertFails(getDoc(doc(nadia, 'notifications', 'N1')));
    await assertSucceeds(updateDoc(doc(ari, 'notifications', 'N1'), { read: true }));
    await assertFails(updateDoc(doc(ari, 'notifications', 'N1'), { text: 'ubah' }));
  });

  await it('jadwal & cuti: anggota hanya untuk dirinya; keputusan di admin; alasan cuti menunggu tertutup', async () => {
    await assertSucceeds(setDoc(doc(ari, 'schedule', '2026-11-02_ari'), { week: '2026-11-02', username: 'ari', days: ['tue', 'thu'], source: 'choice' }));
    await assertFails(setDoc(doc(ari, 'schedule', '2026-11-02_ammar'), { week: '2026-11-02', username: 'ammar', days: ['tue'], source: 'choice' }));
    await assertFails(setDoc(doc(ari, 'schedule', '2026-11-09_ari'), { week: '2026-11-09', username: 'ari', days: ['mon', 'tue', 'thu'], source: 'admin' }));
    await assertSucceeds(setDoc(doc(ari, 'leaves', 'L3'), { username: 'ari', kind: 'Izin', status: 'Menunggu' }));
    await assertFails(setDoc(doc(ari, 'leaves', 'L4'), { username: 'ari', kind: 'Cuti', status: 'Disetujui' }));
    await assertFails(updateDoc(doc(ammar, 'leaves', 'L1'), { status: 'Disetujui' }));
    await assertSucceeds(updateDoc(doc(ammar, 'leaves', 'L1'), { status: 'Dibatalkan', decidedBy: 'ammar', decidedAt: 'x' }));
    await assertFails(getDoc(doc(ari, 'leaves', 'L1')));
    await assertSucceeds(getDoc(doc(ari, 'leaves', 'L2')));
    await assertSucceeds(updateDoc(doc(admin, 'leaves', 'L3'), { status: 'Disetujui' }));
  });

  await it('perangkat push & data server', async () => {
    await assertSucceeds(setDoc(doc(ari, 'devices', 'tok1'), { username: 'ari', label: 'Mac' }));
    await assertFails(setDoc(doc(ari, 'devices', 'tok2'), { username: 'ammar', label: 'Mac' }));
    await assertFails(getDoc(doc(ammar, 'devices', 'tok1')));
    await assertFails(getDoc(doc(admin, 'serverMeta', 'T1')));
  });

  await it('bank ide: semua anggota membaca; hanya admin menulis langsung (anggota lewat server)', async () => {
    await assertSucceeds(setDoc(doc(admin, 'ideas', 'I1'), { kind: 'tl', industry: 'Manufaktur', author: 'ari', status: 'Draft' }));
    await assertSucceeds(getDoc(doc(ari, 'ideas', 'I1')));
    await assertFails(setDoc(doc(ari, 'ideas', 'I2'), { kind: 'tl', author: 'ari', status: 'Draft' }));
    await assertFails(updateDoc(doc(ari, 'ideas', 'I1'), { status: 'Disetujui' }));
  });

  await it('backlink: semua anggota mencatat & memperbarui; hapus hanya pembuat/admin; nilai divalidasi', async () => {
    const bl = (u, o) => Object.assign(by(u, { brand: 'LinovHR', kind: 'Backlink', status: 'Prospek', domain: 'contoh.com', notes: '', createdBy: u, createdAt: serverTimestamp() }), o || {});
    await assertSucceeds(setDoc(doc(ari, 'backlinks', 'BL1'), bl('ari')));
    await assertFails(setDoc(doc(ari, 'backlinks', 'BL2'), bl('ari', { createdBy: 'ammar' })));
    await assertFails(setDoc(doc(ari, 'backlinks', 'BL3'), bl('ari', { status: 'Selesai' })));
    await assertFails(setDoc(doc(ari, 'backlinks', 'BL4'), bl('ari', { brand: 'Lain' })));
    await assertFails(setDoc(doc(as('lama'), 'backlinks', 'BL5'), bl('lama')));
    await assertSucceeds(getDoc(doc(ammar, 'backlinks', 'BL1')));
    await assertSucceeds(updateDoc(doc(ammar, 'backlinks', 'BL1'), by('ammar', { status: 'Tayang', date: '2027-01-05' })));
    await assertFails(updateDoc(doc(ammar, 'backlinks', 'BL1'), by('ammar', { createdBy: 'ammar' })));
    await assertFails(updateDoc(doc(ammar, 'backlinks', 'BL1'), { status: 'Negosiasi' }));   // tanpa cap updatedBy/updatedAt
    await assertFails(deleteDoc(doc(ammar, 'backlinks', 'BL1')));
    await assertSucceeds(deleteDoc(doc(ari, 'backlinks', 'BL1')));
    await assertSucceeds(setDoc(doc(nadia, 'backlinks', 'BL6'), bl('nadia', { brand: 'Lawencon', kind: 'Mention artikel' })));
    await assertSucceeds(deleteDoc(doc(admin, 'backlinks', 'BL6')));
  });

  await env.cleanup();
  console.log(`\n${n} uji aturan lulus`);
})().catch((e) => { console.error(e); process.exit(1); });
