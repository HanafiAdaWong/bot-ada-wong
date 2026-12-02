const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parsePlaylistUrl, getPlaylistMetadata, resolvePlaylist } = require("../src/playlist-source");
const { openAudioStream, resolveTracks } = require("../src/audio-source");

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    body: null
  };
}

test("parses Spotify and YouTube playlist URLs", () => {
  assert.deepEqual(
    parsePlaylistUrl("https://open.spotify.com/intl-id/playlist/playlist1234567890?si=share"),
    { provider: "spotify", id: "playlist1234567890" }
  );
  assert.deepEqual(
    parsePlaylistUrl("https://www.youtube.com/playlist?list=PL123456789012345"),
    { provider: "youtube", id: "PL123456789012345" }
  );
  assert.equal(parsePlaylistUrl("https://open.spotify.com/track/track1234567890"), null);
});

test("imports Spotify metadata through pagination without an audio catalog", async () => {
  const requests = [];
  const spotifyItems = [
    {
      item: {
        id: "spotifyTrack123456",
        name: "Licensed Track",
        artists: [{ name: "Artist" }],
        duration_ms: 125000,
        album: { images: [] }
      }
    },
    {
      item: {
        id: "secondTrack123456",
        name: "Second Track",
        artists: [{ name: "Another Artist" }],
        duration_ms: 90000,
        album: { images: [] }
      }
    }
  ];
  const fetchImpl = async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).includes("accounts.spotify.com")) {
      return jsonResponse({ access_token: "test-access-token" });
    }
    const requestUrl = new URL(String(url));
    const offset = Number(requestUrl.searchParams.get("offset"));
    return jsonResponse({
      total: spotifyItems.length,
      next: null,
      items: spotifyItems.slice(offset, offset + 1)
    });
  };

  const playlist = await getPlaylistMetadata(
    "https://open.spotify.com/playlist/playlist1234567890",
    {
      fetchImpl,
      spotifyClientId: "test-client",
      spotifyClientSecret: "test-secret"
    }
  );

  assert.equal(playlist.provider, "spotify");
  assert.equal(playlist.items.length, 2);
  assert.deepEqual(playlist.items.map((track) => track.title), ["Licensed Track", "Second Track"]);
  assert.deepEqual(playlist.items.map((track) => track.artist), ["Artist", "Another Artist"]);
  assert.deepEqual(playlist.items.map((track) => track.artists), [["Artist"], ["Another Artist"]]);
  assert.equal(playlist.items[0].spotifyUrl, "https://open.spotify.com/track/spotifyTrack123456");
  assert.equal(requests.length, 3);
  assert.ok(requests
    .filter((request) => request.url.includes("api.spotify.com"))
    .every((request) => new URL(request.url).pathname.endsWith("/items")));
  assert.deepEqual(
    requests
      .filter((request) => request.url.includes("api.spotify.com"))
      .map((request) => new URL(request.url).searchParams.get("offset")),
    ["0", "1"]
  );
});

test("does not allow Spotify playlists to resolve audio through the manual catalog", async () => {
  await assert.rejects(
    resolvePlaylist("https://open.spotify.com/playlist/playlist1234567890", {
      catalog: { spotify: {}, youtube: {} }
    }),
    /harus diproses lewat resolver audio berizin/
  );
});

