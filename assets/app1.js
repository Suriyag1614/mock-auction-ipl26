/* ------------------------------------------------------------------------
  Mock IPL Auction — v3 engine
  - Reliable timer engine: start / stop / resume / reset / extend
  - Proper timeout: SOLD if bids exist, PASSED if none
  - UNDO / REDO true stack (snapshot approach), max stack default 50
  - Admin panel controls for timer and undo stack size
  - Preloaded logos, bid buttons with <img>
  - Live feed newest-first capped (200 visible)
  - Persisted state via localStorage
  - Edge-compatible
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

/* timer state */
let auctionTimer = null;
let timeLeft = 0;
let defaultTimer = 30;
let bidExtendSeconds = 10;
let maxTimerCap = 300; // cap after extensions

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

/* ---------------- Persistence ---------------- */
function saveState() {
  const snapshot = {
    squads, purse, index, currentBids, currentBid, currentTeam,
    timeLeft, defaultTimer, bidExtendSeconds, bidHistory, lastSale,
    MAX_SQUAD_SIZE, MIN_SQUAD_SIZE, MAX_OVERSEAS,
    UNDO_MAX, TOAST_DURATION, compactMode, currentUser,
    undoStack, redoStack
  };
  // don't attempt to store functions or DOM
  localStorage.setItem("auction_state", JSON.stringify(snapshot));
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
    timeLeft = s.timeLeft || timeLeft;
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
    // restore undo/redo stacks (they contain snapshots — careful about size)
    undoStack = s.undoStack || [];
    redoStack = s.redoStack || [];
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

/* ----------------- Undo/Redo (snapshot strategy) -----------------
 Each action that mutates auction core state should call pushActionSnapshot(actionLabel)
 Snapshot includes enough state to restore exactly:
  - index, players, currentBids, currentBid, currentTeam, 
  - timeLeft
  - purse, squads
  - bidHistory length (we'll restore full bidHistory too)
IMPORTANT: snapshots are deep clones to avoid references.
------------------------------------------------------------------*/
function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }

function pushActionSnapshot(label = "") {
  // snapshot core state
  const snap = {
    label,
    time: new Date().toISOString(),
    index,
    currentBids: deepClone(currentBids),
    currentBid,
    currentTeam,
    timeLeft,
    purse: deepClone(purse),
    squads: deepClone(squads),
    bidHistory: deepClone(bidHistory),
    lastSale: deepClone(lastSale)
  };
  undoStack.push(snap);
  // cap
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
    index, currentBids: deepClone(currentBids), currentBid, currentTeam, timeLeft,
    purse: deepClone(purse), squads: deepClone(squads), bidHistory: deepClone(bidHistory), lastSale: deepClone(lastSale)
  };
  redoStack.push(currentSnap);
  // pop from undo and restore
  const snap = undoStack.pop();
  restoreSnapshot(snap);
  showToast(`Undone: ${snap.label || "action"}`, "info");
  saveState();
}

function redoAction() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  if (redoStack.length === 0) { showToast("Nothing to redo", "warn"); return; }
  // push current to undo
  const currentSnap = {
    index, currentBids: deepClone(currentBids), currentBid, currentTeam, timeLeft,
    purse: deepClone(purse), squads: deepClone(squads), bidHistory: deepClone(bidHistory), lastSale: deepClone(lastSale)
  };
  undoStack.push(currentSnap);
  const snap = redoStack.pop();
  restoreSnapshot(snap);
  showToast("Redo applied", "info");
  saveState();
}

function restoreSnapshot(snap) {
  stopTimerNoToast(); // ensure interval cleared
  index = snap.index;
  currentBids = deepClone(snap.currentBids || []);
  currentBid = snap.currentBid || 0;
  currentTeam = snap.currentTeam || null;
  timeLeft = snap.timeLeft || 0;
  purse = deepClone(snap.purse || purse);
  squads = deepClone(snap.squads || squads);
  bidHistory = deepClone(snap.bidHistory || bidHistory);
  lastSale = snap.lastSale || lastSale;
  // UI refresh (order matters)
  loadPlayerUI();      // Load player first
  renderTeamInfo();    // Then team cards
  renderLiveFeed();    // Then live feed (snapshot-accurate)

}

