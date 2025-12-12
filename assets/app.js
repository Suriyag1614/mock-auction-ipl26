/* ------------------------------------------------------------------------
  Mock IPL Auction — v4 JS (fully patched)
  - BroadcastChannel + storage fallback for real-time multi-window sync
  - Persist auctionRunning and advanced admin inputs
  - Disable team bid buttons when auction is stopped/not-started
  - Admin actions auto-reset the timer and disable bidding
  - Restores admin advanced inputs on reload/login
  ------------------------------------------------------------------------ */

/* ---------------- CONFIG ---------------- */
const PASSWORDS = {
  admin: "admin123",
  teams: { CSK:"csk123", MI:"mi123", RCB:"rcb123", KKR:"kkr123", SRH:"srh123", RR:"rr123", DC:"dc123", PBKS:"pbks123", GT:"gt123", LSG:"lsg123" },
  viewer: "view123"
};

/* initial retained squads (samples) */
let squads = {
  CSK:[{name:"MS Dhoni",role:"WK-BAT",price:"Retained",country:"India"},{name:"Ravindra Jadeja",role:"AR",price:"Retained",country:"India"}],
  MI:[{name:"Rohit Sharma",role:"BAT",price:"Retained",country:"India"},{name:"Hardik Pandya (T)",role:"AR",price:"Traded",country:"India"}],
  RCB:[{name:"Virat Kohli",role:"BAT",price:"Retained",country:"India"}],
  KKR:[], SRH:[], RR:[], DC:[], PBKS:[], GT:[], LSG:[]
};

let purse = { CSK:7000, MI:6500, RCB:7500, KKR:9000, SRH:8800, RR:8700, DC:8300, PBKS:9200, GT:8900, LSG:8800 };

/* auction runtime state */
let players = [];     // loaded from assets/data/players.json
let index = 0;
let currentBids = []; // sequence of bids for the current player [{team,bid,time}]
let currentBid = 0;
let currentTeam = null;
let secondHighest = 0; // kept internally but not displayed

/* timer state */
let auctionTimer = null;
let timeLeft = 0;
let defaultTimer = 300;
let bidExtendSeconds = 60;
let maxTimerCap = 300; // cap after extensions
let auctionRunning = false; // true when timer is running (persisted)

/* ---------- New / tuned constants ---------- */
const HAMMER_THRESHOLD = 30;      // seconds remaining after which "hammer mode" starts
const MIN_BASE_PRICE = 20;       // Lakh — used to enforce purse minima for remaining required players
const ACCELERATED_PHASE_NAME = "accelerated"; // label for accelerated phase

/* live feed & sales */
let bidHistory = []; // global chronological history
let lastSale = null;

/* constraints */
let MAX_SQUAD_SIZE = 25;
let MIN_SQUAD_SIZE = 18;
let MAX_OVERSEAS = 8;

/* undo/redo stacks */
let undoStack = [];
let redoStack = [];
let UNDO_MAX = 50;

/* UI & misc */
let TOAST_DURATION = 3000;
let compactMode = false;
let currentUser = null;

/* logos */
const teamLogos = {
  CSK:"assets/img/CSKoutline.png", MI:"assets/img/MIoutline.png", RCB:"assets/img/RCBoutline.png", KKR:"assets/img/KKRoutline.png",
  SRH:"assets/img/SRHoutline.png", RR:"assets/img/RRoutline.png", DC:"assets/img/DCoutline.png", PBKS:"assets/img/PBKSoutline.png",
  GT:"assets/img/GToutline.png", LSG:"assets/img/LSGoutline.png"
};
const teamColorClass = { CSK:"team-color-CSK", MI:"team-color-MI", RCB:"team-color-RCB", KKR:"team-color-KKR", SRH:"team-color-SRH", RR:"team-color-RR", DC:"team-color-DC", PBKS:"team-color-PBKS", GT:"team-color-GT", LSG:"team-color-LSG" };

/* visible feed cap */
const FEED_VISIBLE_LIMIT = 200;

/* ---------------- Real-time sync setup ---------------- */
// instance id to avoid processing messages we sent ourselves
const INSTANCE_ID = Math.random().toString(36).slice(2);

// prefer BroadcastChannel; fallback to storage events
let bc = null;
try {
  if ('BroadcastChannel' in window) bc = new BroadcastChannel('auction_sync');
} catch (e) { bc = null; }

function broadcastMessage(msg) {
  // tag sender
  msg.senderId = INSTANCE_ID;
  try {
    if (bc) {
      bc.postMessage(msg);
    } else {
      // fallback: write small JSON to localStorage key used by storage event listeners
      localStorage.setItem('auction_broadcast', JSON.stringify(msg));
      // remove quickly to avoid piling up
      setTimeout(() => {
        try { localStorage.removeItem('auction_broadcast'); } catch (e) {}
      }, 50);
    }
  } catch (e) {
    console.warn("broadcastMessage failed", e);
  }
}

// receive incoming messages
function handleIncomingMessage(msg) {
  if (!msg || msg.senderId === INSTANCE_ID) return; // ignore our own
  const t = msg.type;
  try {
    if (t === 'STATE_UPDATE') {
      // load latest state from storage and refresh UI
      loadState();
      // update UI to reflect new state
      loadPlayerUI();
      renderBidButtons();
      renderTeamInfo();
      renderLiveFeed();
      updateUI();
      // if auctionRunning true on remote, ensure local timer reflects it
      if (auctionRunning && (!auctionTimer)) {
        // if timeLeft > 0 resume interval but don't double-broadcast
        startTimer(timeLeft || defaultTimer);
      } else if (!auctionRunning && auctionTimer) {
        stopTimerNoToast();
      }
    } else if (t === 'TIMER_START') {
      if (!auctionTimer) startTimer(msg.seconds || defaultTimer);
    } else if (t === 'TIMER_STOP') {
      stopTimerNoToast();
    } else if (t === 'TIMER_RESET') {
      adminActionResetTimer(msg.message || "Timer reset by admin (remote)");
    } else if (t === 'ACTION') {
      // generic action instructions: refresh state
      loadState();
      loadPlayerUI();
      renderBidButtons();
      renderTeamInfo();
      renderLiveFeed();
      updateUI();
    }
  } catch (e) {
    console.warn("handleIncomingMessage error", e);
  }
}

