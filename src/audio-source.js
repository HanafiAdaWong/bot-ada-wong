const { Ytdl } = require("@distube/ytdl-core");
const ytSearch = require("yt-search");
const { Readable } = require("node:stream");
const fs = require("node:fs");
const { validateAudioUrl } = require("./config");
const { createLicensedAudioResolver } = require("./licensed-audio-provider");
const {
  parsePlaylistUrl,
  getPlaylistMetadata,
  readAudioCatalog,
  resolveCatalogAudio,
  resolvePlaylist
} = require("./playlist-source");

const ytdl = new Ytdl();
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

function resolverFailureReason(value, fallback) {
  if (typeof value !== "string" || !value.trim()) return fallback;
  return value.trim().replace(/\s+/g, " ").slice(0, 180);
}

function formatDuration(seconds) {
  if (!seconds || isNaN(seconds)) return "00:00";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs > 0) {
    return `${hrs.toString().padStart(2, "0")}:${remMins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  }
  return `${remMins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

async function searchYouTubeVideos(query, limit = 10) {
  try {
    const results = await ytdl.search(query, { limit });
    return results.map((video) => ({
      title: video.title,
      url: video.url,
      seconds: video.lengthSeconds || 0,
      timestamp: formatDuration(video.lengthSeconds),
      thumbnail: video.thumbnails?.[1]?.url || video.thumbnails?.[0]?.url || null,
      image: video.thumbnails?.[0]?.url || null
    }));
  } catch (error) {
    console.warn("YouTube fallback search gagal:", error.message);
    return [];
  }
}

/**
 * Ekstraksi video ID dari berbagai format URL YouTube
 */
function extractYouTubeId(urlStr) {
  try {
    const url = new URL(urlStr);
    if (url.hostname === "youtu.be") {
      return url.pathname.slice(1).split("/")[0] || null;
    }
    if (url.hostname.includes("youtube.com")) {
      if (url.pathname.startsWith("/shorts/")) {
        return url.pathname.split("/")[2] || null;
      }
      return url.searchParams.get("v") || null;
    }
  } catch {
    const match = urlStr.match(/(?:youtu\.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
    return (match && match[1].length === 11) ? match[1] : null;
  }
  return null;
}

/**
 * Mengambil metadata lagu dari Deezer API (Super cepat ~100-200ms)
 */
async function searchDeezer(query) {
  try {
    const res = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=1`, {
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json.data?.[0] || null;
  } catch {
    return null;
  }
}

/**
 * Resolves Spotify link (track/album/playlist) via oEmbed & API
 */
async function resolveSpotify(url, requester) {
  try {
    const oembedRes = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(5000)
    });
    if (oembedRes.ok) {
      const data = await oembedRes.json();
      const rawTitle = data.title || "Spotify Track";
      
      const deezerTrack = await searchDeezer(rawTitle);
      const sec = deezerTrack?.duration || 0;
      const title = deezerTrack ? `${deezerTrack.artist?.name} - ${deezerTrack.title}` : rawTitle;
      const thumbnail = data.thumbnail_url || deezerTrack?.album?.cover_big || null;

      return [{
        title,
        query: `${title} official audio`,
        artist: deezerTrack?.artist?.name || "",
        artistId: deezerTrack?.artist?.id || null,
        source: "spotify",
        url,
        duration: sec,
        durationFormatted: formatDuration(sec),
        thumbnail,
        requester
      }];
    }
  } catch (err) {
    console.warn("Spotify oEmbed gagal:", err.message);
  }

  return null;
}

/**
 * Resolves Deezer link (track/album)
 */
async function resolveDeezer(url, requester) {
  const match = url.match(/deezer\.com\/(?:\w{2}\/)?(track|album|playlist)\/(\d+)/i);
  if (!match) return null;
  const type = match[1].toLowerCase();
  const id = match[2];

  try {
    const res = await fetch(`https://api.deezer.com/${type}/${id}`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const data = await res.json();

    if (type === "track") {
      const title = `${data.artist?.name} - ${data.title}`;
      const sec = data.duration || 0;
      return [{
        title,
        query: `${title} official audio`,
        artist: data.artist?.name || "",
        artistId: data.artist?.id || null,
        source: "deezer",
        url: data.link || url,
        duration: sec,
        durationFormatted: formatDuration(sec),
        thumbnail: data.album?.cover_big || data.album?.cover || null,
        requester
      }];
    } else if ((type === "album" || type === "playlist") && data.tracks?.data) {
      return data.tracks.data.slice(0, 500).map((t) => {
        const title = `${t.artist?.name || data.artist?.name || "Unknown"} - ${t.title}`;
        const sec = t.duration || 0;
        return {
          title,
          query: `${title} official audio`,
          artist: t.artist?.name || data.artist?.name || "",
          artistId: t.artist?.id || data.artist?.id || null,
          source: "deezer",
          url: t.link,
          duration: sec,
          durationFormatted: formatDuration(sec),
          thumbnail: t.album?.cover_big || t.album?.cover || data.cover_big || data.picture_big || data.cover || null,
          requester
        };
      });
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Mencari lirik lagu lengkap menggunakan lrclib.net (bebas kuota, akurat & instan)
 */
async function fetchLyrics(trackTitle, artistName = "") {
  try {
    let clean = trackTitle
      .replace(/[\(\[\{].*?[\)\]\}]/g, "")
      .replace(/ft\..*|feat\..*/i, "")
      .trim();

    if (artistName) {
      const url = `https://lrclib.net/api/get?artist_name=${encodeURIComponent(artistName)}&track_name=${encodeURIComponent(clean)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        const json = await res.json();
        if (json.plainLyrics) return { lyrics: json.plainLyrics, title: json.trackName, artist: json.artistName };
      }
    }

    const searchUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(clean)}`;
    const searchRes = await fetch(searchUrl, { signal: AbortSignal.timeout(4000) });
    if (searchRes.ok) {
      const list = await searchRes.json();
      if (Array.isArray(list) && list.length > 0) {
        const item = list.find((i) => i.plainLyrics) || list[0];
        if (item?.plainLyrics) {
          return { lyrics: item.plainLyrics, title: item.trackName, artist: item.artistName };
        }
      }
    }
  } catch (err) {
    console.warn("fetchLyrics error:", err.message);
  }
  return null;
}

/**
 * Fitur pencarian lagu cepat & ringan (anti-lag, batasi hasil & waktu respon)
 */
async function searchTracks(query, requester = null) {
  try {
    let videos = [];
    try {
      const searchResults = await ytSearch(query.trim());
      videos = searchResults?.videos?.slice(0, 10) || [];
    } catch {
      videos = [];
    }
    if (videos.length === 0) {
      videos = await searchYouTubeVideos(query.trim(), 10);
    }
    if (videos.length === 0) return [];

    return videos.map((video) => {
      const sec = video.seconds ?? video.lengthSeconds ?? 0;
      return {
        title: video.title,
        source: "youtube",
        url: video.url,
        duration: sec,
        durationFormatted: video.timestamp || video.duration || formatDuration(sec),
        thumbnail: video.thumbnail || video.image || null,
        requester
      };
    });
  } catch (err) {
    console.warn("searchTracks error:", err.message);
    return [];
  }
}

async function resolveSpotifyPlaylist(url, allowedHosts, requester, playlistConfig) {
  const playlist = await getPlaylistMetadata(url, playlistConfig);
  if (!playlist || playlist.provider !== "spotify") {
    throw new Error("Tidak dapat membaca metadata playlist Spotify.");
  }

  const catalogPath = playlistConfig.audioCatalogPath || "data/audio-catalog.json";
  const catalog = playlistConfig.catalog || (playlistConfig.audioCatalogPath
    ? readAudioCatalog(playlistConfig.audioCatalogPath)
    : { spotify: {} });
  let resolveLicensedAudio = typeof playlistConfig.resolveLicensedAudio === "function"
    ? playlistConfig.resolveLicensedAudio
    : null;
  const resolvedTracks = new Array(playlist.items.length);
  const failedTracks = new Array(playlist.items.length);
  let nextIndex = 0;

  function getLicensedAudioResolver() {
    if (!resolveLicensedAudio && playlistConfig.licensedAudioApiUrl) {
      resolveLicensedAudio = createLicensedAudioResolver({
        apiUrl: playlistConfig.licensedAudioApiUrl,
        apiToken: playlistConfig.licensedAudioApiToken,
        allowedHosts,
        fetchImpl: playlistConfig.fetchImpl
      });
    }
    return resolveLicensedAudio;
  }

  async function resolveTrack(index) {
    const item = playlist.items[index];
    const catalogEntry = catalog.spotify?.[item.id];
    if (catalogEntry) {
      try {
        const rights = catalogEntry.rights;
        if (
          rights?.authorizedForDiscord !== true ||
          typeof rights.licenseName !== "string" ||
          !rights.licenseName.trim() ||
          typeof rights.licenseUrl !== "string" ||
          !rights.licenseUrl.trim()
        ) {
          throw new Error("Katalog track harus menyatakan hak Discord dan informasi lisensi.");
        }

        const licenseUrl = new URL(rights.licenseUrl);
        if (licenseUrl.protocol !== "https:" || licenseUrl.username || licenseUrl.password) {
          throw new Error("URL lisensi di katalog harus HTTPS dan valid.");
        }

        const audio = resolveCatalogAudio(catalogEntry, {
          allowedHosts,
          catalogPath,
          dataDir: playlistConfig.dataDir || "data",
          trackId: item.id
        });
        const duration = Number.isFinite(catalogEntry.durationSeconds) && catalogEntry.durationSeconds > 0
          ? Math.floor(catalogEntry.durationSeconds)
          : item.duration;
        resolvedTracks[index] = {
          ...audio,
          title: item.title,
          artist: item.artist,
          duration,
          durationFormatted: duration ? formatDuration(duration) : "00:00",
          thumbnail: item.thumbnail,
          license: rights.licenseName.trim(),
          licenseUrl: licenseUrl.toString(),
          attribution: typeof rights.attribution === "string" ? rights.attribution.trim().slice(0, 300) : "",
          requester
        };
        return;
      } catch (error) {
        failedTracks[index] = {
          playlistIndex: index,
          title: item.title,
          reason: resolverFailureReason(error.message, "Entri katalog audio tidak valid.")
        };
        return;
      }
    }

    const resolver = getLicensedAudioResolver();
    if (!resolver) {
      failedTracks[index] = {
        playlistIndex: index,
        title: item.title,
        reason: "Audio belum dipetakan di data/audio-catalog.json dan LICENSED_AUDIO_API_URL belum dikonfigurasi."
      };
      return;
    }

    const request = {
      ...item,
      playlistIndex: index
    };
    try {
      const result = await resolver(request);
      if (!result || result.status === "not_found") {
        failedTracks[index] = {
          playlistIndex: index,
          title: item.title,
          reason: resolverFailureReason(result?.reason, "Provider tidak menemukan track yang cocok.")
        };
        return;
      }

      const audio = result.audio;
      const rights = result.rights;
      if (
        result.status !== "matched" ||
        result.spotifyTrackId !== item.id ||
        typeof audio?.streamUrl !== "string" ||
        typeof audio.title !== "string" ||
        !audio.title.trim() ||
        typeof audio.artist !== "string" ||
        !audio.artist.trim() ||
        rights?.authorizedForDiscord !== true ||
        typeof rights.licenseName !== "string" ||
        !rights.licenseName.trim() ||
        typeof rights.licenseUrl !== "string" ||
        !rights.licenseUrl.trim()
      ) {
        failedTracks[index] = {
          playlistIndex: index,
          title: item.title,
          reason: "Respons provider tidak memenuhi kontrak kecocokan, stream, atau hak Discord."
        };
        return;
      }

      const licenseUrl = new URL(rights.licenseUrl);
      if (licenseUrl.protocol !== "https:" || licenseUrl.username || licenseUrl.password) {
        failedTracks[index] = {
          playlistIndex: index,
          title: item.title,
          reason: "URL lisensi dari provider tidak valid."
        };
        return;
      }
      const streamUrl = validateAudioUrl(audio.streamUrl, allowedHosts).toString();
      const duration = Number.isFinite(audio.durationSeconds) && audio.durationSeconds > 0
        ? Math.floor(audio.durationSeconds)
        : item.duration;
      resolvedTracks[index] = {
        title: item.title,
        artist: item.artist,
        source: "direct",
        url: streamUrl,
        duration,
        durationFormatted: duration ? formatDuration(duration) : "00:00",
        thumbnail: item.thumbnail,
        license: rights.licenseName.trim(),
        licenseUrl: licenseUrl.toString(),
        attribution: typeof rights.attribution === "string" ? rights.attribution.trim().slice(0, 300) : "",
        requester
      };
    } catch (error) {
      failedTracks[index] = {
        playlistIndex: index,
        title: item.title,
        reason: resolverFailureReason(error.message, "Resolver gagal.")
      };
      console.warn(`Resolver audio playlist gagal untuk "${item.title}":`, error.message);
    }
  }

  const workerCount = Math.min(5, playlist.items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < playlist.items.length) {
      const index = nextIndex;
      nextIndex += 1;
      await resolveTrack(index);
    }
  }));

  const tracks = resolvedTracks.filter(Boolean);
  const failed = failedTracks.filter(Boolean);
  if (tracks.length === 0) {
    const failureDetails = failed.slice(0, 3)
      .map((failure) => `${failure.playlistIndex + 1}. ${failure.title}: ${failure.reason}`)
      .join(" | ");
    const remaining = failed.length > 3 ? ` (+${failed.length - 3} lainnya)` : "";
    throw new Error(
        `Tidak ada stream audio berizin yang valid untuk ${playlist.items.length} track playlist Spotify.` +
      (failureDetails ? ` Track dilewati: ${failureDetails}${remaining}` : "")
    );
  }

  const playlistInfo = {
    provider: "spotify",
    total: playlist.total,
    processed: playlist.processed,
    unmatched: failed.length,
    failedTracks: failed,
    truncated: playlist.total > playlist.processed
  };
  return tracks.map((track) => ({ ...track, playlistInfo }));
}

async function resolveSpotifyCollection(url, requester) {
  const match = url.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(playlist|album)\/([A-Za-z0-9]+)/i)
    || url.match(/^spotify:(playlist|album):([A-Za-z0-9]+)/i);
  if (!match) return null;

  const type = match[1].toLowerCase();
  const id = match[2];

  try {
    const res = await fetch(`https://open.spotify.com/embed/${type}/${id}`, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return null;
    const html = await res.text();
    const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/);
    if (!nextDataMatch) return null;

    const data = JSON.parse(nextDataMatch[1]);
    const entity = data?.props?.pageProps?.state?.data?.entity;
    const trackList = entity?.trackList;
    if (!Array.isArray(trackList) || trackList.length === 0) return null;

    const coverUrl = entity?.coverArt?.sources?.[0]?.url || null;
    return trackList.slice(0, 500).map((t) => {
      const artist = t.subtitle || "";
      const title = artist ? `${artist} - ${t.title}` : t.title;
      const sec = Math.floor((t.duration || 0) / 1000);
      return {
        title,
        query: `${t.title} ${artist} official audio`.trim(),
        artist,
        source: "spotify",
        url,
        duration: sec,
        durationFormatted: sec > 0 ? formatDuration(sec) : "00:00",
        thumbnail: coverUrl,
        requester
      };
    });
  } catch (err) {
    console.warn("resolveSpotifyCollection error:", err.message);
    return null;
  }
}

/**
 * Resolve query/URL into track objects
 */
async function resolveTracks(query, allowedHosts = [], requester = null, playlistConfig = {}) {
  const trimmed = query.trim();

  // 0. Cek YouTube Playlist (list=...)
  let ytListId = null;
  try {
    const parsed = new URL(trimmed);
    if (["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(parsed.hostname)) {
      ytListId = parsed.searchParams.get("list");
    }
  } catch {}

  if (ytListId) {
    try {
      const listResult = await ytSearch({ listId: ytListId });
      if (listResult?.videos?.length > 0) {
        return listResult.videos.slice(0, 500).map((v) => {
          const sec = v.duration?.seconds || 0;
          return {
            title: v.title,
            source: "youtube",
            url: `https://www.youtube.com/watch?v=${v.videoId}`,
            duration: sec,
            durationFormatted: v.duration?.timestamp || formatDuration(sec),
            thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
            requester
          };
        });
      }
    } catch (err) {
      console.warn("YouTube playlist yt-search error:", err.message);
    }

    try {
      const https = require("node:https");
      const html = await new Promise((resolve, reject) => {
        const req = https.get(
          `https://www.youtube.com/playlist?list=${ytListId}`,
          {
            maxHeaderSize: 1048576,
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              "Accept-Language": "en-US,en;q=0.9"
            },
            timeout: 8000
          },
          (res) => {
            if (res.statusCode && res.statusCode >= 400) {
              res.resume();
              return reject(new Error(`HTTP ${res.statusCode}`));
            }
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => { body += chunk; });
            res.on("end", () => resolve(body));
          }
        );
        req.on("error", reject);
        req.on("timeout", () => { req.destroy(); reject(new Error("Timeout")); });
      });

      if (html) {
        const marker = "var ytInitialData = ";
        const startIdx = html.indexOf(marker);
        if (startIdx !== -1) {
          const jsonStart = startIdx + marker.length;
          const endIdx = html.indexOf(";</script>", jsonStart);
          if (endIdx !== -1) {
            const data = JSON.parse(html.slice(jsonStart, endIdx));
          const videos = [];
          const walk = (o) => {
            if (!o || typeof o !== "object" || videos.length >= 500) return;
            if (o.playlistVideoRenderer?.videoId) {
              videos.push(o.playlistVideoRenderer);
              return;
            }
            for (const v of Object.values(o)) walk(v);
          };
          walk(data);
          if (videos.length > 0) {
            return videos.map((v) => {
              const sec = Number(v.lengthSeconds) || 0;
              const title = v.title?.runs?.[0]?.text || v.title?.simpleText || "YouTube Video";
              return {
                title,
                source: "youtube",
                url: `https://www.youtube.com/watch?v=${v.videoId}`,
                duration: sec,
                durationFormatted: v.lengthText?.simpleText || formatDuration(sec),
                thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
                requester
              };
            });
          }
          }
        }
      }
    } catch (err) {
      console.warn("YouTube playlist fetch ytInitialData error:", err.message);
    }

    try {
      const pl = await ytdl.getPlaylist(`https://www.youtube.com/playlist?list=${ytListId}`);
      if (pl?.items?.length > 0) {
        return pl.items.slice(0, 500).map((v) => {
          const sec = v.duration || 0;
          return {
            title: v.title || "YouTube Video",
            source: "youtube",
            url: v.url || `https://www.youtube.com/watch?v=${v.id}`,
            duration: sec,
            durationFormatted: formatDuration(sec),
            thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
            requester
          };
        });
      }
    } catch (err) {
      console.warn("YouTube playlist ytdl.getPlaylist error:", err.message);
    }

    throw new Error("Gagal memuat playlist YouTube. Pastikan playlist bersifat Publik atau Tidak Tercantum (Unlisted), bukan Private.");
  }

  // 0.5. Cek Spotify Playlist / Album
  const spCollection = await resolveSpotifyCollection(trimmed, requester);
  if (spCollection && spCollection.length > 0) {
    return spCollection;
  }

  // 1. Cek YouTube URL (watch, youtu.be, shorts)
  const ytVideoId = extractYouTubeId(trimmed);
  if (ytVideoId) {
    try {
      const videoInfo = await ytSearch({ videoId: ytVideoId });
      if (videoInfo && videoInfo.title) {
        const sec = videoInfo.seconds || 0;
        return [{
          title: videoInfo.title,
          source: "youtube",
          url: `https://www.youtube.com/watch?v=${ytVideoId}`,
          duration: sec,
          durationFormatted: videoInfo.timestamp || formatDuration(sec),
          thumbnail: videoInfo.thumbnail || videoInfo.image || `https://i.ytimg.com/vi/${ytVideoId}/hqdefault.jpg`,
          requester
        }];
      }
    } catch (e) {
      console.warn("Resolving yt videoId error:", e.message);
    }
    return [{
      title: "YouTube Audio",
      source: "youtube",
      url: `https://www.youtube.com/watch?v=${ytVideoId}`,
      duration: 0,
      durationFormatted: "00:00",
      thumbnail: `https://i.ytimg.com/vi/${ytVideoId}/hqdefault.jpg`,
      requester
    }];
  }

  // 2. Cek Spotify link
  if (trimmed.includes("spotify.com") || trimmed.startsWith("spotify:")) {
    const spResult = await resolveSpotify(trimmed, requester);
    if (spResult && spResult.length > 0) return spResult;
  }

  // 3. Cek Deezer link
  if (trimmed.includes("deezer.com")) {
    const dzResult = await resolveDeezer(trimmed, requester);
    if (dzResult && dzResult.length > 0) return dzResult;
  }

  // 4. Cek SoundCloud URL
  if (trimmed.includes("soundcloud.com")) {
    try {
      const play = require("play-dl");
      const scType = await play.so_validate(trimmed);
      if (scType === "track") {
        const scInfo = await play.soundcloud(trimmed);
        const sec = scInfo.durationInSec || 0;
        return [{
          title: scInfo.name || "SoundCloud Track",
          source: "soundcloud",
          url: scInfo.url,
          duration: sec,
          durationFormatted: formatDuration(sec),
          thumbnail: scInfo.thumbnail || null,
          requester
        }];
      } else if (scType === "playlist") {
        const scPlaylist = await play.soundcloud(trimmed);
        const scTracks = await scPlaylist.all_tracks();
        if (Array.isArray(scTracks) && scTracks.length > 0) {
          return scTracks.slice(0, 500).map((scInfo) => {
            const sec = scInfo.durationInSec || 0;
            return {
              title: scInfo.name || "SoundCloud Track",
              source: "soundcloud",
              url: scInfo.url,
              duration: sec,
              durationFormatted: formatDuration(sec),
              thumbnail: scInfo.thumbnail || null,
              requester
            };
          });
        }
      }
    } catch (err) {
      console.warn("SoundCloud resolving error:", err.message);
    }
  }

  // 5. Direct audio URL
  if (/^https?:\/\//i.test(trimmed)) {
    const validUrl = validateAudioUrl(trimmed, allowedHosts).toString();
    const parsed = new URL(validUrl);
    const filename = parsed.pathname.split("/").filter(Boolean).pop() || parsed.hostname;
    return [{
      title: decodeURIComponent(filename).slice(0, 200),
      source: "direct",
      url: validUrl,
      duration: 0,
      durationFormatted: "Live Stream",
      thumbnail: null,
      requester
    }];
  }

  // 6. Pencarian default berupa kata kunci/judul lagu via Deezer Metadata (cepat):
  const deezerInfo = await searchDeezer(trimmed);
  if (deezerInfo) {
    const title = `${deezerInfo.artist?.name} - ${deezerInfo.title}`;
    const sec = deezerInfo.duration || 0;
    return [{
      title,
      query: `${title} official audio`,
      artist: deezerInfo.artist?.name || "",
      artistId: deezerInfo.artist?.id || null,
      source: "deezer_search",
      url: deezerInfo.link || `https://www.deezer.com/track/${deezerInfo.id}`,
      duration: sec,
      durationFormatted: formatDuration(sec),
      thumbnail: deezerInfo.album?.cover_big || deezerInfo.album?.cover || null,
      requester
    }];
  }

  // Fallback YouTube Search
  let searchResults = [];
  try {
    const ytResults = await ytSearch(trimmed);
    searchResults = ytResults?.videos?.slice(0, 10) || [];
  } catch {
    searchResults = [];
  }
  if (searchResults.length === 0) {
    searchResults = await searchYouTubeVideos(trimmed, 10);
  }
  if (searchResults.length > 0) {
    const video = searchResults[0];
    const sec = video.seconds ?? video.lengthSeconds ?? 0;
    return [{
      title: video.title || trimmed,
      source: "youtube",
      url: video.url,
      duration: sec,
      durationFormatted: video.timestamp || video.duration || formatDuration(sec),
      thumbnail: video.thumbnail || video.image || null,
      requester
    }];
  }

  throw new Error(`Tidak dapat menemukan lagu untuk: "${query}".`);
}

/**
 * Autoplay Cerdas Berbasis Deezer & Spotify Radio (Super Cepat ~0.5 detik & Satu Genre):
 * Menggunakan Deezer Artist Radio / Smart Recommendations yang berganti instan dan variatif
 */
async function getAutoplayRecommendation(lastTrack, playedUrls = new Set()) {
  if (!lastTrack || !lastTrack.title) return null;

  // 1. Ekstrak artist ID atau cari artisnya di Deezer secara instan
  try {
    let artistId = lastTrack.artistId;
    if (!artistId) {
      let cleanArtistName = lastTrack.artist;
      if (!cleanArtistName) {
        const clean = lastTrack.title.replace(/[\(\[\{].*?[\)\]\}]/g, "").trim();
        cleanArtistName = clean.includes("-") ? clean.split("-")[0].trim() : clean.split(" ").slice(0, 2).join(" ");
      }

      const dzSearch = await searchDeezer(cleanArtistName);
      artistId = dzSearch?.artist?.id;
    }

    if (artistId) {
      // Ambil daftar radio artis Deezer (berisi lagu-lagu se-genre dari berbagai artis mirip)
      const radioRes = await fetch(`https://api.deezer.com/artist/${artistId}/radio?limit=25`, {
        signal: AbortSignal.timeout(3500)
      });

      if (radioRes.ok) {
        const radioJson = await radioRes.json();
        const candidateTracks = radioJson.data || [];

        // Acak urutan rekomendasi agar variatif
        const shuffled = candidateTracks.sort(() => Math.random() - 0.5);

        for (const t of shuffled) {
          const fullTitle = `${t.artist?.name} - ${t.title}`;
          const lower = fullTitle.toLowerCase();
          const cleanLast = lastTrack.title.toLowerCase().replace(/[\(\[\{].*?[\)\]\}]/g, "").trim();

          if (
            playedUrls.has(lower) ||
            playedUrls.has(t.link || "") ||
            lower.includes(cleanLast) ||
            cleanLast.includes(t.title.toLowerCase()) ||
            t.duration < 30 ||
            t.duration > 720
          ) {
            continue;
          }

          const sec = t.duration || 0;
          return {
            title: fullTitle,
            query: `${fullTitle} official audio`,
            artist: t.artist?.name || "",
            artistId: t.artist?.id || null,
            source: "deezer_search",
            url: t.link || `https://www.deezer.com/track/${t.id}`,
            duration: sec,
            durationFormatted: formatDuration(sec),
            thumbnail: t.album?.cover_big || t.album?.cover || null,
            requester: "Autoplay 📻"
          };
        }
      }
    }
  } catch (err) {
    console.warn("Deezer Autoplay error:", err.message);
  }

  // 2. Fallback instan via YouTube getRelated jika track URL tersedia
  if (lastTrack.actualYtUrl || (lastTrack.url && (lastTrack.url.includes("youtube") || lastTrack.url.includes("youtu.be")))) {
    try {
      const targetUrl = lastTrack.actualYtUrl || lastTrack.url;
      const related = await ytdl.getRelated(targetUrl);
      if (Array.isArray(related) && related.length > 0) {
        const valid = related.filter((v) => {
          if (!v || !v.title || !v.url) return false;
          const lower = v.title.toLowerCase();
          return !playedUrls.has(v.url) && !playedUrls.has(lower) && v.lengthSeconds > 30 && v.lengthSeconds <= 720;
        });

        if (valid.length > 0) {
          const chosen = valid[Math.floor(Math.random() * Math.min(valid.length, 5))];
          const sec = chosen.lengthSeconds || 0;
          return {
            title: chosen.title,
            source: "youtube",
            url: chosen.url,
            duration: sec,
            durationFormatted: formatDuration(sec),
            thumbnail: chosen.thumbnails?.[1]?.url || chosen.thumbnails?.[0]?.url || null,
            requester: "Autoplay 📻"
          };
        }
      }
    } catch {
      // ignore
    }
  }

  return null;
}

/**
 * Membuka readable audio stream
 */
async function openAudioStream(track, allowedHosts = []) {
  if (track.source === "local") {
    return { stream: fs.createReadStream(track.filePath), type: "arbitrary" };
  }

  if ((track.source === "spotify" || track.source === "deezer" || track.source === "deezer_search") && track.query) {
    let ytVideo = null;
    try {
      const searchResults = await ytSearch(track.query);
      ytVideo = searchResults?.videos?.[0] || null;
    } catch {
      ytVideo = null;
    }
    if (!ytVideo) {
      const fallbackResults = await searchYouTubeVideos(track.query, 5);
      const first = fallbackResults[0];
      if (first) {
        ytVideo = {
          url: first.url,
          thumbnail: first.thumbnail,
          image: first.image,
          seconds: first.seconds,
          timestamp: first.timestamp
        };
      }
    }
    if (!ytVideo) {
      throw new Error(`Tidak dapat menemukan stream audio untuk "${track.title}".`);
    }
    track.actualYtUrl = ytVideo.url;
    if (!track.thumbnail) track.thumbnail = ytVideo.thumbnail || ytVideo.image;
    if (!track.duration || track.duration === 0) {
      track.duration = ytVideo.seconds || 0;
      track.durationFormatted = ytVideo.timestamp || formatDuration(ytVideo.seconds);
    }
    const stream = await ytdl.download(ytVideo.url, {
      filter: { hasAudio: true, hasVideo: false },
      quality: "highestaudio"
    });
    return { stream, type: "arbitrary" };
  }

  if (track.source === "youtube") {
    track.actualYtUrl = track.url;
    const stream = await ytdl.download(track.url, {
      filter: { hasAudio: true, hasVideo: false },
      quality: "highestaudio"
    });
    return { stream, type: "arbitrary" };
  }

  if (track.source === "soundcloud") {
    const play = require("play-dl");
    const streamInfo = await play.stream(track.url);
    return { stream: streamInfo.stream, type: streamInfo.type };
  }

  let url = validateAudioUrl(track.url, allowedHosts).toString();
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("Audio source request timed out.")), 15_000);
    let response;
    try {
      response = await fetch(url, {
        redirect: "manual",
        headers: { Accept: "audio/*, application/octet-stream;q=0.9" },
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || redirects === MAX_REDIRECTS) {
        throw new Error("Sumber audio memiliki terlalu banyak redirect.");
      }
      url = validateAudioUrl(new URL(location, url).toString(), allowedHosts).toString();
      continue;
    }

    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`Sumber audio HTTP ${response.status}.`);
    }

    return {
      stream: Readable.fromWeb(response.body),
      type: "arbitrary"
    };
  }

  throw new Error("Tidak dapat membuka stream audio.");
}

module.exports = {
  openAudioStream,
  resolveTracks,
  formatDuration,
  getAutoplayRecommendation,
  fetchLyrics,
  searchTracks
};
