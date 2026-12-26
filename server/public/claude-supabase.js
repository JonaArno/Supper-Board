/*
 * Supabase adapter for Supper Board.
 *
 * The board is written as a Claude artifact and talks to `window.claude.use("db")`.
 * This file provides that same small API on top of a Supabase table (`public.docs`,
 * one row per document path like "meals/m01"), plus an email sign-in screen.
 * Only emails listed in `public.allowed_emails` can read or write anything; the
 * database enforces that with row-level security, not this file.
 */
(function () {
  "use strict";

  var cfg = window.SUPPER_CONFIG || {};
  var sb = window.supabase.createClient(cfg.url, cfg.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });

  function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
  function newId() {
    var a = new Uint8Array(10); crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return (b % 36).toString(36); }).join("");
  }
  function onDom(fn) {
    if (document.body) fn(); else document.addEventListener("DOMContentLoaded", fn);
  }

  // Translate Supabase errors into the codes the board already handles.
  function mapErr(err) {
    var code = err && err.code;
    var out = { code: "internal", message: (err && err.message) || "Request failed" };
    if (code === "42501") out.code = "invalid_argument";           // row-level security refused it
    else if (code === "P0002") out.code = "not_found";
    else if (!code || /fetch|network|timeout/i.test(out.message)) out.code = "unavailable";
    return out;
  }

  // ---------- reads ----------
  function docSnap(path, data) {
    return {
      id: path.split("/").pop(),
      exists: data !== undefined,
      data: function () { return clone(data); },
      metadata: { fromCache: false, hasPendingWrites: false }
    };
  }
  function colSnap(rows) {
    var docs = rows.map(function (r) { return docSnap(r.path, r.data); });
    return {
      docs: docs, size: docs.length, empty: !docs.length,
      docChanges: function () { return docs.map(function (d, i) { return { type: "added", doc: d, oldIndex: -1, newIndex: i }; }); },
      metadata: { fromCache: false, hasPendingWrites: false }
    };
  }
  function fetchDoc(path) {
    return sb.from("docs").select("data").eq("path", path).maybeSingle().then(function (res) {
      if (res.error) throw mapErr(res.error);
      return docSnap(path, res.data ? res.data.data : undefined);
    });
  }
  function fetchCol(name) {
    return sb.from("docs").select("path,data").eq("collection", name).order("path").then(function (res) {
      if (res.error) throw mapErr(res.error);
      return colSnap(res.data || []);
    });
  }

  // ---------- live listeners ----------
  // Each watched doc or collection is re-read whenever something under it changes.
  // Reads for the same key never overlap, so an older answer can't land after a newer one.
  var watches = {}; // key -> {kind, path, subs: Set, running, dirty, timer}
  function watchKey(kind, path) { return kind + ":" + path; }
  function runWatch(w) {
    if (w.running) { w.dirty = true; return; }
    w.running = true; w.dirty = false;
    (w.kind === "doc" ? fetchDoc(w.path) : fetchCol(w.path)).then(function (snap) {
      w.subs.forEach(function (s) { try { s.next(snap); } catch (e) { console.error(e); } });
    }, function (err) {
      w.subs.forEach(function (s) { if (s.error) s.error(err); });
    }).then(function () {
      w.running = false;
      if (w.dirty) runWatch(w);
    });
  }
  function schedule(w) {
    clearTimeout(w.timer);
    w.timer = setTimeout(function () { runWatch(w); }, 40);
  }
  function touched(path) {
    var col = path.split("/")[0];
    Object.keys(watches).forEach(function (k) {
      var w = watches[k];
      if ((w.kind === "doc" && w.path === path) || (w.kind === "col" && w.path === col)) schedule(w);
    });
  }
  function refreshAll() { Object.keys(watches).forEach(function (k) { schedule(watches[k]); }); }
  function subscribe(kind, path, next, error) {
    var key = watchKey(kind, path);
    var w = watches[key] || (watches[key] = { kind: kind, path: path, subs: new Set() });
    var sub = { next: next, error: error };
    w.subs.add(sub);
    schedule(w);
    return function () { w.subs.delete(sub); };
  }

  // ---------- writes ----------
  function after(path) {
    return function (res) {
      if (res.error) throw mapErr(res.error);
      touched(path);
    };
  }
  function docRef(path) {
    return {
      id: path.split("/").pop(),
      path: path,
      get: function () { return fetchDoc(path); },
      set: function (data) {
        return sb.from("docs").upsert({ path: path, data: data, updated_at: new Date().toISOString() }).then(after(path));
      },
      update: function (patch) {
        return sb.rpc("merge_doc", { p_path: path, p_patch: patch }).then(after(path));
      },
      delete: function () {
        return sb.from("docs").delete().eq("path", path).then(after(path));
      },
      onSnapshot: function (next, error) { return subscribe("doc", path, next, error); }
    };
  }
  function colRef(name) {
    return {
      path: name,
      doc: function (id) { return docRef(name + "/" + (id || newId())); },
      add: function (data) { var r = this.doc(); return r.set(data).then(function () { return r; }); },
      get: function () { return fetchCol(name); },
      onSnapshot: function (next, error) { return subscribe("col", name, next, error); }
    };
  }
  var db = Object.freeze({
    doc: function (p) { return docRef(p); },
    collection: function (p) { return colRef(p); }
  });

  // ---------- realtime ----------
  var channel = null;
  function startRealtime() {
    if (channel) return;
    channel = sb.channel("docs-changes")
      .on("postgres_changes", { event: "*", schema: "public", table: "docs" }, function (p) {
        var path = (p.new && p.new.path) || (p.old && p.old.path);
        if (path) touched(path); else refreshAll();
      })
      .subscribe(function (status) { if (status === "SUBSCRIBED") refreshAll(); });
    // A phone or wall tablet waking up may have missed changes while asleep.
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") refreshAll(); });
    window.addEventListener("online", refreshAll);
  }

  // ---------- sign-in gate ----------
  var resolveDb, dbReady = new Promise(function (r) { resolveDb = r; });
  var currentUser = null, opened = false;
  // Read before the board script rewrites the hash to its current tab.
  var wantSetPassword = location.hash === "#set-password";
  // A Home Screen web app keeps its own sign-in, separate from Safari, so email links can't sign it in.
  var standalone = window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);

  var gate = null;
  function gateEl() {
    if (gate) return gate;
    var style = document.createElement("style");
    style.textContent =
      "#sbGate{position:fixed;inset:0;z-index:100;background:var(--bg,#FBF4EA);display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto}" +
      "#sbGate[hidden]{display:none}" +
      "#sbGate .card{width:100%;max-width:400px;background:var(--surface,#FFFCF6);border:1px solid var(--line,#E9D9C6);border-radius:14px;padding:24px;display:flex;flex-direction:column;gap:14px}" +
      "#sbGate h1{font-family:var(--f-display,system-ui);font-size:1.8rem;font-weight:800;margin:0}" +
      "#sbGate p{margin:0;color:var(--muted,#7A6354);font-size:.95rem}" +
      "#sbGate form{display:flex;flex-direction:column;gap:10px}" +
      "#sbGate input{border:1px solid var(--line,#E9D9C6);background:var(--bg,#FBF4EA);border-radius:10px;padding:10px 12px;min-height:44px;font:inherit;color:inherit}" +
      "#sbGate .err{color:var(--danger,#A8382C)}" +
      "#sbGate .linkbtn{border:0;background:transparent;padding:0;font:inherit;font-weight:700;text-decoration:underline;color:var(--ink,#2C1D15);align-self:flex-start;cursor:pointer}";
    document.head.appendChild(style);
    gate = document.createElement("div");
    gate.id = "sbGate";
    gate.setAttribute("role", "dialog");
    gate.setAttribute("aria-modal", "true");
    gate.setAttribute("aria-labelledby", "sbGateTitle");
    gate.hidden = true;
    gate.innerHTML = '<div class="card"><div class="checks" aria-hidden="true" style="margin:0"></div><h1 id="sbGateTitle">Supper Board</h1><div id="sbGateBody"></div></div>';
    document.body.appendChild(gate);
    return gate;
  }
  function render(html) {
    gateEl().hidden = false;
    document.getElementById("sbGateBody").innerHTML = html;
  }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }

  function showEmailForm(msg, email) {
    render('<p>Sign in with your email and password.</p>' +
      (msg ? '<p class="err" role="alert">' + esc(msg) + '</p>' : '') +
      '<form id="sbPwForm"><input id="sbEmail" type="email" autocomplete="email" required placeholder="you@example.com" aria-label="Email address" value="' + esc(email || "") + '">' +
      '<input id="sbPassword" type="password" autocomplete="current-password" required placeholder="Password" aria-label="Password">' +
      '<button class="btn" type="submit">Sign in</button></form>' +
      '<p>No password yet? ' + (standalone
        ? 'Open the board in Safari, sign in there with an email link, and set a password. Then sign in here.'
        : 'Sign in with an email link once, then set a password.') + '</p>' +
      '<button type="button" class="linkbtn" id="sbLink">Email me a sign-in link</button>');
    var f = document.getElementById("sbPwForm");
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      var em = document.getElementById("sbEmail").value.trim().toLowerCase();
      var pw = document.getElementById("sbPassword").value;
      if (!em || !pw) return;
      var btn = f.querySelector("button"); btn.disabled = true; btn.textContent = "Signing in…";
      sb.auth.signInWithPassword({ email: em, password: pw }).then(function (res) {
        if (!res.error) return; // onAuthStateChange opens the board
        var m = /invalid login credentials/i.test(res.error.message)
          ? "Wrong email or password. If you haven't set a password yet, sign in with an email link first."
          : /rate/i.test(res.error.message) ? "Too many attempts just now. Wait a few minutes and try again." : res.error.message;
        showEmailForm(m, em);
      });
    });
    document.getElementById("sbLink").addEventListener("click", function () {
      var em = document.getElementById("sbEmail").value.trim().toLowerCase();
      if (!em) { showEmailForm("Enter your email first.", ""); return; }
      sendLink(em);
    });
  }
  function sendLink(email) {
    render('<p>Sending a sign-in link to <b>' + esc(email) + '</b>…</p>');
    sb.auth.signInWithOtp({ email: email, options: { emailRedirectTo: location.origin + location.pathname } }).then(function (res) {
      if (res.error) {
        var m = /rate/i.test(res.error.message) ? "Too many sign-in emails just now. Wait a few minutes and try again." : res.error.message;
        showEmailForm(m, email);
      } else showCodeForm(email);
    });
  }
  function showCodeForm(email, msg) {
    render('<p>We sent a sign-in email to <b>' + esc(email) + '</b>. ' + (standalone
        ? 'The link opens in Safari, not in this Home Screen app: sign in there and set a password, then come back here.'
        : 'Open the link on this device, or type the code from the email here if it has one.') + '</p>' +
      (msg ? '<p class="err" role="alert">' + esc(msg) + '</p>' : '') +
      '<form id="sbCodeForm"><input id="sbCode" inputmode="numeric" autocomplete="one-time-code" placeholder="Code from the email" aria-label="Code from the email">' +
      '<button class="btn" type="submit">Sign in</button></form>' +
      '<button type="button" class="linkbtn" id="sbBack">Back to password sign-in</button>');
    document.getElementById("sbBack").addEventListener("click", function () { showEmailForm("", email); });
    document.getElementById("sbCodeForm").addEventListener("submit", function (e) {
      e.preventDefault();
      var token = document.getElementById("sbCode").value.replace(/\s+/g, "");
      if (!token) return;
      sb.auth.verifyOtp({ email: email, token: token, type: "email" }).then(function (res) {
        if (res.error) showCodeForm(email, "That code didn't work. Check it, or use the link in the email.");
      });
    });
  }
  var PW_DISMISS_KEY = "supper-board-pw-prompt", PW_DISMISS_DAYS = 14;
  function shouldAskPassword(u) {
    if (wantSetPassword) return true;
    if (u && u.user_metadata && u.user_metadata.has_password) return false;
    try { var t = Number(localStorage.getItem(PW_DISMISS_KEY) || 0); return Date.now() - t > PW_DISMISS_DAYS * 864e5; } catch (e) { return true; }
  }
  function showSetPassword(msg) {
    render('<p>Set a password so you can sign in from the Home Screen app or a tablet without an email link.</p>' +
      (msg ? '<p class="err" role="alert">' + esc(msg) + '</p>' : '') +
      '<form id="sbSetPw"><input id="sbNewPw" type="password" autocomplete="new-password" required minlength="8" placeholder="New password (at least 8 characters)" aria-label="New password">' +
      '<input id="sbNewPw2" type="password" autocomplete="new-password" required minlength="8" placeholder="Repeat the password" aria-label="Repeat the password">' +
      '<button class="btn" type="submit">Save password</button></form>' +
      '<button type="button" class="linkbtn" id="sbPwLater">Not now</button>');
    document.getElementById("sbPwLater").addEventListener("click", function () {
      try { localStorage.setItem(PW_DISMISS_KEY, String(Date.now())); } catch (e) {}
      wantSetPassword = false; gate.hidden = true;
    });
    document.getElementById("sbSetPw").addEventListener("submit", function (e) {
      e.preventDefault();
      var a = document.getElementById("sbNewPw").value, b = document.getElementById("sbNewPw2").value;
      if (a.length < 8) { showSetPassword("Use at least 8 characters."); return; }
      if (a !== b) { showSetPassword("The two passwords don't match."); return; }
      var btn = this.querySelector("button"); btn.disabled = true; btn.textContent = "Saving…";
      sb.auth.updateUser({ password: a, data: { has_password: true } }).then(function (res) {
        if (res.error) { showSetPassword(/same|different from the old/i.test(res.error.message) ? "That's already your password. Choose a new one, or tap Not now." : res.error.message); return; }
        wantSetPassword = false;
        render('<p>Password saved. You can now sign in with your email and this password, including from the Home Screen app.</p>' +
          '<button type="button" class="btn" id="sbPwDone">Go to the board</button>');
        document.getElementById("sbPwDone").addEventListener("click", function () { gate.hidden = true; });
      });
    });
  }

  function showNotAllowed(email) {
    render('<p class="err" role="alert">' + esc(email) + ' isn\'t on this household\'s list, so the board stays locked.</p>' +
      '<p>Ask whoever set up the board to add this email.</p>' +
      '<button type="button" class="btn ghost" id="sbOut">Sign out</button>');
    document.getElementById("sbOut").addEventListener("click", function () { sb.auth.signOut(); });
  }

  var checking = false;
  function check(session) {
    if (!session) {
      if (opened) { location.reload(); return; } // signed out after the board was open
      onDom(function () { showEmailForm(); });
      return;
    }
    if (opened || checking) return;
    checking = true;
    sb.rpc("is_household").then(function (res) {
      checking = false;
      onDom(function () {
        if (res.error) { showEmailForm("Couldn't reach the board. Check your connection and reload."); return; }
        if (!res.data) { showNotAllowed(session.user.email); return; }
        opened = true;
        currentUser = session.user;
        if (gate) gate.hidden = true;
        startRealtime();
        resolveDb(db);
        if (shouldAskPassword(session.user)) showSetPassword();
      });
    });
  }
  // Supabase warns against awaiting its own calls inside this callback, so hop out first.
  sb.auth.onAuthStateChange(function (_event, session) { setTimeout(function () { check(session); }, 0); });

  var user = Object.freeze({
    isOwner: function () { return Promise.resolve(true); },
    canEdit: function () { return Promise.resolve(true); },
    can: function () { return Promise.resolve(true); },
    id: function () { return Promise.resolve(currentUser ? currentUser.id : null); }
  });

  window.claude = Object.freeze({
    use: function (name) {
      if (name === "db") return dbReady;
      if (name === "user") return dbReady.then(function () { return user; });
      return Promise.resolve(null);
    }
  });
})();