if (bc) {
  bc.onmessage = (ev) => handleIncomingMessage(ev.data);
} else {
  // storage fallback: listen for auction_broadcast writes
  window.addEventListener('storage', (ev) => {
    if (ev.key === 'auction_broadcast' && ev.newValue) {
      try {
        const msg = JSON.parse(ev.newValue);
        handleIncomingMessage(msg);
      } catch (e) {}
    }
    // also respond to full state updates stored as auction_state
    if (ev.key === 'auction_state' && ev.newValue) {
      try {
        const parsed = JSON.parse(ev.newValue);
        // don't blindly assign; update our copy and UI
        loadState();
        loadPlayerUI();
        renderBidButtons();
        renderTeamInfo();
        renderLiveFeed();
        updateUI();
      } catch (e) {}
    }
  });
}

/* ---------------- Persistence ---------------- */
function saveState() {
  const snapshot = {
    squads, purse, index, currentBids, currentBid, currentTeam, secondHighest,
    timeLeft, defaultTimer, bidExtendSeconds, bidHistory, lastSale,
    MAX_SQUAD_SIZE, MIN_SQUAD_SIZE, MAX_OVERSEAS,
    UNDO_MAX, TOAST_DURATION, compactMode, currentUser,
    undoStack, redoStack, auctionPhase, acceleratedList, acceleratedCursor,
    auctionRunning
  };
  try {
    localStorage.setItem("auction_state", JSON.stringify(snapshot));
    // broadcast the state update to other windows
    broadcastMessage({ type: 'STATE_UPDATE' });
  } catch (e) {
    console.warn("saveState failed", e);
  }
}

function loadState() {
  const raw = localStorage.getItem("auction_state");
  if (!raw) return;
  try {
    const s = JSON.parse(raw);
    squads = s.squads || squads;
    purse = s.purse || purse;
    index = typeof s.index === "number" ? s.index : index;
    currentBids = s.currentBids || [];
    currentBid = s.currentBid || currentBid;
    currentTeam = s.currentTeam || currentTeam;
    secondHighest = s.secondHighest || 0;
    timeLeft = typeof s.timeLeft === "number" ? s.timeLeft : timeLeft;
    defaultTimer = s.defaultTimer || defaultTimer;
    bidExtendSeconds = s.bidExtendSeconds || bidExtendSeconds;
    bidHistory = s.bidHistory || bidHistory;
    lastSale = s.lastSale || lastSale;
    MAX_SQUAD_SIZE = s.MAX_SQUAD_SIZE || MAX_SQUAD_SIZE;
    MIN_SQUAD_SIZE = s.MIN_SQUAD_SIZE || MIN_SQUAD_SIZE;
    MAX_OVERSEAS = s.MAX_OVERSEAS || MAX_OVERSEAS;
    UNDO_MAX = s.UNDO_MAX || UNDO_MAX;
    TOAST_DURATION = s.TOAST_DURATION || TOAST_DURATION;
    compactMode = s.compactMode || compactMode;
    if (s.currentUser) currentUser = s.currentUser;
    // accelerated phase state
    auctionPhase = s.auctionPhase || auctionPhase;
    acceleratedList = s.acceleratedList || acceleratedList;
    acceleratedCursor = typeof s.acceleratedCursor === "number" ? s.acceleratedCursor : acceleratedCursor;
    // restore undo/redo stacks (they contain snapshots — careful about size)
    undoStack = s.undoStack || [];
    redoStack = s.redoStack || [];
    auctionRunning = !!s.auctionRunning;
  } catch (e) {
    console.warn("Failed to parse auction_state", e);
  }
}

/* ---------------- Toasts ---------------- */
function showToast(msg, type = "info", ttl = TOAST_DURATION) {
  const c = document.getElementById("toast-container"); if (!c) return;
  const div = document.createElement("div"); div.className = `toast ${type}`; div.innerText = msg;
  c.appendChild(div);
  setTimeout(() => { if (div.parentElement) div.parentElement.removeChild(div); }, ttl);
}
function dismissAllToasts() { const c = document.getElementById("toast-container"); if (c) c.innerHTML = ""; }

/* ----------------- Undo/Redo (snapshot strategy) ----------------- */
function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }

function pushActionSnapshot(label = "") {
  const snap = {
    label,
    time: new Date().toISOString(),
    index,
    currentBids: deepClone(currentBids),
    currentBid,
    currentTeam,
    secondHighest,
    timeLeft,
    purse: deepClone(purse),
    squads: deepClone(squads),
    bidHistory: deepClone(bidHistory),
    lastSale: deepClone(lastSale),
    // include configuration so undo fully restores environment
    defaultTimer, bidExtendSeconds, maxTimerCap,
    MAX_SQUAD_SIZE, MIN_SQUAD_SIZE, MAX_OVERSEAS,
    UNDO_MAX, TOAST_DURATION, compactMode,
    auctionPhase, acceleratedList, acceleratedCursor,
    auctionRunning
  };
  undoStack.push(snap);
  if (undoStack.length > UNDO_MAX) undoStack.shift();
  // clear redo on new action
  redoStack = [];
  saveState();
}

function undoAction() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  if (undoStack.length === 0) { showToast("Nothing to undo", "warn"); return; }
  // push current state to redo
  const currentSnap = {
    index, currentBids: deepClone(currentBids), currentBid, currentTeam, secondHighest, timeLeft,
    purse: deepClone(purse), squads: deepClone(squads), bidHistory: deepClone(bidHistory), lastSale: deepClone(lastSale),
    defaultTimer, bidExtendSeconds, maxTimerCap,
    MAX_SQUAD_SIZE, MIN_SQUAD_SIZE, MAX_OVERSEAS,
    UNDO_MAX, TOAST_DURATION, compactMode,
    auctionPhase, acceleratedList, acceleratedCursor,
    auctionRunning
  };
  redoStack.push(currentSnap);
  // pop from undo and restore
  const snap = undoStack.pop();
  restoreSnapshot(snap);
  showToast(`Undone: ${snap.label || "action"}`, "info");
  // reset timer and disable bidding after undo as requested
  adminActionResetTimer("Undo performed — timer reset");
  broadcastMessage({ type: 'ACTION' });
  saveState();
}