/* ----------------- Login / permissions ----------------- */
function onRoleChange() {
  const role = document.getElementById("role-select").value;
  document.getElementById("team-row").style.display = role === "team" ? "block" : "none";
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

  saveState();
  document.getElementById("login-screen").style.display = "none";
  document.getElementById("app-screen").style.display = "block";
  document.getElementById("app-header").style.display = "flex";
  document.getElementById("current-user").innerText = currentUser.role + (currentUser.team ? (" - " + currentUser.team) : "");
  setupRolePermissions();
  showTab("auction");
  renderTeamInfo();
  loadPlayerUI();
  renderLiveFeed();
}

function logout() {
  currentUser = null;
  const raw = JSON.parse(localStorage.getItem("auction_state") || "{}");
  delete raw.currentUser;
  localStorage.setItem("auction_state", JSON.stringify(raw));
  location.reload();
}

function setupRolePermissions() {
  document.getElementById("app-header").style.display = currentUser ? "flex" : "none";
  document.getElementById("admin-controls").style.display = "none";
  ["admin-stop-btn", "admin-resume-btn", "admin-skip-set-btn", "admin-undo-btn", "admin-restart-btn"].forEach(id => {
    const el = document.getElementById(id); if (el) el.style.display = "none";
  });
  // default
  document.getElementById("pass-btn").style.display = "inline-block";
  document.getElementById("goback-btn").style.display = "inline-block";

  if (!currentUser) {
    document.getElementById("login-screen").style.display = "block"; document.getElementById("app-screen").style.display = "none"; return;
  }

  document.getElementById("current-user").innerText = currentUser.role + (currentUser.team ? (" - " + currentUser.team) : "");
  document.getElementById("login-screen").style.display = "none"; document.getElementById("app-screen").style.display = "block";

  if (currentUser.role === "admin") {
    document.getElementById("role-banner").innerText = "Admin (Auctioneer)";
    document.getElementById("admin-controls").style.display = "block";
    ["admin-stop-btn", "admin-skip-set-btn", "admin-undo-btn", "admin-restart-btn", "admin-resume-btn", "admin-reset-btn", "admin-extend-btn", "admin-undo-last-sale"].forEach(id => {
      const el = document.getElementById(id); if (el) el.style.display = "inline-block";
    });
    document.getElementById("timer-duration-input").value = defaultTimer;
    document.getElementById("bid-extend-input").value = bidExtendSeconds;
    document.getElementById("max-squad-input").value = MAX_SQUAD_SIZE;
    document.getElementById("min-squad-input").value = MIN_SQUAD_SIZE;
    document.getElementById("max-overseas-input").value = MAX_OVERSEAS;
    document.getElementById("toast-duration-input").value = TOAST_DURATION;
    document.getElementById("undo-max-input").value = UNDO_MAX;
    document.getElementById("compact-toggle").style.display = "inline-block";
    return;
  }

  if (currentUser.role === "team") {
    document.getElementById("role-banner").innerText = `Team Manager: ${currentUser.team}`;

    // hide all admin controls
    [
      "sell-btn","next-btn","pass-btn","goback-btn",
      "admin-stop-btn","admin-resume-btn","admin-reset-btn",
      "admin-extend-btn","admin-undo-btn","admin-redo-btn",
      "admin-skip-set-btn","admin-restart-btn","admin-undo-last-sale"
    ].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = "none";
    });

    // allow only bidding buttons
    document.getElementById("bid-panel").style.display = "block";
    document.getElementById("compact-toggle").style.display = "inline-block";
}


  if (currentUser.role === "viewer") {
    document.getElementById("role-banner").innerText = "Viewer (Read-only)";
    document.getElementById("bid-panel").style.display = "block";
    // hide all admin controls
    [
      "sell-btn","next-btn","pass-btn","goback-btn",
      "admin-stop-btn","admin-resume-btn","admin-reset-btn",
      "admin-extend-btn","admin-undo-btn","admin-redo-btn",
      "admin-skip-set-btn","admin-restart-btn","admin-undo-last-sale"
    ].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = "none";
    });
  }
}

/* ---------------- Tabs ---------------- */
function showTab(tab) { document.querySelectorAll(".tab-content").forEach(t => t.style.display = "none"); document.getElementById(tab + "-tab").style.display = "block"; if (tab === "teams" || tab === "squads") renderTeamInfo(); if (tab === "livefeed") renderLiveFeed(); }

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
  if (bid < 20) return 5;
  if (bid < 100) return 5;
  if (bid < 200) return 10;
  if (bid < 300) return 20;
  if (bid < 500) return 25;
  if (bid < 1000) return 50;
  return 100;
}

