const fs = require("node:fs");
const path = require("node:path");

const STATS_FILE = path.join(__dirname, "..", "data", "stats.json");

function loadStats() {
  try {
    if (fs.existsSync(STATS_FILE)) {
      const raw = fs.readFileSync(STATS_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.users) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn("Failed to load stats.json:", err.message);
  }
  return { users: {} };
}

let statsCache = loadStats();
let saveTimer = null;

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const dir = path.dirname(STATS_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(STATS_FILE, JSON.stringify(statsCache, null, 2), "utf8");
    } catch (err) {
      console.warn("Failed to save stats.json:", err.message);
    }
  }, 2000);
}

function ensureUser(userId) {
  if (!statsCache.users[userId]) {
    statsCache.users[userId] = { servers: {}, friends: {}, tracks: {} };
  }
  return statsCache.users[userId];
}

function recordListening({ guildId, guildName, trackTitle, durationSeconds, members }) {
  if (!durationSeconds || durationSeconds <= 0 || !Array.isArray(members) || members.length === 0) return;
  const sec = Math.floor(durationSeconds);
  const trackKey = (trackTitle || "Unknown Track").trim().toLowerCase();

  for (const member of members) {
    const u = ensureUser(member.id);

    if (guildId) {
      if (!u.servers[guildId]) u.servers[guildId] = { name: guildName || "Unknown Server", seconds: 0 };
      u.servers[guildId].name = guildName || u.servers[guildId].name;
      u.servers[guildId].seconds += sec;
    }

    if (trackTitle) {
      if (!u.tracks[trackKey]) u.tracks[trackKey] = { title: trackTitle, seconds: 0 };
      u.tracks[trackKey].seconds += sec;
    }

    for (const other of members) {
      if (other.id === member.id) continue;
      if (!u.friends[other.id]) u.friends[other.id] = { name: other.username, seconds: 0 };
      u.friends[other.id].name = other.username || u.friends[other.id].name;
      u.friends[other.id].seconds += sec;
    }
  }

  scheduleSave();
}

function getUserProfile(userId) {
  const u = statsCache.users[userId];
  if (!u) {
    return { topServers: [], topFriends: [], topTracks: [] };
  }
  const sortDesc = (obj) => Object.values(obj || {}).sort((a, b) => b.seconds - a.seconds);
  return {
    topServers: sortDesc(u.servers).slice(0, 3),
    topFriends: sortDesc(u.friends).slice(0, 3),
    topTracks: sortDesc(u.tracks).slice(0, 10)
  };
}

function formatStatDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds || 0));
  const weeks = Math.floor(s / (7 * 86400));
  const days = Math.floor((s % (7 * 86400)) / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;

  if (weeks > 0) return `${weeks}w ${days}d`;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

module.exports = { recordListening, getUserProfile, formatStatDuration };