function redoAction() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  if (redoStack.length === 0) { showToast("Nothing to redo", "warn"); return; }
  // push current to undo
  const currentSnap = {
    index, currentBids: deepClone(currentBids), currentBid, currentTeam, secondHighest, timeLeft,
    purse: deepClone(purse), squads: deepClone(squads), bidHistory: deepClone(bidHistory), lastSale: deepClone(lastSale),
    defaultTimer, bidExtendSeconds, maxTimerCap,
    MAX_SQUAD_SIZE, MIN_SQUAD_SIZE, MAX_OVERSEAS,
    UNDO_MAX, TOAST_DURATION, compactMode,
    auctionPhase, acceleratedList, acceleratedCursor,
    auctionRunning
  };
  undoStack.push(currentSnap);
  const snap = redoStack.pop();
  restoreSnapshot(snap);
  showToast("Redo applied", "info");
  // reset timer and disable bidding after redo as requested
  adminActionResetTimer("Redo performed — timer reset");
  broadcastMessage({ type: 'ACTION' });
  saveState();
}

function restoreSnapshot(snap) {
  stopTimerNoToast(); // stop interval

  index = typeof snap.index === "number" ? snap.index : index;
  currentBids = deepClone(snap.currentBids || []);
  currentBid = snap.currentBid || 0;
  currentTeam = snap.currentTeam || null;
  secondHighest = snap.secondHighest || 0;
  timeLeft = typeof snap.timeLeft === "number" ? snap.timeLeft : (snap.timeLeft || 0);

  purse = deepClone(snap.purse || purse);
  squads = deepClone(snap.squads || squads);
  bidHistory = deepClone(snap.bidHistory || bidHistory);
  lastSale = snap.lastSale || lastSale;

  // restore configurations if present
  if (typeof snap.defaultTimer === "number") defaultTimer = snap.defaultTimer;
  if (typeof snap.bidExtendSeconds === "number") bidExtendSeconds = snap.bidExtendSeconds;
  if (typeof snap.maxTimerCap === "number") maxTimerCap = snap.maxTimerCap;
  if (typeof snap.MAX_SQUAD_SIZE === "number") MAX_SQUAD_SIZE = snap.MAX_SQUAD_SIZE;
  if (typeof snap.MIN_SQUAD_SIZE === "number") MIN_SQUAD_SIZE = snap.MIN_SQUAD_SIZE;
  if (typeof snap.MAX_OVERSEAS === "number") MAX_OVERSEAS = snap.MAX_OVERSEAS;
  if (typeof snap.UNDO_MAX === "number") UNDO_MAX = snap.UNDO_MAX;
  if (typeof snap.TOAST_DURATION === "number") TOAST_DURATION = snap.TOAST_DURATION;
  if (typeof snap.compactMode === "boolean") compactMode = snap.compactMode;
  if (typeof snap.auctionPhase === "string") auctionPhase = snap.auctionPhase;
  if (Array.isArray(snap.acceleratedList)) acceleratedList = snap.acceleratedList;
  if (typeof snap.acceleratedCursor === "number") acceleratedCursor = snap.acceleratedCursor;
  auctionRunning = !!snap.auctionRunning;

  // UI refresh order
  loadPlayerUI();
  renderTeamInfo();
  renderLiveFeed();
}

/* ----------------- Login / permissions ----------------- */
function onRoleChange() {
  const role = document.getElementById("role-select").value;
  const teamRow = document.getElementById("team-row");
  if (teamRow) teamRow.style.display = role === "team" ? "block" : "none";
}

function login() {
  const role = document.getElementById("role-select").value;
  const team = document.getElementById("team-select").value;
  const pass = document.getElementById("password-input").value;
  if (role === "team" && !team) { showToast("Select a team", "warn"); return; }
  if (role === "admin" && pass === PASSWORDS.admin) currentUser = { role: "admin" };
  else if (role === "team" && pass === PASSWORDS.teams[team]) currentUser = { role: "team", team };
  else if (role === "viewer" && pass === PASSWORDS.viewer) currentUser = { role: "viewer" };
  else { showToast("Incorrect password", "error"); return; }

  // store who is logged in (so reloads remember the user)
  saveState();
  document.getElementById("login-screen").style.display = "none";
  document.getElementById("app-screen").style.display = "block";
  const hdr = document.getElementById("app-header");
  if (hdr) hdr.style.display = "flex";
  const cu = document.getElementById("current-user");
  if (cu) cu.innerText = currentUser.role + (currentUser.team ? (" - " + currentUser.team) : "");
  setupRolePermissions();
  showTab("auction");
  renderTeamInfo();
  loadPlayerUI();
  renderLiveFeed();
}

function logout() {
  // Stop timer if admin logs out
  if (currentUser && currentUser.role === "admin") {
    stopTimerNoToast();
    auctionRunning = false;
    saveState();
    broadcastMessage({ type: 'TIMER_STOP' });
  }

  currentUser = null;
  const raw = JSON.parse(localStorage.getItem("auction_state") || "{}");
  delete raw.currentUser;
  localStorage.setItem("auction_state", JSON.stringify(raw));
  location.reload();
}

function setupRolePermissions() {
  const header = document.getElementById("app-header");
  if (header) header.style.display = currentUser ? "flex" : "none";

  const adminPanel = document.getElementById("admin-panel");
  const adminAdvanced = document.getElementById("admin-advanced");
  if (adminPanel) adminPanel.style.display = "none";
  if (adminAdvanced) adminAdvanced.style.display = "none";

  const bidGrid = document.getElementById("bid-grid");
  if (bidGrid) bidGrid.style.display = "none"; // hide by default

  if (!currentUser) {
    const login = document.getElementById("login-screen"); if (login) login.style.display = "block";
    const app = document.getElementById("app-screen"); if (app) app.style.display = "none";
    return;
  }

  // show app
  const login = document.getElementById("login-screen"); if (login) login.style.display = "none";
  const app = document.getElementById("app-screen"); if (app) app.style.display = "block";

  if (currentUser.role === "admin") {
    document.getElementById("role-banner").innerText = "Admin (Auctioneer)";
    if (adminPanel) adminPanel.style.display = "flex";
    if (adminAdvanced) adminAdvanced.style.display = "block";
    // populate advanced inputs to avoid blanks after reload
    const tInput = document.getElementById("timer-duration-input"); if (tInput) tInput.value = Number(defaultTimer || 300);
    const bInput = document.getElementById("bid-extend-input"); if (bInput) bInput.value = Number(bidExtendSeconds || 60);
    const maxS = document.getElementById("max-squad-input"); if (maxS) maxS.value = Number(MAX_SQUAD_SIZE || 25);
    const minS = document.getElementById("min-squad-input"); if (minS) minS.value = Number(MIN_SQUAD_SIZE || 18);
    const maxO = document.getElementById("max-overseas-input"); if (maxO) maxO.value = Number(MAX_OVERSEAS || 8);
    const toastInput = document.getElementById("toast-duration-input"); if (toastInput) toastInput.value = Number(TOAST_DURATION || 3000);
    const undoInput = document.getElementById("undo-max-input"); if (undoInput) undoInput.value = Number(UNDO_MAX || 50);

    if (bidGrid) bidGrid.style.display = "grid"; // admin can bid
    // admin sees controls even if auction not running. but teams shouldn't be able to until admin starts.
    renderBidButtons();
    return;
  }

  if (currentUser.role === "team") {
    document.getElementById("role-banner").innerText = `Team Manager: ${currentUser.team}`;
    if (adminPanel) adminPanel.style.display = "none";
    if (adminAdvanced) adminAdvanced.style.display = "none";
    if (bidGrid) bidGrid.style.display = "grid"; // team sees their bid buttons
    renderBidButtons();
    return;
  }

  if (currentUser.role === "viewer") {
    document.getElementById("role-banner").innerText = "Viewer (Read-only)";
    if (adminPanel) adminPanel.style.display = "none";
    if (adminAdvanced) adminAdvanced.style.display = "none";
    if (bidGrid) bidGrid.style.display = "grid"; // viewers see bids but can't click
    renderBidButtons();
    return;
  }
}

