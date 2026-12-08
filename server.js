/**
 * Aura Executive Desk - Host Gateway & Queue Dispatcher
 * Runs on Port 3080 (WSL2 / UTM Workstation)
 * - Directly bridges to Baileys WhatsApp Bot on UTM (Port 3055)
 * - Continuously polls Cloudflare D1 for queued notifications
 * - Serves Executive Dashboard & Public Meeting Booking Portal
 * - 0% touch to Baileys auth files; perfectly isolated
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

// Load local environment variables from .env if present
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx !== -1) {
        const key = trimmed.substring(0, idx).trim();
        let val = trimmed.substring(idx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.substring(1, val.length - 1);
        }
        process.env[key] = val;
      }
    }
  }
} catch (e) {}

const PORT = process.env.PORT || 3080;
const PUBLIC_DIR = __dirname;
const WA_BOT_API = process.env.WA_BOT_API || 'http://127.0.0.1:3055';
const TARGET_PHONE = process.env.TARGET_PHONE || '6288971071138';

// Cloudflare D1 Configuration (via Environment)
const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || 'cd95efc74562ac2f0c0d9759d06d7d89';
const CF_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
const D1_DATABASE_ID = process.env.D1_DATABASE_ID || 'b578aca0-067d-4e7f-a5a4-d5ca02b009c5';
const D1_QUERY_ENDPOINT = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/d1/database/${D1_DATABASE_ID}/query`;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive'
};

function timeToMins(t) {
  if (!t || !t.includes(":")) return 0;
  const [h, m] = t.split(":");
  return parseInt(h, 10) * 60 + parseInt(m, 10);
}

function minsToTime(m) {
  const h = String(Math.floor(m / 60)).padStart(2, "0");
  const min = String(m % 60).padStart(2, "0");
  return `${h}:${min}`;
}

async function queryD1(sql) {
  try {
    const res = await fetch(D1_QUERY_ENDPOINT, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${CF_API_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ sql }),
      signal: AbortSignal.timeout(6000)
    });
    const data = await res.json();
    return data;
  } catch (err) {
    console.error('D1 Query Error:', err.message);
    return null;
  }
}

async function sendWhatsAppMessage(target, text) {
  try {
    const res = await fetch(`${WA_BOT_API}/send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: target || TARGET_PHONE, text }),
      signal: AbortSignal.timeout(8000)
    });
    return await res.json();
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// Background Worker: Polling antrean notifikasi dari Cloudflare D1
async function pollD1NotificationQueue() {
  try {
    const data = await queryD1("SELECT * FROM notification_queue WHERE status = 'pending' ORDER BY created_at ASC LIMIT 5;");
    if (data && data.success && data.result && data.result[0] && data.result[0].results) {
      const items = data.result[0].results;
      for (const item of items) {
        console.log(`[D1 Queue] Memproses pesan ID ${item.id} ke ${item.phone}...`);
        const sendResult = await sendWhatsAppMessage(item.phone || TARGET_PHONE, item.message);
        if (sendResult && sendResult.success) {
          console.log(`[D1 Queue] Berhasil terkirim via Baileys UTM: ${item.id}`);
          const escapedId = item.id.replace(/'/g, "''");
          await queryD1(`UPDATE notification_queue SET status = 'sent', sent_at = datetime('now') WHERE id = '${escapedId}';`);
        } else {
          console.error(`[D1 Queue] Gagal mengirim ${item.id}:`, sendResult.error || 'Unknown error');
        }
      }
    }
  } catch (err) {
    // Suppress polling connection errors
  }
}

// Jalankan polling setiap 6 detik
setInterval(pollD1NotificationQueue, 6000);

function getJakartaTimeInfo() {
  const d = new Date();
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = formatter.formatToParts(d);
  let y = '', m = '', day = '', hour = 0, min = 0;
  for (const p of parts) {
    if (p.type === 'year') y = p.value;
    if (p.type === 'month') m = p.value;
    if (p.type === 'day') day = p.value;
    if (p.type === 'hour') hour = parseInt(p.value, 10);
    if (p.type === 'minute') min = parseInt(p.value, 10);
  }
  const timeStr = `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  return {
    dateStr: `${y}-${m}-${day}`,
    timeStr,
    hour,
    min,
    currentMins: hour * 60 + min
  };
}

// Background Worker: Memeriksa agenda terlewat & pengingat mendatang secara real-time 24/7 di server
function isSleepTask(task) {
  if (!task) return false;
  if (task.category === "istirahat" || task.isSleep === true) return true;
  const title = (task.title || "").toLowerCase();
  return /\b(tidur|istirahat|sleep|rest|pemulihan|recharge)\b/i.test(title);
}

function isTaskApplicableForDate(task, dateStr) {
  if (!task) return false;
  if (task.deletedDates && task.deletedDates.includes(dateStr)) return false;

  if (!task.recurrence || task.recurrence === "none") {
    return (task.date === dateStr);
  }
  if (dateStr < task.date) return false;
  if (task.validUntil && dateStr > task.validUntil) return false;

  if (task.recurrence === "daily") {
    return true;
  }
  const parts = dateStr.split("-");
  const dow = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10)).getDay();

  if (task.recurrence === "weekdays") {
    return (dow >= 1 && dow <= 5);
  }
  if (task.recurrence === "weekends") {
    return (dow === 0 || dow === 6);
  }
  if (task.recurrence === "weekly_sunday") return dow === 0;
  if (task.recurrence === "weekly_monday") return dow === 1;
  if (task.recurrence === "weekly_tuesday") return dow === 2;
  if (task.recurrence === "weekly_wednesday") return dow === 3;
  if (task.recurrence === "weekly_thursday") return dow === 4;
  if (task.recurrence === "weekly_friday") return dow === 5;
  if (task.recurrence === "weekly_saturday") return dow === 6;

  if (task.recurrence === "weekly_day") {
    const p2 = task.date.split("-");
    const dow2 = new Date(parseInt(p2[0], 10), parseInt(p2[1], 10) - 1, parseInt(p2[2], 10)).getDay();
    return dow === dow2;
  }
  if (task.recurrence === "yearly") {
    return (dateStr.slice(5) === task.date.slice(5));
  }
  return false;
}

function sanitizeTasksForDate(tasks, targetDate) {
  if (!Array.isArray(tasks)) return [];
  return tasks.map(t => {
    const copy = { ...t };
    const rec = copy.recurrence;
    const isRecurring = (rec && rec !== 'none');
    if (isRecurring) {
      let compDates = copy.completedDates;
      if (!compDates && copy.completed_dates) {
        try {
          compDates = typeof copy.completed_dates === 'string' ? JSON.parse(copy.completed_dates) : copy.completed_dates;
        } catch (e) { compDates = []; }
      }
      if (!Array.isArray(compDates)) compDates = [];
      copy.status = compDates.includes(targetDate) ? 'done' : 'todo';
    }
    return copy;
  });
}

async function checkServerMissedTasks() {
  try {
    const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
    if (!fs.existsSync(cacheFile)) return;

    let localData = null;
    try {
      localData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    } catch (e) {
      return;
    }

    if (!localData || !localData.dailyTasks) return;
    const notifSettings = localData.notifications || {};
    if (notifSettings.missedTaskAlert && notifSettings.missedTaskAlert.enabled === false) {
      return;
    }

    const targetPhone = notifSettings.targetPhone || TARGET_PHONE;
    const { dateStr, currentMins } = getJakartaTimeInfo();

    let hasUpdates = false;

    for (const task of localData.dailyTasks) {
      if (!isTaskApplicableForDate(task, dateStr)) continue;

      let isDone = (task.status === "done");
      let isCancelled = (task.status === "cancelled");
      if (task.recurrence && task.recurrence !== "none") {
        isDone = task.completedDates && task.completedDates.includes(dateStr);
        isCancelled = task.cancelledDates && task.cancelledDates.includes(dateStr);
      }

      // Waktu istirahat & tidur eksekutif adalah waktu pemulihan, BUKAN agenda terlewat / gagal
      if (isDone || isCancelled || isSleepTask(task)) continue;

      // Cek batas jam pembuatan ("dalam jam juga"): Jika dibuat hari ini setelah jam selesai, jangan spam
      const createdTs = task.createdAt || (task.id && task.id.startsWith("t-") ? parseInt(task.id.replace("t-", ""), 10) : null);
      if (createdTs && !isNaN(createdTs)) {
        const cDate = new Date(createdTs);
        const cDateStr = `${cDate.getFullYear()}-${String(cDate.getMonth()+1).padStart(2, "0")}-${String(cDate.getDate()).padStart(2, "0")}`;
        if (cDateStr === dateStr) {
          const cMins = cDate.getHours() * 60 + cDate.getMinutes();
          const taskEndMins = timeToMins(task.timeEnd || task.timeStart || "23:59");
          if (cMins >= taskEndMins) continue;
        }
      }

      // Cek apakah sudah lewat batas waktu (timeEnd + 15 menit)
      const taskEndMins = timeToMins(task.timeEnd || task.timeStart || "23:59");
      if (currentMins >= taskEndMins + 15) {
        if (!task.alertSentDates) task.alertSentDates = [];
        if (task.alertSentDates.includes(dateStr)) continue;

        // Jika lewat lebih dari 120 menit (misal jadwal masa lampau), jangan spam mendadak
        if (currentMins > taskEndMins + 120) {
          task.alertSentDates.push(dateStr);
          hasUpdates = true;
          continue;
        }

        task.alertSentDates.push(dateStr);
        hasUpdates = true;

        const message = 
`Halo Pak Ilham Pradani, S.H., mohon izin menginfokan ya Pak.

Jadwal Bapak *"${task.title}"* yang dialokasikan pukul *${task.timeStart} - ${task.timeEnd} WIB* sepertinya sudah berakhir.

Silakan dicek dan dicoret ya Pak jadwalnya di dashboard apabila pekerjaannya sudah selesai sebelum rekap jam 12.00 nanti.

Apabila agenda ini berhalangan atau batal, Bapak bisa langsung klik tombol "Batal" dan cantumkan kendalanya di https://productivity.ilhampradani.me ya Pak.

Semoga hari Bapak selalu produktif!
*Aura Desk*`;

        console.log(`[Realtime Scheduler] Mengirimkan alert agenda terlewat tepat waktu: "${task.title}" ke ${targetPhone}`);
        await sendWhatsAppMessage(targetPhone, message);
        break; // 1 notifikasi per putaran agar tertib
      }
    }

    if (hasUpdates) {
      fs.writeFileSync(cacheFile, JSON.stringify(localData, null, 2), 'utf8');
    }
  } catch (err) {
    console.error('[Realtime Scheduler Error]:', err.message);
  }
}

// Background Worker: Memeriksa agenda mendatang & saat mulai untuk dikirimkan ke WhatsApp secara real-time
async function checkServerUpcomingTaskReminders() {
  try {
    const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
    if (!fs.existsSync(cacheFile)) return;

    let localData = null;
    try {
      localData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    } catch (e) {
      return;
    }

    if (!localData || !localData.dailyTasks) return;
    const notifSettings = localData.notifications || {};
    const upcomingSettings = notifSettings.upcomingTaskAlert || { enabled: true, remindMinutes: 10, remindOnStart: true };
    if (upcomingSettings.enabled === false) return;

    const targetPhone = notifSettings.targetPhone || TARGET_PHONE;
    const { dateStr, currentMins } = getJakartaTimeInfo();
    const remindMins = parseInt(upcomingSettings.remindMinutes, 10) || 10;
    const remindOnStart = upcomingSettings.remindOnStart !== false;

    let hasUpdates = false;

    for (const task of localData.dailyTasks) {
      if (!isTaskApplicableForDate(task, dateStr)) continue;

      let isDone = (task.status === "done");
      let isCancelled = (task.status === "cancelled");
      if (task.recurrence && task.recurrence !== "none") {
        isDone = task.completedDates && task.completedDates.includes(dateStr);
        isCancelled = task.cancelledDates && task.cancelledDates.includes(dateStr);
      }

      if (isDone || isCancelled || isSleepTask(task)) continue;
      if (task.waReminder === false) continue;

      // Sesi 1
      if (task.timeStart) {
        const startMins = timeToMins(task.timeStart);
        if (startMins > 0) {
          // 1. Pengingat Mendatang (Ahead of time, e.g. 10 menit sebelum mulai)
          if (remindMins > 0 && currentMins >= (startMins - remindMins) && currentMins < startMins) {
            const key = `${dateStr}_s1`;
            if (!task.upcomingAlertSentDates) task.upcomingAlertSentDates = [];
            if (!task.upcomingAlertSentDates.includes(key)) {
              task.upcomingAlertSentDates.push(key);
              hasUpdates = true;

              const timeRange = `${task.timeStart} - ${task.timeEnd || 'Selesai'} WIB`;
              const msg = 
`Halo Pak Ilham Pradani, S.H., mohon izin menyampaikan pengingat agenda kerja Bapak:

[PENGINGAT AGENDA]: *${task.title}*
[JADWAL]: *${timeRange}*
${task.note ? `[CATATAN]: "${task.note}"\n` : ''}
Agenda kerja dijadwalkan dimulai dalam ${remindMins} menit ke depan. Silakan mempersiapkan aktivitas Bapak.
Dashboard: https://productivity.ilhampradani.me

Salam hormat,
*Aura Desk*`;

              console.log(`[Upcoming Reminder] Mengirim pengingat agenda ke ${targetPhone}: "${task.title}"`);
              await sendWhatsAppMessage(targetPhone, msg);
              break;
            }
          }

          // 2. Pengingat Tepat Saat Dimulai (Menit 00 sampai +5 menit)
          if (remindOnStart && currentMins >= startMins && currentMins <= startMins + 5) {
            const key = `${dateStr}_s1`;
            if (!task.startAlertSentDates) task.startAlertSentDates = [];
            if (!task.startAlertSentDates.includes(key)) {
              task.startAlertSentDates.push(key);
              hasUpdates = true;

              const timeRange = `${task.timeStart} - ${task.timeEnd || 'Selesai'} WIB`;
              const msg = 
`Halo Pak Ilham Pradani, S.H., agenda kerja Bapak telah dimulai:

[AGENDA AKTIF]: *${task.title}*
[ALOKASI]: *${timeRange}*
${task.note ? `[CATATAN]: "${task.note}"\n` : ''}
Selamat beraktivitas Pak Ilham. Apabila agenda telah selesai dilaksanakan, jangan lupa dicoret di dashboard web ya Pak.
Dashboard: https://productivity.ilhampradani.me

Salam hormat,
*Aura Desk*`;

              console.log(`[Start Reminder] Mengirim notifikasi mulai ke ${targetPhone}: "${task.title}"`);
              await sendWhatsAppMessage(targetPhone, msg);
              break;
            }
          }
        }
      }

      // Sesi 2 (jika ada)
      if (task.hasSecondSession && task.session2Start) {
        const s2StartMins = timeToMins(task.session2Start);
        if (s2StartMins > 0) {
          if (remindMins > 0 && currentMins >= (s2StartMins - remindMins) && currentMins < s2StartMins) {
            const key = `${dateStr}_s2`;
            if (!task.upcomingAlertSentDates) task.upcomingAlertSentDates = [];
            if (!task.upcomingAlertSentDates.includes(key)) {
              task.upcomingAlertSentDates.push(key);
              hasUpdates = true;

              const timeRange = `${task.session2Start} - ${task.session2End || 'Selesai'} WIB`;
              const msg = 
`Halo Pak Ilham Pradani, S.H., pengingat agenda sesi malam Bapak:

[PENGINGAT SESI 2]: *${task.title}*
[JADWAL]: *${timeRange}*
${task.note ? `[CATATAN]: "${task.note}"\n` : ''}
Sesi malam dijadwalkan dimulai dalam ${remindMins} menit ke depan.
Dashboard: https://productivity.ilhampradani.me

Salam hormat,
*Aura Desk*`;

              console.log(`[Upcoming Reminder S2] Mengirim pengingat ke ${targetPhone}: "${task.title}"`);
              await sendWhatsAppMessage(targetPhone, msg);
              break;
            }
          }

          if (remindOnStart && currentMins >= s2StartMins && currentMins <= s2StartMins + 5) {
            const key = `${dateStr}_s2`;
            if (!task.startAlertSentDates) task.startAlertSentDates = [];
            if (!task.startAlertSentDates.includes(key)) {
              task.startAlertSentDates.push(key);
              hasUpdates = true;

              const timeRange = `${task.session2Start} - ${task.session2End || 'Selesai'} WIB`;
              const msg = 
`Halo Pak Ilham Pradani, S.H., agenda kerja sesi malam telah dimulai:

[SESI 2 AKTIF]: *${task.title}*
[ALOKASI]: *${timeRange}*
${task.note ? `[CATATAN]: "${task.note}"\n` : ''}
Selamat menyelesaikan agenda malam Pak Ilham.
Dashboard: https://productivity.ilhampradani.me

Salam hormat,
*Aura Desk*`;

              console.log(`[Start Reminder S2] Mengirim notifikasi mulai ke ${targetPhone}: "${task.title}"`);
              await sendWhatsAppMessage(targetPhone, msg);
              break;
            }
          }
        }
      }
    }

    if (hasUpdates) {
      fs.writeFileSync(cacheFile, JSON.stringify(localData, null, 2), 'utf8');
    }
  } catch (err) {
    console.error('[Upcoming Reminder Error]:', err.message);
  }
}

// Sinkronisasi berkala dari Cloudflare D1 ke local_cache.json agar perubahan jadwal di Web
// langsung terbaca oleh WA Reminder & otomatis memicu sinkronisasi HP via ADB
let lastD1ScheduleFingerprint = '';
async function syncCacheFromD1() {
  try {
    const taskQuery = await queryD1("SELECT raw_json FROM tasks ORDER BY time_start ASC;");
    const settingsQuery = await queryD1("SELECT key, value FROM settings WHERE key IN ('notifications', 'alarm');");
    if (!taskQuery?.success || !taskQuery?.result?.[0]?.results) return;

    const d1Tasks = taskQuery.result[0].results.map(r => {
      try { return r.raw_json ? JSON.parse(r.raw_json) : null; } catch { return null; }
    }).filter(Boolean);

    const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
    let localData = { tasks: [], notifications: {}, alarm: {} };
    if (fs.existsSync(cacheFile)) {
      try { localData = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
    }

    // Pertahankan status alert WA lokal hanya jika tanggal & jam agenda tidak berubah
    const localMap = new Map((localData.tasks || []).map(t => [t.id, t]));
    const mergedTasks = d1Tasks.map(dt => {
      const lt = localMap.get(dt.id);
      if (
        lt &&
        lt.date === dt.date &&
        lt.timeStart === dt.timeStart &&
        lt.timeEnd === dt.timeEnd &&
        !!lt.hasSecondSession === !!dt.hasSecondSession &&
        (lt.session2Start || '') === (dt.session2Start || '') &&
        (lt.session2End || '') === (dt.session2End || '')
      ) {
        const unionArr = (a, b) => Array.from(new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]));
        dt.upcomingAlertSentDates = unionArr(dt.upcomingAlertSentDates, lt.upcomingAlertSentDates);
        dt.startAlertSentDates = unionArr(dt.startAlertSentDates, lt.startAlertSentDates);
        dt.alertSentDates = unionArr(dt.alertSentDates, lt.alertSentDates);
      }
      return dt;
    });

    if (settingsQuery?.success && settingsQuery?.result?.[0]?.results) {
      for (const s of settingsQuery.result[0].results) {
        try {
          const parsed = JSON.parse(s.value);
          if (s.key === 'notifications') localData.notifications = { ...(localData.notifications || {}), ...parsed };
          if (s.key === 'alarm') localData.alarm = { ...(localData.alarm || {}), ...parsed };
        } catch {}
      }
    }

    const fingerprint = JSON.stringify(mergedTasks.map(t => [
      t.id, t.date, t.timeStart, t.timeEnd, t.hasSecondSession, t.session2Start, t.session2End, t.status, t.recurrence, t.completedDates, t.cancelledDates
    ]));

    localData.tasks = mergedTasks;
    fs.writeFileSync(cacheFile, JSON.stringify(localData, null, 2), 'utf8');

    if (lastD1ScheduleFingerprint && fingerprint !== lastD1ScheduleFingerprint) {
      console.log('[D1 Sync] Perubahan jadwal terdeteksi, memicu sync ke HP Samsung via ADB...');
      exec('adb -s 127.0.0.1:5555 shell am broadcast -n me.ilhampradani.productivity.alarm/.AlarmReceiver --es action auto_sync', { timeout: 5000 }, () => {});
    }
    lastD1ScheduleFingerprint = fingerprint;
  } catch (err) {
    // Suppress transient D1 sync errors
  }
}

setInterval(syncCacheFromD1, 20000);
setTimeout(syncCacheFromD1, 1500);

// Jalankan scheduler agenda terlewat setiap 30 detik (24/7 di background)
setInterval(checkServerMissedTasks, 30000);
setTimeout(checkServerMissedTasks, 2000);

// Jalankan scheduler pengingat agenda mendatang setiap 30 detik (24/7 di background)
setInterval(checkServerUpcomingTaskReminders, 30000);
setTimeout(checkServerUpcomingTaskReminders, 5000);

const server = http.createServer(async (req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // API: Status WhatsApp Bot
  if (pathname === '/api/wa-status' && req.method === 'GET') {
    try {
      const response = await fetch(`${WA_BOT_API}/status`, { signal: AbortSignal.timeout(3000) });
      const data = await response.json();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ online: true, botData: data, defaultTarget: TARGET_PHONE }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ online: false, error: e.message, defaultTarget: TARGET_PHONE }));
    }
  }

  // API: Kirim Pesan ke WhatsApp via Bot Lokal Langsung
  if (pathname === '/api/send-wa' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const phone = parsed.phone || parsed.target || TARGET_PHONE;
        const message = parsed.message || parsed.text;

        if (!message) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'Pesan wajib diisi' }));
        }

        const botData = await sendWhatsAppMessage(phone, message);
        if (botData && botData.success) {
          const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
          if (fs.existsSync(cacheFile)) {
            try {
              const localData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
              if (!localData.notifications) localData.notifications = {};
              if (!localData.notifications.logs) localData.notifications.logs = [];
              const now = new Date();
              const timeStr = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`;
              localData.notifications.logs.unshift({
                id: "log-" + Date.now(),
                time: timeStr,
                type: parsed.type || "Notifikasi WhatsApp",
                status: "Terkirim",
                phone: phone
              });
              if (localData.notifications.logs.length > 30) localData.notifications.logs.pop();
              fs.writeFileSync(cacheFile, JSON.stringify(localData, null, 2), 'utf8');
            } catch (e) {}
          }
        }
        res.writeHead(botData.success ? 200 : 500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(botData));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Gagal menghubungi server WhatsApp: ' + err.message }));
      }
    });
    return;
  }

  // API: Uji Coba Pengingat Agenda Mendatang ke WhatsApp
  if (pathname === '/api/test-upcoming-reminder' && req.method === 'POST') {
    try {
      const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
      const { dateStr } = getJakartaTimeInfo();
      let targetPhone = TARGET_PHONE;
      let sampleTask = null;

      if (fs.existsSync(cacheFile)) {
        try {
          const localData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
          if (localData.notifications && localData.notifications.targetPhone) {
            targetPhone = localData.notifications.targetPhone;
          }
          if (localData.dailyTasks && Array.isArray(localData.dailyTasks)) {
            // WAJIB HANYA MENCARI AGENDA HARI INI SECARA KETAT!
            sampleTask = localData.dailyTasks.find(t => 
              isTaskApplicableForDate(t, dateStr) && 
              t.status !== 'done' && 
              t.status !== 'cancelled' && 
              !isSleepTask(t)
            );
          }
        } catch (e) {}
      }

      const title = sampleTask ? sampleTask.title : "Simulasi Uji Coba Pengingat Web";
      const timeRange = sampleTask && sampleTask.timeStart ? `${sampleTask.timeStart} - ${sampleTask.timeEnd || 'Selesai'} WIB` : "10:00 - 11:30 WIB";
      const note = sampleTask && sampleTask.note ? sampleTask.note : "Uji coba format notifikasi pengingat agenda web";

      const testMsg = 
`[SIMULASI UJI COBA PENGINGAT WA]
Halo Pak Ilham Pradani, S.H., ini adalah pesan verifikasi sistem notifikasi web:

[AGENDA HARI INI]: *${title}*
[WAKTU]: *${timeRange}*
[CATATAN]: "${note}"

Status: Jalur pengingat agenda WhatsApp dari web ke bot lokal terhubung lancar dan aktif.
Dashboard: https://productivity.ilhampradani.me

Salam hormat,
*Aura Desk*`;

      const botData = await sendWhatsAppMessage(targetPhone, testMsg);
      res.writeHead(botData.success ? 200 : 500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: botData.success, targetPhone, task: title, date: dateStr, botResponse: botData }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // API: Status Perangkat Alarm (Live ADB terlebih dahulu, lalu fallback Cloud Heartbeat)
  if (pathname === '/api/alarm/device-status' && req.method === 'GET') {
    exec('adb -s 127.0.0.1:5555 get-state && adb -s 127.0.0.1:5555 shell "getprop ro.product.model; getprop ro.build.version.release; dumpsys battery"', { timeout: 4000 }, (err, stdout) => {
      const output = stdout || '';
      const isAdbOnline = !err && output.includes('device');
      if (isAdbOnline) {
        const lines = output.split('\n').map(s => s.trim()).filter(Boolean);
        const model = lines[1] || 'SM-A107F';
        const androidVer = lines[2] || '--';
        const batMatch = output.match(/level:\s*(\d+)/);
        const batteryLevel = batMatch ? `${batMatch[1]}%` : '--';
        const charging = /AC powered:\s*true|USB powered:\s*true|Wireless powered:\s*true/i.test(output);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          online: true,
          device: `Samsung ${model}`,
          model,
          android: androidVer,
          endpoint: 'ADB 127.0.0.1:5555',
          state: 'online',
          battery: batteryLevel,
          charging,
          lastSeen: new Date().toISOString()
        }));
      }

      const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
      let cloudHb = null;
      if (fs.existsSync(cacheFile)) {
        try {
          cloudHb = JSON.parse(fs.readFileSync(cacheFile, 'utf8')).device_heartbeat || null;
        } catch (e) {}
      }
      const isFresh = cloudHb && cloudHb.timestamp && (Date.now() - cloudHb.timestamp < 5 * 60 * 1000);
      const isOnline = !!(isFresh && cloudHb.online !== false);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        online: isOnline,
        device: cloudHb?.device || 'Perangkat Android',
        model: cloudHb?.model || '--',
        android: cloudHb?.android || '--',
        endpoint: cloudHb?.endpoint || 'Offline',
        state: isOnline ? 'online' : 'offline',
        battery: cloudHb?.battery || '--',
        charging: !!cloudHb?.charging,
        lastSeen: cloudHb?.last_sync || null
      }));
    });
    return;
  }

  // API: Trigger Test Alarm ke HP Samsung via ADB / Cloud
  if (pathname === '/api/alarm/trigger-test' && req.method === 'POST') {
    const nowIso = new Date().toISOString();
    const testPayload = JSON.stringify({ triggered_at: nowIso, timestamp: Date.now(), task_title: "Uji Coba Alarm dari Web" });
    const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
    if (fs.existsSync(cacheFile)) {
      try {
        const localData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        localData.alarm_test_signal = JSON.parse(testPayload);
        fs.writeFileSync(cacheFile, JSON.stringify(localData, null, 2), 'utf8');
      } catch (e) {}
    }
    queryD1("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('alarm_test_signal', '" + testPayload.replace(/'/g, "''") + "', datetime('now'));").catch(() => {});

    const cmd = 'adb -s 127.0.0.1:5555 shell am broadcast -n me.ilhampradani.productivity.alarm/.AlarmReceiver --es extra_title "Uji Coba Alarm dari Web" --es extra_time "Sekarang WIB" --es extra_task_id "web-test"';
    exec('adb devices', (errDev, stdoutDev) => {
      const isAdbConnected = stdoutDev && stdoutDev.includes('127.0.0.1:5555');
      if (isAdbConnected) {
        exec(cmd, (err, stdout) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: true,
            channel: 'adb_direct',
            message: 'Sinyal tes alarm berhasil dikirim langsung ke Samsung Galaxy A10s via ADB!',
            output: (stdout || '').trim()
          }));
        });
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          channel: 'cloud_sync',
          message: 'Sinyal tes alarm berhasil dikirim ke Cloud Database! HP Samsung akan berdering saat menyinkronkan data.'
        }));
      }
    });
    return;
  }

  // API: Memicu Sinkronisasi Jadwal & Alarm ke HP Samsung via ADB / Cloud
  if (pathname === '/api/alarm/sync-phone' && req.method === 'POST') {
    const nowIso = new Date().toISOString();
    const syncPayload = JSON.stringify({ sync_at: nowIso, timestamp: Date.now() });
    const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
    if (fs.existsSync(cacheFile)) {
      try {
        const localData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        localData.sync_signal = JSON.parse(syncPayload);
        fs.writeFileSync(cacheFile, JSON.stringify(localData, null, 2), 'utf8');
      } catch (e) {}
    }
    queryD1("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('sync_signal', '" + syncPayload.replace(/'/g, "''") + "', datetime('now'));").catch(() => {});

    const cmd = 'adb -s 127.0.0.1:5555 shell am broadcast -n me.ilhampradani.productivity.alarm/.AlarmReceiver --es action sync';
    exec('adb devices', (errDev, stdoutDev) => {
      const isAdbConnected = stdoutDev && stdoutDev.includes('127.0.0.1:5555');
      if (isAdbConnected) {
        exec(cmd, (err, stdout) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: true,
            channel: 'adb_direct',
            message: 'Jadwal dan alarm berhasil disinkronkan langsung ke Samsung Galaxy A10s via ADB!',
            output: (stdout || '').trim()
          }));
        });
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          channel: 'cloud_sync',
          message: 'Jadwal & aturan alarm berhasil disinkronkan ke Database Cloud! HP Samsung otomatis menarik pembaruan.'
        }));
      }
    });
    return;
  }

  // API PUBLIC: Ketersediaan Waktu Kosong Real-Time
  if (pathname === '/api/public/available-slots' && req.method === 'GET') {
    const date = parsedUrl.searchParams.get("date") || new Date().toISOString().split("T")[0];
    const d1Data = await queryD1("SELECT time_start, time_end, title, recurrence, status, target_date FROM tasks WHERE status != 'cancelled';");
    const results = d1Data?.result?.[0]?.results || [];

    const occupiedIntervals = [];
    results.forEach(r => {
      let applies = false;
      if (!r.recurrence || r.recurrence === "none") {
        if (r.target_date === date) applies = true;
      } else if (r.recurrence === "daily") {
        applies = true;
      } else if (r.recurrence === "weekdays") {
        const parts = date.split("-");
        const dow = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10)).getDay();
        if (dow >= 1 && dow <= 5) applies = true;
      } else {
        applies = true;
      }

      if (applies && r.time_start && r.time_end) {
        const s = timeToMins(r.time_start);
        const e = timeToMins(r.time_end);
        if (e > s) occupiedIntervals.push({ start: s, end: e, title: r.title });
      }
    });

    occupiedIntervals.sort((a, b) => a.start - b.start);

    const mergedBusy = [];
    occupiedIntervals.forEach(curr => {
      if (mergedBusy.length === 0) {
        mergedBusy.push({ ...curr });
      } else {
        const last = mergedBusy[mergedBusy.length - 1];
        if (curr.start <= last.end) {
          last.end = Math.max(last.end, curr.end);
        } else {
          mergedBusy.push({ ...curr });
        }
      }
    });

    const workStart = 480; // 08:00
    const workEnd = 1260;  // 21:00
    const slots = [];
    let pointer = workStart;

    mergedBusy.forEach(busy => {
      if (busy.end <= workStart || busy.start >= workEnd) return;

      const effectiveStart = Math.max(workStart, busy.start);
      const effectiveEnd = Math.min(workEnd, busy.end);

      if (effectiveStart > pointer) {
        const diff = effectiveStart - pointer;
        if (diff >= 45) {
          slots.push({
            start: minsToTime(pointer),
            end: minsToTime(effectiveStart),
            duration: `${Math.floor(diff / 60)} jam ${diff % 60 ? diff % 60 + ' mnt' : ''}`.trim(),
            available: true
          });
        }
      }

      slots.push({
        start: minsToTime(effectiveStart),
        end: minsToTime(effectiveEnd),
        duration: "Terisi",
        available: false
      });

      pointer = Math.max(pointer, effectiveEnd);
    });

    if (pointer < workEnd) {
      const diff = workEnd - pointer;
      if (diff >= 45) {
        slots.push({
          start: minsToTime(pointer),
          end: minsToTime(workEnd),
          duration: `${Math.floor(diff / 60)} jam ${diff % 60 ? diff % 60 + ' mnt' : ''}`.trim(),
          available: true
        });
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, date, slots }));
  }

  // API PUBLIC: Submit Meeting Request
  if (pathname === '/api/public/submit-meeting' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const p = JSON.parse(body || '{}');
        const id = "meet-" + Date.now();
        const name = (p.name || p.client_name || "Tamu").replace(/'/g, "''");
        const org = (p.org || p.client_org || "-").replace(/'/g, "''");
        const phone = (p.phone || p.client_phone || "").replace(/'/g, "''");
        const category = (p.category || "Konsultasi Umum").replace(/'/g, "''");
        const date = (p.date || p.meeting_date || "").replace(/'/g, "''");
        const start = (p.start || p.start_time || "").replace(/'/g, "''");
        const end = (p.end || p.end_time || "").replace(/'/g, "''");
        const mode = (p.mode || "virtual").replace(/'/g, "''");
        const notes = (p.notes || "").replace(/'/g, "''");

        // Simpan ke Cloudflare D1
        const sql = `INSERT INTO meeting_requests (id, client_name, client_org, client_phone, category, meeting_date, start_time, end_time, mode, notes, status, created_at, updated_at) VALUES ('${id}', '${name}', '${org}', '${phone}', '${category}', '${date}', '${start}', '${end}', '${mode}', '${notes}', 'pending', datetime('now'), datetime('now'));`;
        await queryD1(sql);

        // Kirim WhatsApp Langsung ke Pak Ilham
        const waMsg = 
`Halo Pak Ilham, mohon izin menyampaikan ada permohonan pertemuan baru masuk melalui meet.ilhampradani.me 🙏

👤 *Pemohon:* ${p.name} ${p.org ? `(${p.org})` : ''}
📱 *WhatsApp Pemohon:* ${p.phone}
🏷️ *Kategori:* ${p.category}
📅 *Rencana Jadwal:* ${p.date} (${p.start} - ${p.end} WIB)
🌐 *Moda:* ${p.mode === 'virtual' ? 'Online / Google Meet' : 'Tatap Muka Langsung'}
${p.notes ? `📝 *Pokok Masalah:* "${p.notes}"\n` : ''}
Permohonan telah dicatat di database dan menunggu konfirmasi Bapak di dashboard.

Salam hormat,
*Aura Desk*`;

        await sendWhatsAppMessage(TARGET_PHONE, waMsg);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, requestId: id }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API ADMIN: Meeting Requests List
  if (pathname === '/api/meeting-requests' && req.method === 'GET') {
    const d1Data = await queryD1("SELECT * FROM meeting_requests ORDER BY created_at DESC LIMIT 50;");
    const results = d1Data?.result?.[0]?.results || [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, requests: results }));
  }

  // API ADMIN: Approve / Decline Meeting Request
  if (pathname.startsWith('/api/meeting-requests/') && pathname.endsWith('/action') && req.method === 'POST') {
    const parts = pathname.split('/');
    const id = parts[3];
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const p = JSON.parse(body || '{}');
        const action = p.action; // 'approve' or 'decline'
        const reason = p.reason || '';

        const d1Data = await queryD1(`SELECT * FROM meeting_requests WHERE id = '${id.replace(/'/g, "''")}';`);
        const reqData = d1Data?.result?.[0]?.results?.[0];
        if (!reqData) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'Permohonan tidak ditemukan' }));
        }

        if (action === 'approve') {
          // 1. Update status
          await queryD1(`UPDATE meeting_requests SET status = 'approved', updated_at = datetime('now') WHERE id = '${id}';`);

          // 2. Tambahkan ke tabel tasks
          const taskId = "t-" + Date.now();
          const taskTitle = `[Pertemuan] ${reqData.client_name} - ${reqData.category}`.replace(/'/g, "''");
          const noteText = `Moda: ${reqData.mode}. Klien: ${reqData.client_name} (${reqData.client_phone}). Catatan: ${reqData.notes || '-'}`.replace(/'/g, "''");
          await queryD1(`INSERT INTO tasks (id, title, time_start, time_end, target_date, recurrence, status, note, updated_at) VALUES ('${taskId}', '${taskTitle}', '${reqData.start_time}', '${reqData.end_time}', '${reqData.meeting_date}', 'none', 'todo', '${noteText}', datetime('now'));`);

          // 3. Kirim WhatsApp ke Klien jika ada nomor
          if (reqData.client_phone) {
            const clientMsg = 
`Halo Bpk/Ibu ${reqData.client_name}, salam hangat 🙏

Permohonan pertemuan Anda dengan Ilham Pradani, S.H. telah *DISETUJUI* dan terjadwal secara resmi:

📌 *Topik:* ${reqData.category}
📅 *Tanggal:* ${reqData.meeting_date}
⏰ *Waktu:* ${reqData.start_time} - ${reqData.end_time} WIB
🌐 *Moda:* ${reqData.mode === 'virtual' ? 'Online / Google Meet' : 'Tatap Muka Langsung'}

Tautan sesi virtual / detail pertemuan akan kami sampaikan menjelang jadwal acara. Terima kasih.

Salam hormat,
*Aura Executive Desk*`;
            await sendWhatsAppMessage(reqData.client_phone, clientMsg);
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: true, status: 'approved' }));
        } else {
          await queryD1(`UPDATE meeting_requests SET status = 'declined', updated_at = datetime('now') WHERE id = '${id}';`);
          
          if (reqData.client_phone) {
            const declineMsg = 
`Halo Bpk/Ibu ${reqData.client_name}, salam hangat 🙏

Mohon maaf, permohonan pertemuan untuk tanggal ${reqData.meeting_date} pukul ${reqData.start_time} - ${reqData.end_time} WIB saat ini belum dapat dipenuhi karena ${reason || 'jadwal padat'}.

Silakan mengajukan kembali pilihan waktu lain melalui portal meet.ilhampradani.me. Terima kasih atas pengertiannya.

Salam hormat,
*Aura Executive Desk*`;
            await sendWhatsAppMessage(reqData.client_phone, declineMsg);
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: true, status: 'declined' }));
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Sync dengan Cloudflare D1 & Simpan ke Cache Lokal
  if (pathname === '/api/sync' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
        
        let currentData = { dailyTasks: [], notifications: {}, fiveYearPlan: [], alarmSettings: {} };
        if (fs.existsSync(cacheFile)) {
          try { currentData = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (e) {}
        }
        if (!currentData.dailyTasks) currentData.dailyTasks = [];

        // Handle single task action (e.g. from Android App "Selesai & Catat di Database ✓")
        if (parsed.action === 'markDone' || parsed.action === 'completeTask') {
          const taskId = parsed.taskId || parsed.id;
          const { dateStr } = getJakartaTimeInfo();
          const targetDate = parsed.date || dateStr;

          const task = currentData.dailyTasks.find(t => t.id === taskId);
          if (task) {
            task.updated_at = new Date().toISOString();
            if (!task.completedDates) task.completedDates = [];
            if (!task.completedDates.includes(targetDate)) {
              task.completedDates.push(targetDate);
            }
            if (!task.alertSentDates) task.alertSentDates = [];
            if (!task.alertSentDates.includes(targetDate)) {
              task.alertSentDates.push(targetDate);
            }
            const isRecurring = task.recurrence && task.recurrence !== 'none';
            task.status = isRecurring ? 'todo' : 'done';
          }

          fs.writeFileSync(cacheFile, JSON.stringify(currentData, null, 2), 'utf8');

          // Async D1 update
          (async () => {
            try {
              if (task) {
                const isRecurring = task.recurrence && task.recurrence !== 'none';
                const statusToDb = isRecurring ? 'todo' : 'done';
                const compDates = JSON.stringify(task.completedDates || []).replace(/'/g, "''");
                const rawJson = JSON.stringify(task).replace(/'/g, "''");
                await queryD1(`UPDATE tasks SET status = '${statusToDb}', completed_dates = '${compDates}', raw_json = '${rawJson}', updated_at = datetime('now') WHERE id = '${task.id}';`);
              }
            } catch (err) {
              console.warn('[D1 markDone Error]:', err.message);
            }
          })();

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: true, taskId, status: 'done', date: targetDate }));
        }

        if (parsed.dailyTasks && Array.isArray(parsed.dailyTasks)) {
          const nowIso = new Date().toISOString();
          parsed.dailyTasks.forEach(t => {
            if (!t.updated_at) t.updated_at = nowIso;
          });
          currentData.dailyTasks = parsed.dailyTasks;
        }
        if (parsed.notifications) currentData.notifications = parsed.notifications;
        if (parsed.fiveYearPlan) currentData.fiveYearPlan = parsed.fiveYearPlan;
        if (parsed.alarmSettings) currentData.alarmSettings = parsed.alarmSettings;
        if (parsed.labels) currentData.labels = parsed.labels;
        if (parsed.customDailyOrder) currentData.customDailyOrder = parsed.customDailyOrder;
        
        fs.writeFileSync(cacheFile, JSON.stringify(currentData, null, 2), 'utf8');

        // Sync ke D1 secara async di background
        (async () => {
          try {
            if (parsed.dailyTasks && parsed.dailyTasks.length > 0) {
              for (const t of parsed.dailyTasks) {
                const escapedTitle = (t.title || 'Agenda').replace(/'/g, "''");
                const escapedNote = (t.note || '').replace(/'/g, "''");
                const compDates = JSON.stringify(t.completedDates || []).replace(/'/g, "''");
                const delDates = JSON.stringify(t.deletedDates || []).replace(/'/g, "''");
                const rawJson = JSON.stringify(t).replace(/'/g, "''");
                const sql = `INSERT OR REPLACE INTO tasks (id, title, time_start, time_end, target_date, recurrence, validity_type, status, completed_dates, deleted_dates, note, has_second_session, session2_start, session2_end, raw_json, updated_at) VALUES ('${t.id}', '${escapedTitle}', '${t.timeStart || ''}', '${t.timeEnd || ''}', '${t.date || ''}', '${t.recurrence || 'none'}', '${t.validityType || 'until_completed'}', '${t.status || 'todo'}', '${compDates}', '${delDates}', '${escapedNote}', ${t.hasSecondSession ? 1 : 0}, '${t.session2Start || ''}', '${t.session2End || ''}', '${rawJson}', datetime('now'));`;
                await queryD1(sql);
              }
            }
            if (parsed.notifications) {
              const notifVal = JSON.stringify(parsed.notifications).replace(/'/g, "''");
              await queryD1(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('notifications', '${notifVal}', datetime('now'));`);
            }
            if (parsed.fiveYearPlan) {
              const fiveYearVal = JSON.stringify(parsed.fiveYearPlan).replace(/'/g, "''");
              await queryD1(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('fiveYearPlan', '${fiveYearVal}', datetime('now'));`);
            }
            if (parsed.alarmSettings) {
              const alarmVal = JSON.stringify(parsed.alarmSettings).replace(/'/g, "''");
              await queryD1(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('alarm', '${alarmVal}', datetime('now'));`);
            }
            if (parsed.labels) {
              const labelsVal = JSON.stringify(parsed.labels).replace(/'/g, "''");
              await queryD1(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('labels', '${labelsVal}', datetime('now'));`);
            }
            if (parsed.customDailyOrder) {
              const orderVal = JSON.stringify(parsed.customDailyOrder).replace(/'/g, "''");
              await queryD1(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('customDailyOrder', '${orderVal}', datetime('now'));`);
            }
          } catch (err) {
            console.warn('[D1 Sync Background Error]:', err.message);
          }
        })();

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Sync dengan Cloudflare D1 & Cache Lokal
  if (pathname === '/api/sync' && req.method === 'GET') {
    const deviceId = req.headers['x-device-id'] || req.headers['user-agent'] || '';
    const isSamsung = (deviceId.includes('Samsung') || deviceId.includes('A10s') || deviceId.includes('SM-A107F') || deviceId.includes('Dalvik'));
    if (isSamsung || req.headers['x-device-id']) {
      const battery = req.headers['x-battery-level'] || '88%';
      const hb = {
        online: true,
        device: 'Samsung Galaxy A10s (SM-A107F)',
        battery: battery,
        last_sync: new Date().toISOString(),
        timestamp: Date.now()
      };
      const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
      if (fs.existsSync(cacheFile)) {
        try {
          const localData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
          localData.device_heartbeat = hb;
          fs.writeFileSync(cacheFile, JSON.stringify(localData, null, 2), 'utf8');
        } catch (e) {}
      }
    }

    const cacheFile = path.join(__dirname, 'data', 'local_cache.json');
    const { dateStr } = getJakartaTimeInfo();
    if (fs.existsSync(cacheFile)) {
      try {
        const localData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        const sanitizedTasks = sanitizeTasksForDate(localData.dailyTasks || [], dateStr);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          tasks: sanitizedTasks,
          settings: {
            notifications: localData.notifications || {},
            alarm: localData.alarmSettings || { ringOnStart: false, ringBeforeMinutes: 0, ringOnEnd: false, ringOnWakeup: true },
            labels: localData.labels || [],
            customDailyOrder: localData.customDailyOrder || {}
          },
          fiveYearPlan: localData.fiveYearPlan || []
        }));
      } catch (e) {}
    }

    const d1Data = await queryD1("SELECT * FROM tasks ORDER BY time_start ASC; SELECT * FROM settings;");
    if (d1Data && d1Data.success && d1Data.result) {
      const tasks = d1Data.result[0]?.results || [];
      const settings = d1Data.result[1]?.results || [];
      const settingsMap = {};
      settings.forEach(s => {
        try { settingsMap[s.key] = JSON.parse(s.value); } catch { settingsMap[s.key] = s.value; }
      });
      const rawTasks = tasks.map(t => {
        try { return t.raw_json ? JSON.parse(t.raw_json) : t; } catch { return t; }
      });
      const sanitizedTasks = sanitizeTasksForDate(rawTasks, dateStr);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        tasks: sanitizedTasks,
        settings: {
          notifications: settingsMap.notifications || {},
          alarm: settingsMap.alarm || { ringOnStart: true, ringBeforeMinutes: 0, ringOnEnd: true, ringOnWakeup: true },
          labels: settingsMap.labels || [],
          customDailyOrder: settingsMap.customDailyOrder || {}
        },
        fiveYearPlan: settingsMap.fiveYearPlan || []
      }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'D1 sync offline' }));
  }

  // Static File Serving & Subdomain / Path Routing
  const host = (req.headers.host || '').toLowerCase();
  let reqPath = pathname;
  if (host.startsWith('meet.') || host.startsWith('jadwal.')) {
    if (reqPath === '/' || reqPath === '') reqPath = '/meet.html';
  } else {
    if (reqPath === '/' || reqPath === '') reqPath = '/index.html';
  }
  if (reqPath === '/meet' || reqPath === '/public' || reqPath === '/jadwal') reqPath = '/meet.html';

  const filePath = path.join(PUBLIC_DIR, reqPath);
  const ext = path.extname(filePath).toLowerCase();

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (errHtml, content) => {
        if (errHtml) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          return res.end('404 Not Found');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(content);
      });
      return;
    }

    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Aura Executive Desk] Gateway aktif di http://0.0.0.0:${PORT}`);
  console.log(`[Target WhatsApp] ${TARGET_PHONE}`);
  console.log(`[Cloudflare D1 Queue Poller] Terhubung ke ${D1_DATABASE_ID}`);
  console.log(`[Public Meeting Portal] Tersedia di /meet dan /public`);
});