/* ---------------- Load players and init UI ---------------- */
async function init() {
  loadState();
  preloadLogos();
  if (currentUser) {
    document.getElementById("login-screen").style.display = "none";
    document.getElementById("app-screen").style.display = "block";
    document.getElementById("app-header").style.display = "flex";
  }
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
  if (!p) { document.getElementById("player-name").innerText = "No player"; return; }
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
  // Timer: if timeLeft > 0 resume with that else set default
  if (timeLeft && timeLeft > 0) startTimer(timeLeft);
  else startTimer(defaultTimer);
}

/* ---------------- Render bid buttons (logos) ---------------- */
function renderBidButtons() {
  const container = document.getElementById("bid-buttons"); container.innerHTML = "";
  const base = currentBid || (players[index] ? players[index].reserve_price_lakh : 0);
  const inc = getIncrementForBid(base);
  Object.keys(purse).forEach(team => {
    if (currentUser && currentUser.role === "team" && currentUser.team !== team) return;
    if (currentUser && currentUser.role === "viewer") return;
    const btn = document.createElement("button");
    const logo = _preloadedLogos[team] ? `<img src="${_preloadedLogos[team]}" style="height:18px;vertical-align:middle;margin-right:8px;" />` : (teamLogos[team] ? `<img src="${teamLogos[team]}" style="height:18px;vertical-align:middle;margin-right:8px;opacity:0.85" />` : "");
    btn.innerHTML = `${logo}${team} + ${inc}L`;
    btn.onclick = () => placeBid(team);
    container.appendChild(btn);
  });
}

/* preloader (defined above - do not redeclare _preloadedLogos) */

/* ---------------- Place bid (extend timer) ---------------- */
function placeBid(team) {
  // Save snapshot for undo (action: Bid placed by team)
  pushActionSnapshot(`Bid by ${team}`);

  const base = currentBid || (players[index] ? players[index].reserve_price_lakh : 0);
  const inc = getIncrementForBid(base);
  const nextBid = base + inc;

  if (purse[team] < nextBid) { showToast(team + " has insufficient purse!", "error"); return; }

  currentBids.push({ team, bid: nextBid, time: new Date().toISOString() });
  computeHighsFromCurrentBids();
  addToLiveFeed(team, nextBid, currentPlayerName(), false);

  // extend timer
  timeLeft = Math.min(maxTimerCap, (timeLeft || defaultTimer) + bidExtendSeconds);
  document.getElementById("timer").innerText = timeLeft;
  renderBidButtons();
  updateUI();
  highlightHighestTeam();
  saveState();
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
  document.getElementById("current-bid").innerText = currentBid;
  document.getElementById("current-team").innerText = currentTeam || "None";
  document.getElementById("second-bid").innerText = secondHighest || 0;
  highlightHighestTeam();
}

function highlightHighestTeam() {
  const playerCard = document.getElementById("player-card");
  Object.values(teamColorClass).forEach(cls => playerCard.classList.remove(cls));
  if (currentTeam && teamColorClass[currentTeam]) playerCard.classList.add(teamColorClass[currentTeam]);
  renderTeamInfo();
}

/* ---------------- SELL flow (modal + checks) ---------------- */
function onSellClicked() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  if (!currentTeam) { showToast("No bids to sell", "warn"); return; }

  // Precheck constraints
  const p = players[index];
  const team = currentTeam;
  const squad = squads[team] || [];
  if (squad.length >= MAX_SQUAD_SIZE) { showToast(`${team} already at max squad (${MAX_SQUAD_SIZE})`, "error"); return; }
  const isOverseas = p.country && p.country.toLowerCase() !== "india";
  if (isOverseas) {
    const overseasCount = (squad.filter(x => x.country && x.country.toLowerCase() !== "india").length) || 0;
    if (overseasCount >= MAX_OVERSEAS) { showToast(`${team} reached max overseas (${MAX_OVERSEAS})`, "error"); return; }
  }

  // Snapshot before sale so undo will restore entire auction state
  pushActionSnapshot(`Sell ${currentPlayerName()} to ${team} for ${currentBid}L`);

  document.getElementById("sell-confirm-text").innerText = `Sell ${currentPlayerName()} to ${team} for ${currentBid} Lakh?`;
  document.getElementById("sell-modal").style.display = "flex";
}

function closeSellModal() { document.getElementById("sell-modal").style.display = "none"; }

function confirmSell() {
  document.getElementById("sell-modal").style.display = "none";
  performSell();
}

