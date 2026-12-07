const { SlashCommandBuilder } = require("discord.js");

const commands = [
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Putar lagu atau impor playlist ke antrean")
    .addStringOption((option) => option
      .setName("query")
      .setDescription("Judul, URL stream berizin, atau playlist Spotify/YouTube")
      .setRequired(true)
      .setMaxLength(2000)),
  new SlashCommandBuilder()
    .setName("search")
    .setDescription("Cari lagu dan pilih dari daftar hasil pencarian")
    .addStringOption((option) => option
      .setName("query")
      .setDescription("Judul lagu atau kata kunci")
      .setRequired(true)
      .setMaxLength(500)),
  new SlashCommandBuilder()
    .setName("remove")
    .setDescription("Hapus lagu tertentu dari antrean berdasarkan nomor")
    .addIntegerOption((option) => option
      .setName("nomor")
      .setDescription("Nomor urut lagu di antrean (lihat /queue)")
      .setMinValue(1)
      .setRequired(true)),
  new SlashCommandBuilder().setName("pause").setDescription("Jeda musik"),
  new SlashCommandBuilder().setName("resume").setDescription("Lanjutkan musik"),
  new SlashCommandBuilder().setName("skip").setDescription("Lewati lagu yang sedang diputar"),
  new SlashCommandBuilder().setName("stop").setDescription("Hentikan musik dan keluar dari voice channel"),
  new SlashCommandBuilder().setName("queue").setDescription("Tampilkan lagu yang sedang diputar dan antrean"),
  new SlashCommandBuilder().setName("nowplaying").setDescription("Tampilkan kartu pemutar saat ini"),
  new SlashCommandBuilder()
    .setName("lyrics")
    .setDescription("Tampilkan lirik lagu")
    .addStringOption((option) => option
      .setName("judul")
      .setDescription("Judul lagu yang ingin dicari liriknya (opsional)")
      .setRequired(false)),
  new SlashCommandBuilder()
    .setName("volume")
    .setDescription("Atur volume bot")
    .addIntegerOption((option) => option
      .setName("level")
      .setDescription("Volume 0 sampai 100")
      .setMinValue(0)
      .setMaxValue(100)
      .setRequired(true)),
  new SlashCommandBuilder()
    .setName("autoplay")
    .setDescription("Putar lagu rekomendasi sesuai genre & artis saat antrean habis")
    .addBooleanOption((option) => option
      .setName("aktif")
      .setDescription("Aktifkan autoplay")
      .setRequired(true)),
  new SlashCommandBuilder()
    .setName("loop")
    .setDescription("Atur mode pengulangan")
    .addStringOption((option) => option
      .setName("mode")
      .setDescription("Mode pengulangan")
      .setRequired(true)
      .addChoices(
        { name: "Mati", value: "off" },
        { name: "Lagu ini", value: "track" },
        { name: "Seluruh antrean", value: "queue" }
      )),
  new SlashCommandBuilder()
    .setName("247")
    .setDescription("Atur bot agar tetap di voice channel")
    .addBooleanOption((option) => option
      .setName("aktif")
      .setDescription("Aktifkan mode 24/7")
      .setRequired(true)),
  new SlashCommandBuilder()
    .setName("profile")
    .setDescription("Menampilkan profil mendengarkan musik (Top Server, Top Friends, Top 10 Tracks)")
    .addUserOption((option) => option
      .setName("user")
      .setDescription("Lihat profil user lain (opsional)")
      .setRequired(false)),
  new SlashCommandBuilder()
    .setName("download")
    .setDescription("Download MP3 atau MP4 dari YouTube, TikTok, IG, FB, Spotify, SoundCloud")
    .addStringOption((option) => option
      .setName("url")
      .setDescription("Link video/lagu yang ingin diunduh")
      .setRequired(true))
    .addStringOption((option) => option
      .setName("format")
      .setDescription("Format file (mp3 atau mp4)")
      .setRequired(false)
      .addChoices(
        { name: "MP3 (Audio)", value: "mp3" },
        { name: "MP4 (Video)", value: "mp4" }
      )),
  new SlashCommandBuilder()
    .setName("help")
    .setDescription("Menampilkan daftar perintah dan panduan bot Ada Wong")
];

module.exports = { commands };
