const fs = require("node:fs");
const path = require("node:path");
const { validateAudioUrl } = require("./config");

const MAX_PLAYLIST_ITEMS = 100;

function parsePlaylistUrl(value) {
  if (value.startsWith("spotify:playlist:")) {
    const id = value.slice("spotify:playlist:".length);
    if (/^[A-Za-z0-9]{10,64}$/.test(id)) return { provider: "spotify", id };
    throw new Error("ID playlist Spotify tidak valid.");
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;

  if (url.hostname === "open.spotify.com") {
    const segments = url.pathname.split("/").filter(Boolean);
    const playlistIndex = segments.indexOf("playlist");
    if (playlistIndex === -1) return null;
    const id = segments[playlistIndex + 1];
    if (!id || !/^[A-Za-z0-9]{10,64}$/.test(id)) {
      throw new Error("ID playlist Spotify tidak valid.");
    }
    return { provider: "spotify", id };
  }

  if (["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(url.hostname)) {
    const id = url.searchParams.get("list");
    if (!id) return null;
    if (!/^[A-Za-z0-9_-]{10,100}$/.test(id)) {
      throw new Error("ID playlist YouTube tidak valid.");
    }
    return { provider: "youtube", id };
  }

  return null;
}

function readAudioCatalog(filePath) {
  if (!fs.existsSync(filePath)) {
    const examplePath = path.join(__dirname, "..", "audio-catalog.example.json");
    try {
      fs.copyFileSync(examplePath, filePath);
    } catch (error) {
      throw new Error(`Tidak dapat membuat katalog audio di ${filePath}: ${error.message}`);
    }
  }

  let catalog;
  try {
    catalog = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Katalog audio ${filePath} bukan JSON yang valid: ${error.message}`);
  }

  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
    throw new Error("Katalog audio harus berupa objek JSON.");
  }

  for (const provider of ["spotify", "youtube"]) {
    if (!catalog[provider]) catalog[provider] = {};
    if (typeof catalog[provider] !== "object" || Array.isArray(catalog[provider])) {
      throw new Error(`Bagian "${provider}" pada katalog audio harus berupa objek.`);
    }
  }
  return catalog;
}

async function fetchJson(fetchImpl, url, options, label) {
  const response = await fetchImpl(url, {
    ...options,
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${label} gagal (HTTP ${response.status}).`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`${label} mengembalikan respons JSON yang tidak valid: ${error.message}`);
  }
}

async function getSpotifyAccessToken({ spotifyClientId, spotifyClientSecret, fetchImpl }) {
  if (!spotifyClientId || !spotifyClientSecret) {
    throw new Error("Tambahkan SPOTIFY_CLIENT_ID dan SPOTIFY_CLIENT_SECRET ke .env.");
  }

  const credentials = Buffer.from(`${spotifyClientId}:${spotifyClientSecret}`).toString("base64");
  const tokenData = await fetchJson(
    fetchImpl,
    "https://accounts.spotify.com/api/token",
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: "grant_type=client_credentials"
    },
    "Autentikasi Spotify"
  );
  if (!tokenData.access_token) {
    throw new Error("Spotify tidak memberikan access token.");
  }
  return tokenData.access_token;
}