test("resolves Spotify playlist items in original order and skips unresolved tracks", async () => {
  const spotifyItems = [
    { id: "trackOne123456", name: "Track One", artists: [{ name: "Artist One" }], duration_ms: 60000, album: { images: [] } },
    { id: "trackTwo123456", name: "Track Two", artists: [{ name: "Artist Two" }], duration_ms: 70000, album: { images: [] } },
    { id: "trackThree123456", name: "Track Three", artists: [{ name: "Artist Three" }], duration_ms: 80000, album: { images: [] } }
  ];
  const fetchImpl = async (url) => {
    if (String(url).includes("accounts.spotify.com")) {
      return jsonResponse({ access_token: "test-access-token" });
    }
    return jsonResponse({
      total: spotifyItems.length,
      items: spotifyItems.map((track) => ({ track }))
    });
  };
  const queries = [];
  const tracks = await resolveTracks(
    "https://open.spotify.com/playlist/playlist1234567890",
    ["audio.example.com"],
    "Requester",
    {
      fetchImpl,
      spotifyClientId: "test-client",
      spotifyClientSecret: "test-secret",
      resolveLicensedAudio: async ({ title, artist }) => {
        queries.push(`${title} ${artist}`);
        if (title === "Track Two") {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { status: "not_found", reason: "Tidak ada track dengan lisensi yang sesuai." };
        }
        await new Promise((resolve) => setTimeout(resolve, title === "Track One" ? 30 : 10));
        return {
          status: "matched",
          spotifyTrackId: title === "Track One" ? "trackOne123456" : "trackThree123456",
          audio: {
            title,
            artist,
            streamUrl: `https://audio.example.com/${title.toLowerCase().replaceAll(" ", "-")}.mp3`,
            durationSeconds: 60
          },
          rights: {
            authorizedForDiscord: true,
            licenseName: "Provider-confirmed license",
            licenseUrl: "https://audio.example.com/license",
            attribution: artist
          }
        };
      }
    }
  );

  assert.deepEqual(queries, ["Track One Artist One", "Track Two Artist Two", "Track Three Artist Three"]);
  assert.deepEqual(tracks.map((track) => track.title), ["Track One", "Track Three"]);
  assert.deepEqual(tracks.map((track) => track.url), [
    "https://audio.example.com/track-one.mp3",
    "https://audio.example.com/track-three.mp3"
  ]);
  assert.equal(tracks[0].requester, "Requester");
  assert.equal(tracks[0].playlistInfo.unmatched, 1);
  assert.equal(tracks[0].playlistInfo.failedTracks[0].playlistIndex, 1);
  assert.match(tracks[0].playlistInfo.failedTracks[0].reason, /lisensi/);
  assert.equal(tracks[0].source, "direct");
  assert.equal(tracks[0].license, "Provider-confirmed license");
});

test("fails explicitly when no licensed Spotify audio resolver is configured", async () => {
  await assert.rejects(
    resolveTracks("https://open.spotify.com/playlist/playlist1234567890"),
    /LICENSED_AUDIO_API_URL/
  );
});

test("connects the configured provider API and returns queue-ready direct tracks", async () => {
  const spotifyTrack = {
    id: "spotifyTrack123456",
    name: "Licensed Track",
    artists: [{ name: "Artist" }],
    duration_ms: 125000,
    album: { images: [] }
  };
  let providerRequest;
  const fetchImpl = async (url, options) => {
    if (String(url).includes("accounts.spotify.com")) {
      return jsonResponse({ access_token: "test-access-token" });
    }
    if (String(url).includes("api.spotify.com")) {
      return jsonResponse({ total: 1, items: [{ item: spotifyTrack }] });
    }

    providerRequest = { url: String(url), options };
    return jsonResponse({
      status: "matched",
      spotifyTrackId: "spotifyTrack123456",
      audio: {
        title: "Licensed Track",
        artist: "Artist",
        streamUrl: "https://cdn.example.com/audio/licensed-track.mp3",
        durationSeconds: 125
      },
      rights: {
        authorizedForDiscord: true,
        licenseName: "Discord playback license",
        licenseUrl: "https://provider.example.com/licenses/discord",
        attribution: "Artist"
      }
    });
  };

  const tracks = await resolveTracks(
    "https://open.spotify.com/playlist/playlist1234567890",
    ["resolver.example.com", "cdn.example.com"],
    "Requester",
    {
      fetchImpl,
      spotifyClientId: "test-client",
      spotifyClientSecret: "test-secret",
      licensedAudioApiUrl: "https://resolver.example.com/v1/resolve",
      licensedAudioApiToken: "test-provider-token"
    }
  );

  assert.equal(providerRequest.url, "https://resolver.example.com/v1/resolve");
  assert.equal(providerRequest.options.method, "POST");
  assert.equal(providerRequest.options.headers.Authorization, "Bearer test-provider-token");
  assert.deepEqual(JSON.parse(providerRequest.options.body), {
    spotifyTrackId: "spotifyTrack123456",
    title: "Licensed Track",
    artists: ["Artist"],
    duration: 125,
    spotifyUrl: "https://open.spotify.com/track/spotifyTrack123456",
    playlistIndex: 0
  });
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].source, "direct");
  assert.equal(tracks[0].url, "https://cdn.example.com/audio/licensed-track.mp3");
  assert.equal(tracks[0].licenseUrl, "https://provider.example.com/licenses/discord");
  assert.equal(tracks[0].requester, "Requester");
  assert.equal(tracks[0].playlistInfo.provider, "spotify");
});