/* ---------------- Tabs ---------------- */
function showTab(tab) {
  document.querySelectorAll(".tab-content").forEach(t => t.style.display = "none");
  const el = document.getElementById(tab + "-tab");
  if (el) el.style.display = "block";
  if (tab === "teams" || tab === "squads") renderTeamInfo();
  if (tab === "livefeed") renderLiveFeed();
}

/* ---------------- Preload logos ---------------- */
const _preloadedLogos = {};
function preloadLogos() {
  Object.keys(teamLogos).forEach(k => {
    const i = new Image();
    i.onload = () => { _preloadedLogos[k] = teamLogos[k]; };
    i.onerror = () => { _preloadedLogos[k] = null; };
    i.src = teamLogos[k];
  });
}

/* ---------------- IPL increments ---------------- */
function getIncrementForBid(bid) {
  // bid is in Lakh
  if (bid < 20) return 2;      // 0 - 19: 2L
  if (bid < 50) return 5;      // 20 - 49: 5L
  if (bid < 100) return 10;    // 50 - 99: 10L
  if (bid < 200) return 20;    // 100 - 199: 20L
  if (bid < 300) return 25;    // 200 - 299: 25L
  if (bid < 500) return 50;    // 300 - 499: 50L
  if (bid < 2000) return 50;   // 500 - 1999: 50L
  return 100;                  // >=2000: 100L
}

/* ---------------- Init ---------------- */
async function init() {
  loadState();
  preloadLogos();

  try {
    const res = await fetch("assets/data/players.json");
    players = await res.json();
  } catch (e) { players = []; console.error("Failed to load players.json", e); }

  if (index < 0) index = 0; if (index >= players.length) index = 0;
  setupRolePermissions();
  loadPlayerUI();
  renderTeamInfo();
  renderLiveFeed();
  applyCompactMode();

  // If auctionRunning true on load we don't auto-start the timer (admin should control),
  // but we sync the UI to show bidding enabled in other tabs:
  renderBidButtons();
}

/* ---------------- Player UI rendering ---------------- */
function currentPlayerName() { const p = players[index]; return p ? (p.first_name + " " + p.last_name) : "Unknown"; }
function renderPlayerImage(p) {
  const img = document.getElementById("player-img"); if (!img) return;
  if (p && p.image) { img.src = p.image; return; }
  if (p && p.first_name) {
    const initials = ((p.first_name || "").charAt(0) + (p.last_name || "").charAt(0)).toUpperCase();
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'><rect width='100%' height='100%' fill='#222'/><text x='50%' y='55%' font-size='72' fill='#fff' text-anchor='middle' font-family='Arial' font-weight='700'>${initials}</text></svg>`;
    img.src = 'data:image/svg+xml;base64,' + btoa(svg); return;
  }
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'><rect width='100%' height='100%' fill='#222'/><circle cx='120' cy='80' r='36' fill='#444'/><rect x='60' y='130' width='120' height='60' rx='12' fill='#444'/></svg>`;
  img.src = 'data:image/svg+xml;base64,' + btoa(svg);
}

function loadPlayerUI() {
  const p = players[index];
  if (!p) {
    const pn = document.getElementById("player-name"); if (pn) pn.innerText = "No player";
    return;
  }
  document.getElementById("player-name").innerText = p.first_name + " " + p.last_name;
  document.getElementById("player-role").innerText = p.role || "";
  document.getElementById("player-country").innerText = p.country || "";
  document.getElementById("player-set").innerText = p.set ? ("Set: " + p.set) : "";
  document.getElementById("player-base").innerText = "Base Price: " + p.reserve_price_lakh + " Lakh";
  renderPlayerImage(p);

  // restore or reset bids
  if (!currentBids || currentBids.length === 0) {
    currentBid = p.reserve_price_lakh || 0;
    currentTeam = null;
    secondHighest = 0;
  } else {
    computeHighsFromCurrentBids();
  }
  renderBidButtons();
  updateUI();
}

/* ---------------- Render bid buttons ---------------- */
function renderBidButtons() {
  const container = document.getElementById("bid-grid");
  if (!container) return;
  container.innerHTML = "";

  const base = currentBid || (players[index] ? players[index].reserve_price_lakh : 0);
  const inc = getIncrementForBid(base);

  Object.keys(purse).forEach(team => {
    // teams can only bid for themselves (except admin)
    if (currentUser && currentUser.role === "team" && currentUser.team !== team) return;

    const btn = document.createElement("button");
    btn.className = "bid-btn";

    const logoSrc = _preloadedLogos[team] || teamLogos[team] || "";
    const logoHTML = logoSrc ? `<img src="${logoSrc}" style="height:18px;vertical-align:middle;margin-right:8px;" />` : "";

    btn.innerHTML = `${logoHTML}${team} + ${inc}L`;
    btn.onclick = () => placeBid(team);

    // Disable for viewer (read-only)
    if (currentUser && currentUser.role === "viewer") {
      btn.disabled = true;
      btn.style.opacity = 0.6;
    }

    // Disable team managers if auction is NOT running
    if (currentUser && currentUser.role === "team" && !auctionRunning) {
      btn.disabled = true;
      btn.style.opacity = 0.5;
    }

    // Append
    container.appendChild(btn);
  });

  // Make the container visible if user exists
  if (currentUser) {
    container.style.display = "grid";
    // show hint once for team manager if bidding disabled
    if (currentUser.role === "team" && !auctionRunning) {
      // small short toast; avoid spamming: show only if not recently shown
      showToast("Auction stopped / not started — bidding disabled until Admin starts the timer", "warn", 2200);
    }
  } else {
    container.style.display = "none";
  }
}

