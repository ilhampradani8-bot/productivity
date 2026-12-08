/**
 * Aura Executive Desk & Public Meeting Portal - Cloudflare Worker Backend
 * Powered by Cloudflare Workers & Cloudflare D1
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Content-Type": "application/json; charset=utf-8"
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: CORS_HEADERS
  });
}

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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: CORS_HEADERS
      });
    }

    // Direct SEO Routes (robots.txt & sitemap.xml)
    if (url.pathname === "/robots.txt") {
      const robots = `User-agent: *\nAllow: /\n\nUser-agent: Googlebot\nAllow: /\n\nSitemap: https://meet.ilhampradani.me/sitemap.xml\nSitemap: https://productivity.ilhampradani.me/sitemap.xml\n`;
      return new Response(robots, {
        headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "public, max-age=86400" }
      });
    }

    if (url.pathname === "/sitemap.xml") {
      const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://meet.ilhampradani.me/</loc>
    <lastmod>2026-11-27T02:00:00+08:00</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>https://productivity.ilhampradani.me/</loc>
    <lastmod>2026-11-27T02:00:00+08:00</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
</urlset>`;
      return new Response(sitemap, {
        headers: { "Content-Type": "application/xml; charset=UTF-8", "Cache-Control": "public, max-age=86400" }
      });
    }

    // API Routes
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(url, request, env);
      } catch (err) {
        return jsonResponse({ success: false, error: err.message }, 500);
      }
    }

    // Routing for Public Subdomain (meet.* or jadwal.* or /meet)
    const isPublicSubdomain = url.hostname.startsWith("meet.") || url.hostname.startsWith("jadwal.") || url.pathname === "/meet" || url.pathname === "/public";
    if (isPublicSubdomain && (url.pathname === "/" || url.pathname === "/meet" || url.pathname === "/public")) {
      if (env.ASSETS) {
        const meetReq = new Request(new URL("/meet.html", request.url), request);
        return await env.ASSETS.fetch(meetReq);
      }
    }

    // Serve Static Assets via Cloudflare Worker Assets
    if (env.ASSETS) {
      return await env.ASSETS.fetch(request);
    }

    return new Response("Aura Executive Desk - Static Assets Binding Missing", { status: 404 });
  }
};

async function handleApi(url, request, env) {
  const db = env.DB;
  if (!db) {
    return jsonResponse({ success: false, error: "D1 Database binding 'DB' not configured" }, 500);
  }

  const path = url.pathname;
  const method = request.method;

  // Health check
  if (path === "/api/health" && method === "GET") {
    return jsonResponse({
      status: "ok",
      service: "aura-desk-edge",
      database: "Cloudflare D1",
      region: "APAC",
      timestamp: new Date().toISOString()
    });
  }

  // 1. PUBLIC: Real-time Available Empty Time Slots
  if (path === "/api/public/available-slots" && method === "GET") {
    const date = url.searchParams.get("date") || new Date().toISOString().split("T")[0];

    // Ambil seluruh tugas untuk tanggal ini
    const { results } = await db.prepare(
      "SELECT time_start, time_end, title, recurrence, status, target_date, raw_json FROM tasks WHERE status != 'cancelled'"
    ).all();

    const occupiedIntervals = [];

    (results || []).forEach(r => {
      let applies = false;
      const targetDate = r.target_date || "";

      // 1. Batasan Tanggal Mulai: Agenda tidak pernah berlaku sebelum tanggal mulai
      if (targetDate && date < targetDate) {
        return;
      }

      if (!r.recurrence || r.recurrence === "none") {
        if (targetDate === date) applies = true;
      } else if (r.recurrence === "daily") {
        applies = true;
      } else if (r.recurrence === "weekdays") {
        const parts = date.split("-");
        const dow = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10)).getDay();
        if (dow >= 1 && dow <= 5) applies = true;
      } else if (r.recurrence === "weekends") {
        const parts = date.split("-");
        const dow = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10)).getDay();
        if (dow === 0 || dow === 6) applies = true;
      } else if (r.recurrence && r.recurrence.startsWith("weekly_")) {
        const parts = date.split("-");
        const dow = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10)).getDay();
        const dayMap = {
          "weekly_sunday": 0, "weekly_monday": 1, "weekly_tuesday": 2,
          "weekly_wednesday": 3, "weekly_thursday": 4, "weekly_friday": 5, "weekly_saturday": 6
        };
        if (dayMap[r.recurrence] !== undefined) {
          applies = (dow === dayMap[r.recurrence]);
        } else if (r.recurrence === "weekly_day" && targetDate) {
          const p2 = targetDate.split("-");
          const dow2 = new Date(parseInt(p2[0], 10), parseInt(p2[1], 10) - 1, parseInt(p2[2], 10)).getDay();
          applies = (dow === dow2);
        }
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

    // Merge overlapping busy intervals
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

    // Compute Free Slots during working hours (08:00 - 21:00 / 480 to 1260 mins)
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
        if (diff >= 45) { // Minimal slot 45 menit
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

    return jsonResponse({ success: true, date, slots });
  }

  // 2. PUBLIC: Submit Meeting / Consultation Request
  if (path === "/api/public/submit-meeting" && method === "POST") {
    const body = await request.json();
    const id = "meet-" + Date.now() + "-" + Math.random().toString(36).substring(2, 6);

    const name = body.name || body.client_name || "Tamu";
    const org = body.org || body.client_org || "-";
    const phone = body.phone || body.client_phone || "";
    const category = body.category || "Konsultasi Umum";
    const date = body.date || body.meeting_date || "";
    const start = body.start || body.start_time || "";
    const end = body.end || body.end_time || "";
    const mode = body.mode || "virtual";
    const notes = body.notes || "";

    if (!phone || !date || !start || !end) {
      return jsonResponse({ success: false, error: "Nomor WhatsApp, tanggal, dan rentang jam wajib diisi." }, 400);
    }

    // 1. Simpan ke tabel meeting_requests di D1
    await db.prepare(`
      INSERT INTO meeting_requests (
        id, client_name, client_org, client_phone, category, meeting_date, 
        start_time, end_time, mode, notes, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', datetime('now'), datetime('now'))
    `).bind(id, name, org, phone, category, date, start, end, mode, notes).run();

    // 2. Kirim Notifikasi WhatsApp Instan ke Pak Ilham (6288971071138)
    const waText = 
`Halo Pak Ilham, mohon izin menyampaikan ada permohonan pertemuan baru masuk melalui meet.ilhampradani.me 🙏

👤 *Pemohon:* ${name} ${org !== '-' ? `(${org})` : ''}
📱 *WhatsApp Pemohon:* ${phone}
🏷️ *Kategori:* ${category}
📅 *Rencana Jadwal:* ${date} (${start} - ${end} WIB)
🌐 *Moda:* ${mode === 'virtual' ? 'Online / Google Meet' : 'Tatap Muka Langsung'}
${notes ? `📝 *Pokok Masalah:* "${notes}"\n` : ''}
Permohonan telah dicatat di database dan menunggu konfirmasi Bapak di dashboard.

Salam hormat,
*Aura Desk*`;

    const notifId = "notif-" + Date.now();
    await db.prepare(`
      INSERT INTO notification_queue (id, phone, message, type, status, created_at)
      VALUES (?, '6288971071138', ?, 'Pengajuan Pertemuan', 'pending', datetime('now'))
    `).bind(notifId, waText).run();

    return jsonResponse({ success: true, requestId: id });
  }

  // 3. ADMIN: Get Meeting Requests
  if (path === "/api/meeting-requests" && method === "GET") {
    const { results } = await db.prepare("SELECT * FROM meeting_requests ORDER BY created_at DESC LIMIT 50").all();
    return jsonResponse({ success: true, requests: results || [] });
  }

  // 4. ADMIN: Approve / Decline Meeting Request
  if (path.startsWith("/api/meeting-requests/") && path.endsWith("/action") && method === "POST") {
    const parts = path.split("/");
    const id = parts[3];
    const body = await request.json();
    const action = body.action; // 'approve' or 'decline'

    const reqData = await db.prepare("SELECT * FROM meeting_requests WHERE id = ?").bind(id).first();
    if (!reqData) {
      return jsonResponse({ success: false, error: "Permohonan tidak ditemukan" }, 404);
    }

    if (action === "approve") {
      // 1. Update status
      await db.prepare("UPDATE meeting_requests SET status = 'approved', updated_at = datetime('now') WHERE id = ?").bind(id).run();

      // 2. Tambahkan ke tabel tasks
      const taskId = "t-" + Date.now();
      const taskTitle = `[Pertemuan] ${reqData.client_name} - ${reqData.category}`;
      await db.prepare(`
        INSERT INTO tasks (
          id, title, time_start, time_end, target_date, recurrence, 
          status, note, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'none', 'todo', ?, datetime('now'))
      `).bind(taskId, taskTitle, reqData.start_time, reqData.end_time, reqData.meeting_date, `Moda: ${reqData.mode}. Klien: ${reqData.client_name} (${reqData.client_phone}). Catatan: ${reqData.notes}`).run();

      // 3. Kirim WhatsApp ke Klien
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

      await db.prepare(`
        INSERT INTO notification_queue (id, phone, message, type, status, created_at)
        VALUES (?, ?, ?, 'Konfirmasi Klien', 'pending', datetime('now'))
      `).bind("client-wa-" + Date.now(), reqData.client_phone, clientMsg).run();

      return jsonResponse({ success: true, status: "approved" });
    } else {
      await db.prepare("UPDATE meeting_requests SET status = 'declined', updated_at = datetime('now') WHERE id = ?").bind(id).run();
      return jsonResponse({ success: true, status: "declined" });
    }
  }

  // 4b. Status Perangkat HP (Real-time dari Cloud Heartbeat / ADB Telemetry)
  if (path === "/api/alarm/device-status" && method === "GET") {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'device_heartbeat'").first();
    let hb = null;
    if (row && row.value) {
      try { hb = JSON.parse(row.value); } catch {}
    }
    const now = Date.now();
    const isFresh = hb && hb.timestamp && (now - hb.timestamp < 5 * 60 * 1000);
    const isOnline = !!(isFresh && hb.online !== false);
    return jsonResponse({
      online: isOnline,
      device: hb?.device || "Perangkat Android",
      model: hb?.model || "--",
      android: hb?.android || "--",
      endpoint: hb?.endpoint || "Cloudflare D1",
      state: isOnline ? "online" : "offline",
      battery: hb?.battery || "--",
      charging: !!hb?.charging,
      lastSeen: hb?.last_sync || null
    });
  }

  // 4b-2. Terima Telemetry Live Perangkat HP (dari UTM ADB Watchdog atau Aplikasi HP)
  if (path === "/api/alarm/heartbeat" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const payload = JSON.stringify({
      online: body.online !== false,
      device: body.device || "Perangkat Android",
      model: body.model || "--",
      android: body.android || "--",
      battery: body.battery || "--",
      charging: !!body.charging,
      endpoint: body.endpoint || "ADB 127.0.0.1:5555",
      last_sync: body.last_sync || new Date().toISOString(),
      timestamp: Date.now()
    });
    await db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('device_heartbeat', ?, datetime('now'))")
      .bind(payload)
      .run();
    return jsonResponse({ success: true });
  }

  // 4c. Trigger Test Alarm ke HP Samsung via Cloud Edge
  if (path === "/api/alarm/trigger-test" && method === "POST") {
    const nowIso = new Date().toISOString();
    const payload = JSON.stringify({ triggered_at: nowIso, timestamp: Date.now(), task_title: "Uji Coba Alarm dari Web" });
    await db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('alarm_test_signal', ?, datetime('now'))")
      .bind(payload)
      .run();
    return jsonResponse({
      success: true,
      channel: "cloud_d1",
      message: "Sinyal uji coba alarm berhasil dikirim ke Cloudflare Edge! HP Samsung akan berdering saat menyinkronkan data."
    });
  }

  // 4d. Memicu Sinkronisasi Jadwal & Alarm ke HP Samsung via Cloud Edge
  if (path === "/api/alarm/sync-phone" && method === "POST") {
    const nowIso = new Date().toISOString();
    const payload = JSON.stringify({ sync_at: nowIso, timestamp: Date.now() });
    await db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('sync_signal', ?, datetime('now'))")
      .bind(payload)
      .run();
    return jsonResponse({
      success: true,
      channel: "cloud_d1",
      message: "Jadwal & aturan alarm berhasil disinkronkan ke Database Cloud! HP Samsung otomatis menarik pembaruan."
    });
  }

  // 5. Sync All Data (Full Bundle)
  if (path === "/api/sync") {
    // Tangkap heartbeat telemetri perangkat Android
    const deviceId = request.headers.get("x-device-id") || request.headers.get("user-agent") || "";
    const isSamsung = (deviceId.includes("Samsung") || deviceId.includes("A10s") || deviceId.includes("SM-A107F") || deviceId.includes("Dalvik"));
    if (isSamsung || request.headers.get("x-device-id")) {
      const batteryHeader = request.headers.get("x-battery-level");
      const hbObj = {
        online: true,
        device: request.headers.get("x-device-name") || "Samsung Galaxy A10s",
        model: request.headers.get("x-device-model") || "SM-A107F",
        endpoint: "App Sync",
        last_sync: new Date().toISOString(),
        timestamp: Date.now()
      };
      if (batteryHeader) hbObj.battery = batteryHeader;
      const hb = JSON.stringify(hbObj);
      ctx.waitUntil(db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('device_heartbeat', ?, datetime('now'))").bind(hb).run());
    }

    if (method === "GET") {
      const nowWib = new Date(Date.now() + 7 * 3600000);
      const todayDateStr = nowWib.toISOString().split("T")[0];

      const { results: tasks } = await db.prepare("SELECT * FROM tasks ORDER BY time_start ASC").all();
      const { results: settings } = await db.prepare("SELECT * FROM settings").all();
      const settingsMap = {};
      (settings || []).forEach(s => {
        try { settingsMap[s.key] = JSON.parse(s.value); } catch { settingsMap[s.key] = s.value; }
      });

      const parsedTasks = (tasks || []).map(t => {
        let item = t;
        if (t.raw_json) {
          try { item = JSON.parse(t.raw_json); } catch {}
        }
        const rec = item.recurrence || t.recurrence || "none";
        if (rec && rec !== "none") {
          let compDates = item.completedDates;
          if (!compDates && t.completed_dates) {
            try { compDates = JSON.parse(t.completed_dates); } catch {}
          }
          if (!Array.isArray(compDates)) compDates = [];
          item.status = compDates.includes(todayDateStr) ? "done" : "todo";
        }
        return item;
      });

      return jsonResponse({
        success: true,
        tasks: parsedTasks,
        settings: {
          notifications: settingsMap.notifications || {},
          alarm: settingsMap.alarm || { ringOnStart: true, ringBeforeMinutes: 0, ringOnEnd: true, ringOnWakeup: true },
          labels: settingsMap.labels || [],
          customDailyOrder: settingsMap.customDailyOrder || {},
          fiveYearPlan: settingsMap.fiveYearPlan || []
        },
        fiveYearPlan: settingsMap.fiveYearPlan || []
      });
    }

    if (method === "POST") {
      const body = await request.json();

      // Handle single task action (e.g. from Android App or Quick API)
      if (body.action === 'markDone' || body.action === 'completeTask') {
        const taskId = body.taskId || body.id;
        const now = new Date();
        const dateStr = body.date || now.toISOString().split("T")[0];

        const taskRow = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(taskId).first();
        if (taskRow) {
          let compDates = [];
          try { compDates = JSON.parse(taskRow.completed_dates || "[]"); } catch {}
          if (!compDates.includes(dateStr)) compDates.push(dateStr);
          
          let raw = {};
          try { raw = JSON.parse(taskRow.raw_json || "{}"); } catch {}
          const isRecurring = (taskRow.recurrence && taskRow.recurrence !== 'none') || (raw.recurrence && raw.recurrence !== 'none');
          const newStatus = isRecurring ? 'todo' : 'done';
          raw.status = newStatus;
          raw.completedDates = compDates;
          raw.updated_at = now.toISOString();

          await db.prepare(`
            UPDATE tasks SET status = ?, completed_dates = ?, raw_json = ?, updated_at = datetime('now') WHERE id = ?
          `).bind(newStatus, JSON.stringify(compDates), JSON.stringify(raw), taskId).run();

          return jsonResponse({ success: true, taskId, status: newStatus, date: dateStr });
        }
      }

      const dailyTasks = body.dailyTasks;
      const notifications = body.notifications;
      const fiveYearPlan = body.fiveYearPlan;
      const alarmSettings = body.alarmSettings;
      const labels = body.labels;
      const customDailyOrder = body.customDailyOrder;

      if (dailyTasks && Array.isArray(dailyTasks) && dailyTasks.length > 0) {
        const statements = dailyTasks.map(t => {
          return db.prepare(`
            INSERT OR REPLACE INTO tasks (
              id, title, time_start, time_end, target_date, recurrence, 
              duration_years, validity_type, status, completed_dates, 
              deleted_dates, missed_reasons, note, has_second_session, 
              session2_start, session2_end, raw_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
          `).bind(
            t.id,
            t.title || "Agenda",
            t.timeStart || "",
            t.timeEnd || "",
            t.date || "",
            t.recurrence || "none",
            t.durationYears || 1,
            t.validityType || "until_completed",
            t.status || "pending",
            JSON.stringify(t.completedDates || []),
            JSON.stringify(t.deletedDates || []),
            JSON.stringify(t.missedReasons || {}),
            t.note || "",
            t.hasSecondSession ? 1 : 0,
            t.session2Start || "",
            t.session2End || "",
            JSON.stringify(t)
          );
        });

        await db.batch(statements);
      }

      if (notifications) {
        await db.prepare(
          "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('notifications', ?, datetime('now'))"
        ).bind(JSON.stringify(notifications)).run();
      }

      if (fiveYearPlan && Array.isArray(fiveYearPlan) && fiveYearPlan.length > 0) {
        await db.prepare(
          "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('fiveYearPlan', ?, datetime('now'))"
        ).bind(JSON.stringify(fiveYearPlan)).run();
      }

      if (alarmSettings) {
        await db.prepare(
          "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('alarm', ?, datetime('now'))"
        ).bind(JSON.stringify(alarmSettings)).run();
      }

      if (labels) {
        await db.prepare(
          "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('labels', ?, datetime('now'))"
        ).bind(JSON.stringify(labels)).run();
      }

      if (customDailyOrder) {
        await db.prepare(
          "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('customDailyOrder', ?, datetime('now'))"
        ).bind(JSON.stringify(customDailyOrder)).run();
      }

      return jsonResponse({ success: true, syncedTasks: dailyTasks ? dailyTasks.length : 0 });
    }
  }

  // 6. Tasks CRUD
  if (path === "/api/tasks") {
    if (method === "GET") {
      const { results } = await db.prepare("SELECT * FROM tasks ORDER BY time_start ASC").all();
      return jsonResponse({
        success: true,
        tasks: (results || []).map(r => {
          try { return r.raw_json ? JSON.parse(r.raw_json) : r; } catch { return r; }
        })
      });
    }

    if (method === "POST") {
      const t = await request.json();
      if (!t.id) t.id = "t-" + Date.now();

      await db.prepare(`
        INSERT OR REPLACE INTO tasks (
          id, title, time_start, time_end, target_date, recurrence, 
          duration_years, validity_type, status, completed_dates, 
          deleted_dates, missed_reasons, note, has_second_session, 
          session2_start, session2_end, raw_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).bind(
        t.id,
        t.title || "Agenda",
        t.timeStart || "",
        t.timeEnd || "",
        t.date || "",
        t.recurrence || "none",
        t.durationYears || 1,
        t.validityType || "until_completed",
        t.status || "pending",
        JSON.stringify(t.completedDates || []),
        JSON.stringify(t.deletedDates || []),
        JSON.stringify(t.missedReasons || {}),
        t.note || "",
        t.hasSecondSession ? 1 : 0,
        t.session2Start || "",
        t.session2End || "",
        JSON.stringify(t)
      ).run();

      return jsonResponse({ success: true, task: t });
    }
  }

  // Delete Task
  if (path.startsWith("/api/tasks/") && method === "DELETE") {
    const id = path.replace("/api/tasks/", "");
    await db.prepare("DELETE FROM tasks WHERE id = ?").bind(id).run();
    return jsonResponse({ success: true, deletedId: id });
  }

  // 7. Queue WhatsApp Notification
  if (path === "/api/send-wa" && method === "POST") {
    const body = await request.json();
    const phone = body.phone || body.target || "6288971071138";
    const message = body.message || body.text || "";
    const type = body.type || "Notifikasi Agenda";

    if (!message) {
      return jsonResponse({ success: false, error: "Pesan tidak boleh kosong" }, 400);
    }

    const notifId = "wa-" + Date.now() + "-" + Math.random().toString(36).substring(2, 7);

    await db.prepare(`
      INSERT INTO notification_queue (id, phone, message, type, status, created_at)
      VALUES (?, ?, ?, ?, 'pending', datetime('now'))
    `).bind(notifId, phone, message, type).run();

    await db.prepare(`
      INSERT INTO activity_logs (id, time, type, status, phone, details)
      VALUES (?, datetime('now'), ?, 'Antre Cloud', ?, ?)
    `).bind("act-" + Date.now(), type, phone, message.substring(0, 80)).run();

    return jsonResponse({
      success: true,
      queued: true,
      notifId,
      phone,
      message: "Notifikasi berhasil masuk antrean Cloudflare D1 untuk dikirim via UTM"
    });
  }

  // 7b. Test Upcoming Task WhatsApp Reminder
  if (path === "/api/test-upcoming-reminder" && method === "POST") {
    const phone = "6288971071138";
    const testMsg = 
`[SIMULASI UJI COBA PENGINGAT WA]
Halo Pak Ilham Pradani, S.H., ini adalah pesan verifikasi sistem notifikasi web:

[AGENDA]: *Simulasi Uji Coba Pengingat Web*
[JADWAL HARI INI]: *10:00 - 11:30 WIB*
[CATATAN]: "Uji coba format notifikasi pengingat agenda web"

Status: Jalur antrean Cloudflare D1 ke bot WhatsApp lokal terhubung lancar dan aktif.
Dashboard: https://productivity.ilhampradani.me

Salam hormat,
*Aura Desk*`;

    const notifId = "wa-test-" + Date.now();
    await db.prepare(`
      INSERT INTO notification_queue (id, phone, message, type, status, created_at)
      VALUES (?, ?, ?, 'Uji Coba Pengingat Agenda', 'pending', datetime('now'))
    `).bind(notifId, phone, testMsg).run();

    return jsonResponse({
      success: true,
      queued: true,
      notifId,
      phone,
      message: "Uji coba pengingat agenda berhasil masuk antrean Cloudflare D1"
    });
  }

  // 8. Polling Antrean Notifikasi (Khusus Host UTM)
  if (path === "/api/notifications/pending" && method === "GET") {
    const { results } = await db.prepare(
      "SELECT * FROM notification_queue WHERE status = 'pending' ORDER BY created_at ASC LIMIT 10"
    ).all();
    return jsonResponse({ success: true, pending: results || [] });
  }

  if (path.startsWith("/api/notifications/") && path.endsWith("/sent") && method === "POST") {
    const id = path.split("/")[3];
    await db.prepare(
      "UPDATE notification_queue SET status = 'sent', sent_at = datetime('now') WHERE id = ?"
    ).bind(id).run();
    return jsonResponse({ success: true, updated: id });
  }

  return jsonResponse({ success: false, error: "Endpoint tidak ditemukan: " + path }, 404);
}