async function getSpotifyPlaylistItems(id, options) {
  const token = await getSpotifyAccessToken(options);
  const items = [];
  let total = 0;
  let offset = 0;
  let processed = 0;

  while (processed < MAX_PLAYLIST_ITEMS) {
    const url = new URL(`https://api.spotify.com/v1/playlists/${encodeURIComponent(id)}/items`);
    url.searchParams.set("limit", String(Math.min(50, MAX_PLAYLIST_ITEMS - processed)));
    url.searchParams.set("offset", String(offset));
    const data = await fetchJson(
      options.fetchImpl,
      url,
      { headers: { Authorization: `Bearer ${token}` } },
      "Mengambil track Spotify"
    );
    total = data.total || 0;
    const page = Array.isArray(data.items) ? data.items : [];
    for (const item of page) {
      processed += 1;
      const track = item?.item || item?.track;
      if (!item?.is_local && track?.type !== "episode" && track?.id && track.name) {
        const artists = (track.artists || []).map((artist) => artist.name).filter(Boolean);
        items.push({
          id: track.id,
          title: track.name,
          artists,
          artist: artists.join(", "),
          duration: Math.floor((track.duration_ms || 0) / 1000),
          spotifyUrl: track.external_urls?.spotify || `https://open.spotify.com/track/${track.id}`,
          thumbnail: track.album?.images?.[0]?.url || null
        });
      }
      if (processed >= MAX_PLAYLIST_ITEMS) break;
    }
    if (!page.length || offset + page.length >= total || processed >= MAX_PLAYLIST_ITEMS) break;
    offset += page.length;
  }

  return { items, total, processed };
}

async function getYouTubePlaylistItems(id, options) {
  if (!options.youtubeApiKey) {
    throw new Error("Tambahkan YOUTUBE_API_KEY ke .env untuk membaca playlist YouTube.");
  }

  const items = [];
  let total = 0;
  let processed = 0;
  let pageToken = "";
  while (processed < MAX_PLAYLIST_ITEMS && (processed === 0 || pageToken)) {
    const url = new URL("https://youtube.googleapis.com/youtube/v3/playlistItems");
    url.searchParams.set("part", "snippet,contentDetails");
    url.searchParams.set("playlistId", id);
    url.searchParams.set("maxResults", String(Math.min(50, MAX_PLAYLIST_ITEMS - processed)));
    url.searchParams.set("key", options.youtubeApiKey);
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    const data = await fetchJson(options.fetchImpl, url, {}, "Mengambil playlist YouTube");
    total = data.pageInfo?.totalResults || total;
    for (const item of data.items || []) {
      processed += 1;
      const videoId = item.contentDetails?.videoId || item.snippet?.resourceId?.videoId;
      const title = item.snippet?.title;
      if (videoId && title && title !== "Deleted video" && title !== "Private video") {
        items.push({
          id: videoId,
          title,
          artist: item.snippet?.videoOwnerChannelTitle || "",
          duration: 0,
          thumbnail: item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.default?.url || null
        });
      }
      if (processed >= MAX_PLAYLIST_ITEMS) break;
    }

    pageToken = processed < MAX_PLAYLIST_ITEMS ? (data.nextPageToken || "") : "";
  }

  return { items, total, processed };
}

async function getPlaylistMetadata(value, options = {}) {
  const playlistUrl = parsePlaylistUrl(value);
  if (!playlistUrl) return null;

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const providerOptions = { ...options, fetchImpl };
  const playlist = playlistUrl.provider === "spotify"
    ? await getSpotifyPlaylistItems(playlistUrl.id, providerOptions)
    : await getYouTubePlaylistItems(playlistUrl.id, providerOptions);

  if (playlist.items.length === 0) {
    throw new Error("Playlist tidak memiliki track yang dapat diimpor.");
  }

  return { ...playlist, provider: playlistUrl.provider };
}

function mapPlaylistItems(provider, playlist, catalog, allowedHosts, requester, catalogPath) {
  const tracks = [];
  let unmatched = 0;
  for (const item of playlist.items) {
    const audioSource = catalog[provider][item.id];
    if (!audioSource) {
      unmatched += 1;
      continue;
    }
    const source = resolveCatalogAudio(audioSource, {
      allowedHosts,
      catalogPath,
      dataDir: path.dirname(catalogPath),
      trackId: item.id
    });
    tracks.push({
      title: item.title,
      artist: item.artist,
      ...source,
      duration: item.duration,
      durationFormatted: item.duration ? formatDuration(item.duration) : "00:00",
      thumbnail: item.thumbnail,
      requester,
      catalogTrack: true,
      playlistInfo: {
        provider,
        total: playlist.total,
        processed: playlist.processed ?? playlist.items.length,
        unmatched,
        truncated: playlist.total > (playlist.processed ?? playlist.items.length)
      }
    });
  }

  if (tracks.length === 0) {
    throw new Error(`Tidak ada track playlist yang cocok dengan URL audio di ${catalogPath}.`);
  }

  const playlistInfo = {
    provider,
    total: playlist.total,
    processed: playlist.processed ?? playlist.items.length,
    unmatched,
    truncated: playlist.total > (playlist.processed ?? playlist.items.length)
  };
  for (const track of tracks) track.playlistInfo = playlistInfo;
  return tracks;
}