/* ----------------- Admin helper: reset timer & disable bidding ----------------- */
function adminActionResetTimer(message = "Timer reset to default by Admin action") {
  // called after admin performs pass/sell/goback/undo/redo/etc.
  timeLeft = defaultTimer;
  // stop running timer
  stopTimerNoToast();
  auctionRunning = false;
  // update timer UI elements if present
  const tE = document.getElementById("timer"); if (tE) tE.innerText = timeLeft;
  const rtE = document.getElementById("timer-value"); if (rtE) rtE.innerText = timeLeft;
  // re-render bid buttons to disable team managers
  renderBidButtons();
  showToast(message, "info");
  saveState();
  broadcastMessage({ type: 'TIMER_STOP' });
}

/* ---------------- Place bid (extend timer) ---------------- */
function placeBid(team) {
  // permission checks
  if (currentUser && currentUser.role === "team" && currentUser.team !== team) { showToast("You can only bid for your team", "warn"); return; }
  if (currentUser && currentUser.role === "viewer") { showToast("Viewer - read only", "warn"); return; }
  if (!auctionRunning) { showToast("Bidding disabled — Admin must start the timer", "warn"); return; }

  const p = players[index];
  if (!p) { showToast("No player loaded", "warn"); return; }

  // compute next bid
  const base = currentBid || (p.reserve_price_lakh || 0);
  const inc = getIncrementForBid(base);
  const nextBid = base + inc;

  // Ensure team has enough purse
  if (purse[team] < nextBid) { showToast(team + " has insufficient purse!", "error"); return; }

  // PURSE enforcement to ensure minimum squad size
  const squad = squads[team] || [];
  const playersNeededToReachMin = Math.max(0, MIN_SQUAD_SIZE - squad.length);
  const minReserveNeeded = playersNeededToReachMin * MIN_BASE_PRICE;
  const maxAllowedBid = purse[team] - minReserveNeeded;
  if (nextBid > maxAllowedBid) {
    showToast(`${team} cannot bid ${nextBid}L; needs to reserve ~${minReserveNeeded}L for minimum squad`, "error");
    return;
  }

  // record snapshot for undo (bid action)
  pushActionSnapshot(`Bid by ${team} ${nextBid}L`);

  // Append bid
  currentBids.push({ team, bid: nextBid, time: new Date().toISOString() });
  computeHighsFromCurrentBids();
  addToLiveFeed(team, nextBid, currentPlayerName(), false);

  // Timer extension: only extend if hammer sequence hasn't started
  if (timeLeft > HAMMER_THRESHOLD) {
    timeLeft = Math.min(maxTimerCap, (timeLeft || defaultTimer) + bidExtendSeconds);
    const tEl = document.getElementById("timer"); if (tEl) tEl.innerText = timeLeft;
    const rtEl = document.getElementById("timer-value"); if (rtEl) rtEl.innerText = timeLeft;
  } else {
    showToast("Bid accepted (hammer — no time extension)", "info");
  }

  renderBidButtons();
  updateUI();
  highlightHighestTeam();
  saveState();
  // broadcast the new state
  broadcastMessage({ type: 'ACTION' });
}

/* ---------------- compute highs ---------------- */
function computeHighsFromCurrentBids() {
  if (!currentBids || currentBids.length === 0) {
    currentBid = players[index] ? players[index].reserve_price_lakh || 0 : 0;
    currentTeam = null;
    secondHighest = 0;
    return;
  }
  const sorted = [...currentBids].sort((a, b) => b.bid - a.bid);
  currentBid = sorted[0].bid;
  currentTeam = sorted[0].team;
  secondHighest = (sorted[1] && sorted[1].bid) || 0;
}

/* ---------------- UI updates & highlight ---------------- */
function updateUI() {
  const teamEl = document.getElementById("current-team-label");
  const bidEl = document.getElementById("current-bid-amount");

  if (teamEl) {
    if (currentTeam) teamEl.innerText = `${currentTeam} - Current Bid`;
    else teamEl.innerText = "No Bids Yet";
  }

  if (bidEl) {
    if (currentTeam) bidEl.innerText = `₹ ${currentBid} Lakh`;
    else bidEl.innerText = "₹ 0 Lakh";
  }
}

function highlightHighestTeam() {
  const playerCard = document.getElementById("player-card");
  if (!playerCard) return;
  Object.values(teamColorClass).forEach(cls => playerCard.classList.remove(cls));
  if (currentTeam && teamColorClass[currentTeam]) playerCard.classList.add(teamColorClass[currentTeam]);
  renderTeamInfo();
}

/* ---------------- SELL flow ---------------- */
function onSellClicked() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  if (!currentTeam) { showToast("No bids to sell", "warn"); return; }

  const p = players[index];
  const team = currentTeam;
  const squad = squads[team] || [];
  if (squad.length >= MAX_SQUAD_SIZE) { showToast(`${team} already at max squad (${MAX_SQUAD_SIZE})`, "error"); return; }
  const isOverseas = p.country && p.country.toLowerCase() !== "india";
  if (isOverseas) {
    const overseasCount = (squad.filter(x => x.country && x.country.toLowerCase() !== "india").length) || 0;
    if (overseasCount >= MAX_OVERSEAS) { showToast(`${team} reached max overseas (${MAX_OVERSEAS})`, "error"); return; }
  }

  pushActionSnapshot(`Sell ${currentPlayerName()} to ${team} for ${currentBid}L`);

  const t = document.getElementById("sell-confirm-text"); if (t) t.innerText = `Sell ${currentPlayerName()} to ${team} for ${currentBid} Lakh?`;
  const modal = document.getElementById("sell-modal"); if (modal) modal.style.display = "flex";
}

function closeSellModal() { const m = document.getElementById("sell-modal"); if (m) m.style.display = "none"; }

function confirmSell() {
  const m = document.getElementById("sell-modal"); if (m) m.style.display = "none";
  performSell();
}

