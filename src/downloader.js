const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");
const { Ytdl } = require("@distube/ytdl-core");
const ytSearch = require("yt-search");
const { resolveTracks } = require("./audio-source");

const ytdl = new Ytdl();
const MAX_DISCORD_BYTES = 24 * 1024 * 1024; // 24 MB

function sanitizeFilename(name) {
  return (name || "media").replace(/[<>:"/\\|?*\x00-\x1f]/g, "").trim().slice(0, 80) || "media";
}

async function downloadToFile(url, outPath) {
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    signal: AbortSignal.timeout(45000)
  });
  if (!res.ok) throw new Error(`Gagal mengunduh file (HTTP ${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_DISCORD_BYTES) {
    throw new Error(`Ukuran file terlalu besar (${(buf.length / 1024 / 1024).toFixed(1)} MB). Batas upload Discord adalah 25 MB.`);
  }
  fs.writeFileSync(outPath, buf);
  return outPath;
}

async function convertStreamToMp3(inputStream, outPath) {
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegPath, [
      "-i", "pipe:0",
      "-vn",
      "-acodec", "libmp3lame",
      "-b:a", "192k",
      "-y",
      outPath
    ], { stdio: ["pipe", "ignore", "pipe"] });

    let errLog = "";
    ff.stderr.on("data", (d) => { errLog += d.toString(); });
    ff.on("error", reject);
    ff.on("close", (code) => {
      if (code === 0 && fs.existsSync(outPath)) {
        const size = fs.statSync(outPath).size;
        if (size > MAX_DISCORD_BYTES) {
          fs.unlinkSync(outPath);
          return reject(new Error(`Ukuran file MP3 terlalu besar (${(size / 1024 / 1024).toFixed(1)} MB). Batas Discord 25 MB.`));
        }
        return resolve(outPath);
      }
      reject(new Error(`FFmpeg gagal konversi MP3 (code ${code}): ${errLog.slice(-150)}`));
    });

    inputStream.on("error", (err) => {
      ff.kill();
      reject(err);
    });
    inputStream.pipe(ff.stdin);
  });
}

async function streamToTempFile(stream, filePath, maxBytes = MAX_DISCORD_BYTES) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    let total = 0;
    stream.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        out.destroy();
        try { fs.unlinkSync(filePath); } catch {}
        reject(new Error("Ukuran file melebihi batas upload Discord (25 MB)."));
      }
    });
    stream.on("error", (err) => {
      out.destroy();
      reject(err);
    });
    out.on("finish", () => resolve(filePath));
    out.on("error", reject);
    stream.pipe(out);
  });
}

async function mergeVideoAudio(videoPath, audioPath, outPath) {
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegPath, [
      "-i", videoPath,
      "-i", audioPath,
      "-c:v", "copy",
      "-c:a", "aac",
      "-shortest",
      "-y",
      outPath
    ], { stdio: ["ignore", "ignore", "pipe"] });

    let errLog = "";
    ff.stderr.on("data", (d) => { errLog += d.toString(); });
    ff.on("error", reject);
    ff.on("close", (code) => {
      if (code === 0 && fs.existsSync(outPath)) {
        const size = fs.statSync(outPath).size;
        if (size > MAX_DISCORD_BYTES) {
          try { fs.unlinkSync(outPath); } catch {}
          return reject(new Error(`Ukuran video MP4 terlalu besar (${(size / 1024 / 1024).toFixed(1)} MB). Batas Discord 25 MB.`));
        }
        return resolve(outPath);
      }
      reject(new Error(`FFmpeg gagal menggabungkan video & audio (code ${code}): ${errLog.slice(-150)}`));
    });
  });
}

async function downloadYouTube(ytUrl, format, outPath) {
  if (format === "mp3") {
    const stream = ytdl.download(ytUrl, { filter: (f) => f.hasAudio });
    return convertStreamToMp3(stream, outPath);
  }
  // mp4: unduh video & audio terpisah lalu gabungkan dengan ffmpeg
  const ts = Date.now();
  const tempVideo = path.join(os.tmpdir(), `yt_v_${ts}.mp4`);
  const tempAudio = path.join(os.tmpdir(), `yt_a_${ts}.m4a`);
  try {
    await Promise.all([
      streamToTempFile(ytdl.download(ytUrl, { filter: (f) => f.hasVideo }), tempVideo),
      streamToTempFile(ytdl.download(ytUrl, { filter: (f) => f.hasAudio }), tempAudio)
    ]);
    return await mergeVideoAudio(tempVideo, tempAudio, outPath);
  } finally {
    try { fs.unlinkSync(tempVideo); } catch {}
    try { fs.unlinkSync(tempAudio); } catch {}
  }
}

async function downloadTikTok(url, format) {
  const res = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`, {
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error("Gagal menghubungi API TikTok.");
  const json = await res.json();
  if (json.code !== 0 || !json.data) {
    throw new Error(json.msg || "Video TikTok tidak ditemukan atau bersifat Private.");
  }
  const mediaUrl = format === "mp3" ? (json.data.music || json.data.play) : (json.data.play || json.data.wmplay);
  if (!mediaUrl) throw new Error("Link download TikTok tidak tersedia.");
  const title = sanitizeFilename(json.data.title || "tiktok");
  const outPath = path.join(os.tmpdir(), `${title}_${Date.now()}.${format}`);
  await downloadToFile(mediaUrl, outPath);
  return { filePath: outPath, title: json.data.title || "TikTok Media" };
}

async function downloadViaRapidApi(url, format) {
  const apiKey = process.env.RAPIDAPI_KEY || "384cecf4b9msha2226800320c222p19dcf9jsn9707233a9af9";
  const apiHost = process.env.RAPIDAPI_HOST || "instagram-downloader-download-instagram-videos-stories1.p.rapidapi.com";
  const cleanUrl = url.split("?")[0];

  const res = await fetch(
    `https://${apiHost}/get-info-rapidapi?url=${encodeURIComponent(cleanUrl)}`,
    {
      headers: {
        "x-rapidapi-host": apiHost,
        "x-rapidapi-key": apiKey
      },
      signal: AbortSignal.timeout(20000)
    }
  );
  if (!res.ok) throw new Error(`Gagal menghubungi RapidAPI (HTTP ${res.status}).`);
  const json = await res.json();
  if (json.error || !json.download_url) {
    throw new Error(json.message || "Media tidak ditemukan atau bersifat Private.");
  }

  const captionTitle = (json.caption || json.shortcode || "Instagram Media").slice(0, 80);
  if (format === "mp3") {
    if (json.audio) {
      const outPath = path.join(os.tmpdir(), `ig_${Date.now()}.mp3`);
      await downloadToFile(json.audio, outPath);
      return { filePath: outPath, title: captionTitle };
    }
    const tempMp4 = path.join(os.tmpdir(), `ig_tmp_${Date.now()}.mp4`);
    const outMp3 = path.join(os.tmpdir(), `ig_${Date.now()}.mp3`);
    await downloadToFile(json.download_url, tempMp4);
    await convertStreamToMp3(fs.createReadStream(tempMp4), outMp3);
    try { fs.unlinkSync(tempMp4); } catch {}
    return { filePath: outMp3, title: captionTitle };
  }

  const outPath = path.join(os.tmpdir(), `ig_${Date.now()}.mp4`);
  await downloadToFile(json.download_url, outPath);
  return { filePath: outPath, title: captionTitle };
}

async function downloadInstagram(url, format) {
  const match = url.match(/instagram\.com\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/i);
  if (!match) throw new Error("Link Instagram tidak valid (gunakan link post/reel).");
  const shortcode = match[1];

  const res = await fetch(`https://www.instagram.com/p/${shortcode}/embed/captioned/`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9"
    },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`Gagal mengakses Instagram (HTTP ${res.status}).`);
  const html = await res.text();

  const videoMatch = html.match(/"video_url":"(https:[^"]+)"/) || html.match(/src="(https:\/\/[^"]*\.mp4[^"]*)"/);
  if (!videoMatch) {
    throw new Error("Video tidak ditemukan di postingan Instagram ini (mungkin berupa foto atau akun Private).");
  }

  const mediaUrl = videoMatch[1].replace(/\\u0026/g, "&").replace(/\\\//g, "/");
  const outPath = path.join(os.tmpdir(), `instagram_${shortcode}_${Date.now()}.${format}`);
  await downloadToFile(mediaUrl, outPath);
  return { filePath: outPath, title: `Instagram ${shortcode}` };
}

async function downloadViaCobalt(url, format) {
  const headers = {
    "Accept": "application/json",
    "Content-Type": "application/json"
  };
  if (process.env.COBALT_API_KEY) {
    headers["Authorization"] = `Api-Key ${process.env.COBALT_API_KEY}`;
  }
  const res = await fetch("https://api.cobalt.tools/", {
    method: "POST",
    headers,
    body: JSON.stringify({
      url,
      downloadMode: format === "mp3" ? "audio" : "auto",
      audioFormat: "mp3"
    }),
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`Gagal memproses link (HTTP ${res.status}).`);
  const data = await res.json();
  if (data.status === "error" || !data.url) {
    throw new Error(data.error?.code || "Link tidak didukung atau bersifat Private.");
  }
  const title = sanitizeFilename(data.filename || "media");
  const outPath = path.join(os.tmpdir(), `${title}_${Date.now()}.${format}`);
  await downloadToFile(data.url, outPath);
  return { filePath: outPath, title: data.filename || "Downloaded Media" };
}

/**
 * Download media (mp3 or mp4) from YouTube, SoundCloud, Spotify, TikTok, Instagram, Facebook
 */
async function downloadMedia(url, format = "mp3") {
  const fmt = format.toLowerCase() === "mp4" ? "mp4" : "mp3";
  const trimmed = url.trim();

  if (trimmed.includes("tiktok.com")) {
    return downloadTikTok(trimmed, fmt);
  }

  if (trimmed.includes("instagram.com")) {
    return downloadViaRapidApi(trimmed, fmt);
  }

  if (trimmed.includes("facebook.com") || trimmed.includes("fb.watch")) {
    try {
      return await downloadViaRapidApi(trimmed, fmt);
    } catch {
      return downloadViaCobalt(trimmed, fmt);
    }
  }

  // YouTube, Spotify, SoundCloud -> resolve ke YouTube jika perlu
  if (trimmed.includes("youtube.com") || trimmed.includes("youtu.be")) {
    const tracks = await resolveTracks(trimmed);
    const first = tracks[0];
    const title = sanitizeFilename(first?.title || "youtube");
    const outPath = path.join(os.tmpdir(), `${title}_${Date.now()}.${fmt}`);
    await downloadYouTube(first?.url || trimmed, fmt, outPath);
    return { filePath: outPath, title: first?.title || "YouTube Media" };
  }

  if (trimmed.includes("spotify.com") || trimmed.includes("soundcloud.com") || trimmed.includes("deezer.com")) {
    const tracks = await resolveTracks(trimmed);
    const first = tracks[0];
    if (!first) throw new Error("Lagu tidak ditemukan.");
    const searchQuery = first.query || first.title;
    const ytRes = await ytSearch(searchQuery);
    const video = ytRes?.videos?.[0];
    if (!video) throw new Error("Tidak dapat menemukan audio YouTube untuk lagu ini.");
    const title = sanitizeFilename(first.title || video.title);
    const outPath = path.join(os.tmpdir(), `${title}_${Date.now()}.${fmt}`);
    await downloadYouTube(video.url, fmt, outPath);
    return { filePath: outPath, title: first.title || video.title };
  }

  // Fallback Cobalt untuk platform lain
  return downloadViaCobalt(trimmed, fmt);
}

module.exports = { downloadMedia };