function resolveCatalogAudio(audioSource, options) {
  if (typeof audioSource === "string") {
    if (options.allowedHosts.length === 0) {
      throw new Error("Atur ALLOWED_AUDIO_HOSTS untuk memakai URL stream di katalog playlist.");
    }
    return {
      source: "direct",
      url: validateAudioUrl(audioSource, options.allowedHosts).toString()
    };
  }

  if (!audioSource || typeof audioSource !== "object" || Array.isArray(audioSource)) {
    throw new Error(`Sumber audio untuk track ${options.trackId} di ${options.catalogPath} tidak valid.`);
  }

  if (typeof audioSource.url === "string") {
    if (options.allowedHosts.length === 0) {
      throw new Error("Atur ALLOWED_AUDIO_HOSTS untuk memakai URL stream di katalog playlist.");
    }
    return {
      source: "direct",
      url: validateAudioUrl(audioSource.url, options.allowedHosts).toString()
    };
  }

  if (typeof audioSource.file === "string" && audioSource.file.trim()) {
    return {
      source: "local",
      filePath: resolveLocalAudioFile(audioSource.file, options)
    };
  }

  throw new Error(`Sumber audio untuk track ${options.trackId} di ${options.catalogPath} harus berisi "file" atau "url".`);
}

function resolveLocalAudioFile(fileName, options) {
  const audioDirectory = path.resolve(options.dataDir, "audio");
  fs.mkdirSync(audioDirectory, { recursive: true });

  const candidatePath = path.resolve(audioDirectory, fileName);
  const relativePath = path.relative(audioDirectory, candidatePath);
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new Error(`File audio track ${options.trackId} harus berada di folder DATA_DIR/audio.`);
  }

  let realDirectory;
  let realFile;
  try {
    realDirectory = fs.realpathSync(audioDirectory);
    realFile = fs.realpathSync(candidatePath);
  } catch {
    throw new Error(`File audio untuk track ${options.trackId} tidak ditemukan di DATA_DIR/audio.`);
  }

  const realRelativePath = path.relative(realDirectory, realFile);
  if (!realRelativePath || realRelativePath === ".." ||
      realRelativePath.startsWith(`..${path.sep}`) || path.isAbsolute(realRelativePath)) {
    throw new Error(`File audio track ${options.trackId} harus berada di folder DATA_DIR/audio.`);
  }
  if (!fs.statSync(realFile).isFile()) {
    throw new Error(`Sumber audio track ${options.trackId} bukan file.`);
  }
  return realFile;
}

function formatDuration(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

async function resolvePlaylist(value, options) {
  const playlistUrl = parsePlaylistUrl(value);
  if (!playlistUrl) return null;
  if (playlistUrl.provider === "spotify") {
    throw new Error("Playlist Spotify harus diproses lewat resolver audio berizin di audio-source.js.");
  }

  const playlist = await getPlaylistMetadata(value, options);

  return mapPlaylistItems(
    playlist.provider,
    playlist,
    options.catalog,
    options.allowedHosts,
    options.requester,
    options.catalogPath
  );
}

module.exports = {
  parsePlaylistUrl,
  getPlaylistMetadata,
  readAudioCatalog,
  resolvePlaylist
};