function performSell(options = {}) {
  if (!currentTeam) { showToast("No highest bidder", "warn"); return; }
  const p = players[index];
  const pname = currentPlayerName();
  const team = currentTeam;
  const squad = squads[team] || [];

  if (squad.length >= MAX_SQUAD_SIZE) { showToast("Max squad reached", "error"); return; }
  const isOverseas = p.country && p.country.toLowerCase() !== "india";
  if (isOverseas) {
    const overseasCount = (squad.filter(x => x.country && x.country.toLowerCase() !== "india").length) || 0;
    if (overseasCount >= MAX_OVERSEAS) { showToast("Max overseas reached", "error"); return; }
  }

  purse[team] -= currentBid;
  const saleObj = { name: pname, role: p.role || "", price: currentBid, set: p.set || "", country: p.country || "" };
  squads[team] = squads[team] || [];
  squads[team].push(saleObj);
  lastSale = { ...saleObj, team, index };

  addToLiveFeed(team, currentBid, pname, true);

  currentBids = [];
  currentBid = 0;
  currentTeam = null;
  secondHighest = 0;

  // stop timer quietly
  stopTimerNoToast();

  saveState();
  renderTeamInfo();
  renderBidButtons();
  updateUI();

  // after a sale admin likely wants to reset timer so bidding is disabled until they start again
  adminActionResetTimer("Sold — timer reset. Admin must start next auction.");
  broadcastMessage({ type: 'ACTION' });
}

/* ---------------- Undo last sale ---------------- */
function undoLastSale() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  if (!lastSale) { showToast("No sale to undo", "warn"); return; }
  pushActionSnapshot(`Undo last sale ${lastSale.name}`);

  const t = lastSale.team;
  const s = squads[t] || [];
  if (!s.length) { showToast("Nothing to undo", "warn"); return; }
  const popped = s.pop();
  purse[t] += popped.price || 0;
  addToLiveFeed(t, popped.price || 0, `${popped.name} (UNDO)`, false);

  lastSale = null;
  saveState();
  renderTeamInfo();
  showToast("Last sale undone", "info");
  adminActionResetTimer("Undo last sale — timer reset");
  broadcastMessage({ type: 'ACTION' });
}

/* ---------- Accelerated-phase support ---------- */
let auctionPhase = "main";    // "main" or "accelerated"
let acceleratedList = [];     // array of player indices to be run in accelerated phase
let acceleratedCursor = 0;

function addPlayerToAccelerated(indexToAdd) {
  if (!acceleratedList.includes(indexToAdd)) acceleratedList.push(indexToAdd);
  showToast(`Added ${players[indexToAdd].first_name} ${players[indexToAdd].last_name} to accelerated list`, "info");
  saveState();
  broadcastMessage({ type: 'ACTION' });
}

function enterAcceleratedPhase() {
  if (auctionPhase === ACCELERATED_PHASE_NAME) { showToast("Already in accelerated phase", "warn"); return; }
  auctionPhase = ACCELERATED_PHASE_NAME;
  acceleratedCursor = 0;
  if (acceleratedList.length === 0) { showToast("Accelerated list empty", "warn"); return; }
  index = acceleratedList[acceleratedCursor];
  currentBids = []; currentBid = 0; currentTeam = null; secondHighest = 0;
  loadPlayerUI();
  showToast("Entered Accelerated Phase", "info");
  saveState();
  broadcastMessage({ type: 'ACTION' });
}

function nextAcceleratedPlayer() {
  acceleratedCursor++;
  if (acceleratedCursor >= acceleratedList.length) {
    showToast("Accelerated list complete", "info");
    auctionPhase = "main";
    acceleratedList = [];
    saveState();
    broadcastMessage({ type: 'ACTION' });
    return;
  }
  index = acceleratedList[acceleratedCursor];
  currentBids = []; currentBid = 0; currentTeam = null; secondHighest = 0;
  loadPlayerUI();
  saveState();
  broadcastMessage({ type: 'ACTION' });
}

/* ---------------- Timer Engine ---------------- */
function startTimer(seconds = defaultTimer) {
  // ensure single timer
  stopTimerNoToast();

  timeLeft = Math.max(0, Math.floor(Number(seconds)));
  // sync both UI variations if present
  const tEl = document.getElementById("timer"); if (tEl) tEl.innerText = timeLeft;
  const rtEl = document.getElementById("timer-value"); if (rtEl) rtEl.innerText = timeLeft;

  // flag indicating whether we've announced 60-sec warning yet
  let warned60 = false;

  auctionTimer = setInterval(() => {
    timeLeft--;
    if (timeLeft < 0) timeLeft = 0;

    const tEl2 = document.getElementById("timer"); if (tEl2) tEl2.innerText = timeLeft;
    const rtEl2 = document.getElementById("timer-value"); if (rtEl2) rtEl2.innerText = timeLeft;

    if (timeLeft === 60 && !warned60) {
      warned60 = true;
      showToast("⏳ 60 seconds remaining!", "warn");
    }

    if (timeLeft <= HAMMER_THRESHOLD && timeLeft > 0) {
      if (timeLeft === HAMMER_THRESHOLD) showToast("🔨 Hammer sequence begins — no further time extensions on bids", "info");
    }

    if (timeLeft <= 0) {
      if (auctionTimer) { clearInterval(auctionTimer); auctionTimer = null; }
      auctionRunning = false;

      if (currentTeam) {
        pushActionSnapshot(`Auto-sell ${currentPlayerName()} to ${currentTeam} for ${currentBid}L`);
        showToast(`🟢 SOLD to ${currentTeam} for ${currentBid}L`, "success");
        performSell({ fromAuto: true });
        nextPlayer();
      } else {
        addToLiveFeed("PASSED", 0, currentPlayerName(), false);
        showToast("🟡 Player passed due to timeout", "info");
        pushActionSnapshot(`Pass ${currentPlayerName()}`);
        nextPlayer();
      }
      saveState();
      broadcastMessage({ type: 'ACTION' });
      return;
    }
  }, 1000);

  auctionRunning = true;
  // notify teams that timer is running
  showToast("Timer started — bidding enabled", "success");
  renderBidButtons(); // enable/disable accordingly
  saveState();
  broadcastMessage({ type: 'TIMER_START', seconds: seconds || defaultTimer });
}

function stopTimerNoToast() {
  if (auctionTimer) { clearInterval(auctionTimer); auctionTimer = null; }
  auctionRunning = false;
  saveState();
  renderBidButtons();
  broadcastMessage({ type: 'TIMER_STOP' });
}