function performSell() {
  if (!currentTeam) { showToast("No highest bidder", "warn"); return; }
  const p = players[index];
  const pname = currentPlayerName();
  const squad = squads[currentTeam] || [];

  // Final constraint checks
  if (squad.length >= MAX_SQUAD_SIZE) { showToast("Max squad reached", "error"); return; }
  const isOverseas = p.country && p.country.toLowerCase() !== "india";
  if (isOverseas) {
    const overseasCount = (squad.filter(x => x.country && x.country.toLowerCase() !== "india").length) || 0;
    if (overseasCount >= MAX_OVERSEAS) { showToast("Max overseas reached", "error"); return; }
  }

  // Do sale
  purse[currentTeam] -= currentBid;
  const saleObj = { name: pname, role: p.role || "", price: currentBid, set: p.set || "", country: p.country || "" };
  squads[currentTeam] = squads[currentTeam] || [];
  squads[currentTeam].push(saleObj);
  lastSale = { ...saleObj, team: currentTeam, index };

  addToLiveFeed(currentTeam, currentBid, pname, true);

  // Clear bids/state for current player
  currentBids = [];
  currentBid = 0;
  currentTeam = null;
  secondHighest = 0;

  // stop timer before moving on
  stopTimerNoToast();

  saveState();
  renderTeamInfo();
  renderBidButtons();
  updateUI();

  // After a sale, automatically move to next player
  nextPlayer();
}

/* ---------------- Undo last sale (separate) ---------------- */
function undoLastSale() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  if (!lastSale) { showToast("No sale to undo", "warn"); return; }
  // push snapshot so redo possible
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
}

/* ---------------- Timer Engine (robust) ----------------
 - startTimer(seconds) -> stops existing interval cleanly and starts fresh
 - stopTimerNoToast() -> clear interval without toasts (internal)
 - stopTimerManual() -> admin-visible stop (shows toast)
 - resumeTimerManual() -> resume, uses stored timeLeft
 - resetTimerManual() -> reset to defaultTimer
 - extendTimerManual() -> extend by bidExtendSeconds (or configured)
 ------------------------------------------------------------------*/
function startTimer(seconds = defaultTimer) {
  // stop any existing interval quietly
  stopTimerNoToast();

  timeLeft = Math.max(0, Math.floor(Number(seconds)));
  document.getElementById("timer").innerText = timeLeft;

  // create new interval (only one active)
  auctionTimer = setInterval(() => {
    timeLeft--;
    if (timeLeft < 0) timeLeft = 0;
    document.getElementById("timer").innerText = timeLeft;
    // low time warning (only once)
    if (timeLeft === 30) {
        showToast("⏳ 30 seconds remaining!", "warn");
    }


    if (timeLeft <= 0) {
      // clear interval immediately to prevent reentrancy
      if (auctionTimer) { clearInterval(auctionTimer); auctionTimer = null; }
      // When timer expires decide outcome
      if (currentTeam) {
        // There was a highest bidder -> Sell automatically (we snapshot before sell in case undo)
        pushActionSnapshot(`Auto-sell ${currentPlayerName()} to ${currentTeam} for ${currentBid}L`);
        showToast(`🟢 SOLD to ${currentTeam} for ${currentBid}L`, "success");
        performSell();
      } else {
        // No bidder -> mark passed and move next
        addToLiveFeed("PASSED", 0, currentPlayerName(), false);
        showToast("🟡 Player passed due to timeout", "info");
        // snapshot for pass
        pushActionSnapshot(`Pass ${currentPlayerName()}`);
        nextPlayer();
      }
      // ensure state saved after action
      saveState();
      return;
    }
    // do not call saveState every tick; persist on major events and on stop/start
  }, 1000);

  // persist timer start
  saveState();
}

function stopTimerNoToast() {
  if (auctionTimer) { clearInterval(auctionTimer); auctionTimer = null; }
  // do not show toast
  saveState();
}

function stopTimerManual() {
  // admin stop
  stopTimerNoToast();
  showToast("⏸ Timer stopped", "info");
}

function resumeTimerManual() {
  // resume from existing timeLeft if >0, else default
  if (timeLeft && timeLeft > 0) startTimer(timeLeft);
  else startTimer(defaultTimer);
  showToast("▶ Timer resumed", "info");
}

function resetTimerManual() {
  // reset to defaultTimer, start afresh
  timeLeft = defaultTimer;
  startTimer(defaultTimer);
  showToast(`⟲ Timer reset to ${defaultTimer}s`, "info");
}