test("rejects provider results without explicit Discord playback rights", async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes("accounts.spotify.com")) {
      return jsonResponse({ access_token: "test-access-token" });
    }
    return jsonResponse({
      total: 1,
      items: [{
        item: {
          id: "spotifyTrack123456",
          name: "Track",
          artists: [{ name: "Artist" }],
          duration_ms: 60000,
          album: { images: [] }
        }
      }]
    });
  };

  await assert.rejects(
    resolveTracks(
      "https://open.spotify.com/playlist/playlist1234567890",
      ["resolver.example.com", "cdn.example.com"],
      null,
      {
        fetchImpl,
        spotifyClientId: "test-client",
        spotifyClientSecret: "test-secret",
        resolveLicensedAudio: async () => ({
          status: "matched",
          spotifyTrackId: "spotifyTrack123456",
          audio: {
            title: "Track",
            artist: "Artist",
            streamUrl: "https://cdn.example.com/audio.mp3",
            durationSeconds: 60
          },
          rights: {
            authorizedForDiscord: false,
            licenseName: "License",
            licenseUrl: "https://provider.example.com/license"
          }
        })
      }
    ),
    /tidak mengembalikan stream berizin yang valid/
  );
});

test("imports YouTube playlist metadata through the official API", async () => {
  const fetchImpl = async (url) => {
    assert.match(String(url), /youtube\.googleapis\.com\/youtube\/v3\/playlistItems/);
    assert.equal(new URL(String(url)).searchParams.get("key"), "test-api-key");
    return jsonResponse({
      pageInfo: { totalResults: 1 },
      items: [{
        contentDetails: { videoId: "videoId123456" },
        snippet: {
          title: "Licensed Video Track",
          videoOwnerChannelTitle: "Artist",
          thumbnails: { high: { url: "https://img.example.com/cover.jpg" } }
        }
      }]
    });
  };

  const tracks = await resolvePlaylist("https://www.youtube.com/playlist?list=PL123456789012345", {
    fetchImpl,
    youtubeApiKey: "test-api-key",
    catalog: {
      spotify: {},
      youtube: { videoId123456: "https://audio.example.com/video-track.mp3" }
    },
    allowedHosts: ["audio.example.com"],
    requester: "Requester",
    catalogPath: "data/audio-catalog.json"
  });

  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].title, "Licensed Video Track");
  assert.equal(tracks[0].artist, "Artist");
  assert.equal(tracks[0].source, "direct");
});

test("plays catalogued local audio files and rejects paths outside the audio folder", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ada-playlist-"));
  const audioDir = path.join(dataDir, "audio");
  fs.mkdirSync(audioDir, { recursive: true });
  const audioPath = path.join(audioDir, "licensed.mp3");
  const catalogPath = path.join(dataDir, "audio-catalog.json");
  fs.writeFileSync(audioPath, "authorized test audio");
  const fetchImpl = async () => jsonResponse({
    pageInfo: { totalResults: 1 },
    items: [{
      contentDetails: { videoId: "videoId123456" },
      snippet: { title: "Licensed Track", videoOwnerChannelTitle: "Artist" }
    }]
  });

  try {
    const options = {
      fetchImpl,
      youtubeApiKey: "test-api-key",
      catalog: {
        spotify: {},
        youtube: { videoId123456: { file: "licensed.mp3" } }
      },
      allowedHosts: [],
      dataDir,
      requester: "Requester",
      catalogPath
    };
    const [track] = await resolvePlaylist("https://www.youtube.com/playlist?list=PL123456789012345", options);
    assert.equal(track.source, "local");
    assert.equal(track.catalogTrack, true);

    const audio = await openAudioStream(track);
    const chunks = [];
    for await (const chunk of audio.stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), "authorized test audio");

    await assert.rejects(
      resolvePlaylist("https://www.youtube.com/playlist?list=PL123456789012345", {
        ...options,
        catalog: { spotify: {}, youtube: { videoId123456: { file: "../../outside.mp3" } } }
      }),
      /harus berada di folder DATA_DIR\/audio/
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