function stopTimerManual() {
  stopTimerNoToast();
  showToast("⏸ Timer stopped", "info");
  // notify team managers via toast (visible to the current browser)
  showToast("Auction stopped by Admin — bidding disabled for teams", "warn");
  renderBidButtons();
}

function resumeTimerManual() {
  if (timeLeft && timeLeft > 0) startTimer(timeLeft);
  else startTimer(defaultTimer);
  showToast("▶ Timer resumed", "info");
  broadcastMessage({ type: 'TIMER_START', seconds: timeLeft || defaultTimer });
}

function resetTimerManual() {
  timeLeft = defaultTimer;
  startTimer(defaultTimer);
  showToast(`⟲ Timer reset to ${defaultTimer}s`, "info");
  broadcastMessage({ type: 'TIMER_RESET', message: `Timer reset to ${defaultTimer}s` });
}

function extendTimerManual() {
  timeLeft = Math.min(maxTimerCap, (timeLeft || defaultTimer) + bidExtendSeconds);
  const tE = document.getElementById("timer"); if (tE) tE.innerText = timeLeft;
  const rtE = document.getElementById("timer-value"); if (rtE) rtE.innerText = timeLeft;
  showToast(`+${bidExtendSeconds}s added`, "info");
  saveState();
  broadcastMessage({ type: 'ACTION' });
}

function adminStartTimer() {
  if (!currentUser || currentUser.role !== "admin") {
    showToast("Admin only can start timer", "warn");
    return;
  }
  startTimer(defaultTimer);
  // startTimer already shows toast & enables bidding
  saveState();
  // broadcast handled inside startTimer
}

/* ---------------- Pass / navigation ---------------- */
function passPlayer() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  pushActionSnapshot(`Pass ${currentPlayerName()}`);
  stopTimerNoToast();
  const pname = currentPlayerName();
  currentBids = []; currentBid = 0; currentTeam = null; secondHighest = 0;
  addToLiveFeed("PASSED", 0, pname, false);
  saveState();
  adminActionResetTimer("Pass performed — timer reset. Admin must start next player.");
  broadcastMessage({ type: 'ACTION' });
  nextPlayer();
}

function goBackPlayer() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  if (index > 0) {
    pushActionSnapshot(`GoBack to previous player`);
    index--;
    currentBids = []; currentBid = 0; currentTeam = null; secondHighest = 0;
    loadPlayerUI();
    saveState();
    adminActionResetTimer("Went back — timer reset. Admin must start.");
    broadcastMessage({ type: 'ACTION' });
  } else showToast("Already at first player", "warn");
}

function nextPlayer() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  index++;
  if (index >= players.length) {
    stopTimerNoToast();
    showToast("Auction complete", "success");
    saveState();
    broadcastMessage({ type: 'ACTION' });
    return;
  }
  currentBids = []; currentBid = 0; currentTeam = null; secondHighest = 0;
  loadPlayerUI();
  saveState();
  adminActionResetTimer("Moved to next player — timer reset");
  broadcastMessage({ type: 'ACTION' });
}

function skipSet() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const currentSet = players[index] ? players[index].set : null;
  if (!currentSet) { showToast("This player has no set info", "warn"); return; }
  pushActionSnapshot(`Skip set ${currentSet}`);
  let i = index;
  while (i < players.length && players[i].set === currentSet) {
    addToLiveFeed("SKIPPED", 0, (players[i].first_name + " " + players[i].last_name), false);
    i++;
  }
  if (i >= players.length) { showToast("No further set", "warn"); return; }
  index = i;
  currentBids = []; currentBid = 0; currentTeam = null; secondHighest = 0;
  loadPlayerUI();
  saveState();
  adminActionResetTimer(`Skipped set ${currentSet} — timer reset`);
  broadcastMessage({ type: 'ACTION' });
  showToast(`Skipped set ${currentSet}`, "info");
}

/* ---------------- Team / squads render ---------------- */
function renderTeamInfo() {
  const purseDiv = document.getElementById("team-purses"); const squadsDiv = document.getElementById("team-squads");
  if (purseDiv) purseDiv.innerHTML = ""; if (squadsDiv) squadsDiv.innerHTML = "";
  Object.keys(purse).forEach(team => {
    const card = document.createElement("div"); card.className = "team-card";
    if (currentTeam === team) { card.classList.add("highlight"); card.classList.add("pulse"); if (teamColorClass[team]) card.classList.add(teamColorClass[team]); }
    const img = document.createElement("img"); img.src = teamLogos[team] || ""; img.onerror = () => { img.style.display = "none"; };
    card.appendChild(img);
    const h = document.createElement("div"); h.innerHTML = `<strong>${team}</strong><div>Purse: <b>${purse[team]}</b> Lakh</div>`;
    card.appendChild(h);
    if (purseDiv) purseDiv.appendChild(card);

    let table = `<h4>${team}</h4><table class="squad-table"><tr><th>Player</th><th>Role</th><th>Price</th></tr>`;
    (squads[team] || []).forEach(ply => {
      table += `<tr><td>${ply.name}</td><td>${ply.role}</td><td>${ply.price}</td></tr>`;
    });
    table += `</table>`;
    if (squadsDiv) squadsDiv.innerHTML += table;
  });
}

/* ---------------- Live feed (newest-first) ---------------- */
function addToLiveFeed(team, bid, player, sold = false) {
  const entry = { team, bid, player, sold, time: new Date().toLocaleTimeString() };
  bidHistory.push(entry);
  if (bidHistory.length > 2000) bidHistory = bidHistory.slice(-2000);
  prependLiveEntry(entry);
  saveState();
}

function prependLiveEntry(e) {
  const feed = document.getElementById("live-feed");
  if (!feed) return;
  const div = document.createElement("div"); div.className = "live-entry";
  let html = "";
  if (e.team === "PASSED") html = `<div class="icon">🟡</div><div><b>PASSED</b> ${e.player} <span style="color:#999">(${e.time})</span></div>`;
  else if (e.team === "SKIPPED") html = `<div class="icon">🔵</div><div><b>SKIPPED</b> ${e.player} <span style="color:#999">(${e.time})</span></div>`;
  else if (e.sold) html = `<div class="icon">🟢</div><div><b>SOLD</b> ${e.player} → ${e.team} for ${e.bid}L <span style="color:#999">(${e.time})</span></div>`;
  else html = `<div class="icon">🔥</div><div><b>BID</b> ${e.team} ${e.bid}L on ${e.player} <span style="color:#999">(${e.time})</span></div>`;
  div.innerHTML = html;
  if (feed.firstChild) feed.insertBefore(div, feed.firstChild); else feed.appendChild(div);
  // trim visible DOM
  while (feed.childNodes.length > FEED_VISIBLE_LIMIT) feed.removeChild(feed.lastChild);
}