function extendTimerManual() {
  // admin-triggered extend
  timeLeft = Math.min(maxTimerCap, (timeLeft || defaultTimer) + bidExtendSeconds);
  document.getElementById("timer").innerText = timeLeft;
  showToast(`+${bidExtendSeconds}s added`, "info");
  saveState();
}

/* ---------------- Pass / navigation ---------------- */
function passPlayer() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  // Snapshot before pass
  pushActionSnapshot(`Pass ${currentPlayerName()}`);
  // Clear current bids and mark passed
  stopTimerNoToast();
  const pname = currentPlayerName();
  currentBids = []; currentBid = 0; currentTeam = null; secondHighest = 0;
  addToLiveFeed("PASSED", 0, pname, false);
  saveState();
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
  } else showToast("Already at first player", "warn");
}

function nextPlayer() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  index++;
  if (index >= players.length) {
    stopTimerNoToast();
    showToast("Auction complete", "success");
    saveState();
    return;
  }
  currentBids = []; currentBid = 0; currentTeam = null; secondHighest = 0;
  loadPlayerUI();
  saveState();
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
  showToast(`Skipped set ${currentSet}`, "info");
}

/* ---------------- Team / squads render ---------------- */
function renderTeamInfo() {
  const purseDiv = document.getElementById("team-purses"); const squadsDiv = document.getElementById("team-squads");
  purseDiv.innerHTML = ""; squadsDiv.innerHTML = "";
  Object.keys(purse).forEach(team => {
    const card = document.createElement("div"); card.className = "team-card";
    if (currentTeam === team) { card.classList.add("highlight"); card.classList.add("pulse"); if (teamColorClass[team]) card.classList.add(teamColorClass[team]); }
    const img = document.createElement("img"); img.src = teamLogos[team] || ""; img.onerror = () => { img.style.display = "none"; };
    card.appendChild(img);
    const h = document.createElement("div"); h.innerHTML = `<strong>${team}</strong><div>Purse: <b>${purse[team]}</b> Lakh</div>`;
    card.appendChild(h);
    purseDiv.appendChild(card);

    let table = `<h4>${team}</h4><table class="squad-table"><tr><th>Player</th><th>Role</th><th>Price</th></tr>`;
    (squads[team] || []).forEach(ply => {
      table += `<tr><td>${ply.name}</td><td>${ply.role}</td><td>${ply.price}</td></tr>`;
    });
    table += `</table>`;
    squadsDiv.innerHTML += table;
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
  const feed = document.getElementById("live-feed"); feed.innerHTML = "";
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
}

function setTimerForCurrentPlayer() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const val = Number(document.getElementById("timer-duration-input").value);
  if (!val || val < 5) { showToast("Enter valid timer (>=5s)", "warn"); return; }
  defaultTimer = val; startTimer(defaultTimer); saveState(); showToast(`Timer set to ${defaultTimer}s`, "info");
}

function setBidExtension() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const val = Number(document.getElementById("bid-extend-input").value);
  if (isNaN(val) || val < 0) { showToast("Invalid extend seconds", "warn"); return; }
  bidExtendSeconds = val; saveState(); showToast(`Bid extend set to ${bidExtendSeconds}s`, "info");
}

function setToastDuration() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const val = Number(document.getElementById("toast-duration-input").value);
  if (isNaN(val) || val < 500) { showToast("Invalid duration", "warn"); return; }
  TOAST_DURATION = val; saveState(); showToast("Toast duration updated", "info");
}

function setUndoMax() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  const val = Number(document.getElementById("undo-max-input").value);
  if (isNaN(val) || val < 5) { showToast("Invalid undo max", "warn"); return; }
  UNDO_MAX = Math.min(200, val);
  saveState(); showToast(`Undo max set to ${UNDO_MAX}`, "info");
}

/* ---------------- Compact mode ---------------- */
function toggleCompactMode() { compactMode = !compactMode; applyCompactMode(); saveState(); }
function applyCompactMode() { if (compactMode) document.documentElement.classList.add("compact"); else document.documentElement.classList.remove("compact"); }

/* ---------------- Restart ---------------- */
function restartAuction() {
  if (!currentUser || currentUser.role !== "admin") { showToast("Admin only", "warn"); return; }
  if (!confirm("Restart auction and CLEAR saved data? This will reset purses, squads and progress.")) return;
  localStorage.removeItem("auction_state"); location.reload();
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

/* ---------------- Init ---------------- */
init();
preloadLogos();

/* ---------------- End of file ---------------- */
