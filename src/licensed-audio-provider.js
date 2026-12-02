const { validateAudioUrl } = require("./config");

const REQUEST_TIMEOUT_MS = 10_000;

function createLicensedAudioResolver({
  apiUrl,
  apiToken = "",
  allowedHosts = [],
  fetchImpl = globalThis.fetch
}) {
  if (!apiUrl) {
    throw new Error("Tambahkan LICENSED_AUDIO_API_URL untuk menghubungkan provider audio berizin.");
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch API tidak tersedia untuk menghubungi provider audio.");
  }

  const endpoint = validateAudioUrl(apiUrl, allowedHosts).toString();

  return async function resolveLicensedAudio(track) {
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json"
    };
    if (apiToken) headers.Authorization = `Bearer ${apiToken}`;

    const response = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify({
        spotifyTrackId: track.id,
        title: track.title,
        artists: track.artists,
        duration: track.duration,
        spotifyUrl: track.spotifyUrl,
        playlistIndex: track.playlistIndex
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Provider audio merespons HTTP ${response.status}.`);
    }

    try {
      return await response.json();
    } catch (error) {
      throw new Error(`Provider audio mengembalikan JSON tidak valid: ${error.message}`);
    }
  };
}

module.exports = { createLicensedAudioResolver };