function renderLiveFeed() {
  const feed = document.getElementById("live-feed"); if (!feed) return;
  feed.innerHTML = "";
  const slice = bidHistory.slice(-FEED_VISIBLE_LIMIT).reverse();
  slice.forEach(e => {
    const div = document.createElement("div"); div.className = "live-entry";
    let html = "";
    if (e.team === "PASSED") html = `<div class="icon">🟡</div><div><b>PASSED</b> ${e.player} <span style="color:#999">(${e.time})</span></div>`;
    else if (e.team === "SKIPPED") html = `<div class="icon">🔵</div><div><b>SKIPPED</b> ${e.player} <span style="color:#999">(${e.time})</span></div>`;
    else if (e.sold) html = `<div class="icon">🟢</div><div><b>SOLD</b> ${e.player} → ${e.team} for ${e.bid}L <span style="color:#999">(${e.time})</span></div>`;
    else html = `<div class="icon">🔥</div><div><b>BID</b> ${e.team} ${e.bid}L on ${e.player} <span style="color:#999">(${e.time})</span></div>`;
    div.innerHTML = html; feed.appendChild(div);
  });
}

/* ---------------- CSV export ---------------- */
function exportCSV() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const rows = [["Team", "Player", "Role", "Price (L)", "Set", "Country"]];
  Object.keys(squads).forEach(team => { (squads[team] || []).forEach(p => rows.push([team, p.name, p.role, p.price, p.set || "", p.country || ""])); });
  const csv = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" }); const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = "final_squads.csv"; a.click(); URL.revokeObjectURL(url);
  showToast("CSV exported", "success");
}

/* ---------------- Admin setters ---------------- */
function setConstraints() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const maxS = Number(document.getElementById("max-squad-input").value);
  const minS = Number(document.getElementById("min-squad-input").value);
  const maxO = Number(document.getElementById("max-overseas-input").value);
  if (isNaN(maxS) || isNaN(minS) || isNaN(maxO)) { showToast("Enter valid numbers", "warn"); return; }
  if (minS > maxS) { showToast("MIN cannot be > MAX", "warn"); return; }
  MAX_SQUAD_SIZE = maxS; MIN_SQUAD_SIZE = minS; MAX_OVERSEAS = maxO;
  saveState(); showToast("Constraints saved", "success");
  broadcastMessage({ type: 'ACTION' });
}

function setTimerForCurrentPlayer() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const val = Number(document.getElementById("timer-duration-input").value);
  if (!val || val < 5) { showToast("Enter valid timer (>=5s)", "warn"); return; }
  defaultTimer = val; startTimer(defaultTimer); saveState(); showToast(`Timer set to ${defaultTimer}s`, "info");
  broadcastMessage({ type: 'TIMER_START', seconds: defaultTimer });
}

function setBidExtension() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const val = Number(document.getElementById("bid-extend-input").value);
  if (isNaN(val) || val < 0) { showToast("Invalid extend seconds", "warn"); return; }
  bidExtendSeconds = val; saveState(); showToast(`Bid extend set to ${bidExtendSeconds}s`, "info");
  broadcastMessage({ type: 'ACTION' });
}

function setToastDuration() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const val = Number(document.getElementById("toast-duration-input").value);
  if (isNaN(val) || val < 500) { showToast("Invalid duration", "warn"); return; }
  TOAST_DURATION = val; saveState(); showToast("Toast duration updated", "info");
  broadcastMessage({ type: 'ACTION' });
}

function setUndoMax() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const val = Number(document.getElementById("undo-max-input").value);
  if (isNaN(val) || val < 5) { showToast("Invalid undo max", "warn"); return; }
  UNDO_MAX = Math.min(200, val);
  saveState(); showToast(`Undo max set to ${UNDO_MAX}`, "info");
  broadcastMessage({ type: 'ACTION' });
}

/* ---------------- Compact mode ---------------- */
function toggleCompactMode() { compactMode = !compactMode; applyCompactMode(); saveState(); broadcastMessage({ type: 'ACTION' }); }
function applyCompactMode() { if (compactMode) document.documentElement.classList.add("compact"); else document.documentElement.classList.remove("compact"); }

/* ---------------- Restart ---------------- */
function restartAuction() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  if (!confirm("Restart auction and CLEAR saved data? This will reset purses, squads and progress.")) return;
  localStorage.removeItem("auction_state");
  broadcastMessage({ type: 'ACTION' });
  location.reload();
}

/* ---------------- Utility expose ---------------- */
window.onRoleChange = onRoleChange;
window.login = login;
window.logout = logout;
window.showTab = showTab;
window.placeBid = placeBid;
window.startTimer = startTimer;
window.stopTimerManual = stopTimerManual;
window.resumeTimerManual = resumeTimerManual;
window.resetTimerManual = resetTimerManual;
window.extendTimerManual = extendTimerManual;
window.onSellClicked = onSellClicked;
window.closeSellModal = closeSellModal;
window.confirmSell = confirmSell;
window.passPlayer = passPlayer;
window.goBackPlayer = goBackPlayer;
window.nextPlayer = nextPlayer;
window.skipSet = skipSet;
window.exportCSV = exportCSV;
window.dismissAllToasts = dismissAllToasts;
window.setConstraints = setConstraints;
window.setTimerForCurrentPlayer = setTimerForCurrentPlayer;
window.setBidExtension = setBidExtension;
window.undoAction = undoAction;
window.redoAction = redoAction;
window.undoLastSale = undoLastSale;
window.setToastDuration = setToastDuration;
window.setUndoMax = setUndoMax;
window.toggleCompactMode = toggleCompactMode;

/* ---------------- Init + helpers ---------------- */
init();
preloadLogos();

// Trigger login() when user presses ENTER on the login screen
document.addEventListener("keydown", function (e) {
  if (e.key === "Enter") {
    const loginScreen = document.getElementById("login-screen");
    if (loginScreen && loginScreen.style.display !== "none") {
      login();
    }
  }
});
