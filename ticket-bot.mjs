#!/usr/bin/env node
// ticket-bot.mjs — private support tickets with Reddit vetting, sequential IDs, and /stats.
// Open ticket -> modal (Reddit profile link) -> Reddit lookup -> private channel visible ONLY
// to the ticket owner + Admin role + bot. Claim / close -> transcript log (#ticket-logs, admin only).
//
// Run: node ticket-bot.mjs   (reads DISCORD_TOKEN from .env)
// Slash commands registered on startup: /stats

import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const envUrl = new URL(".env", import.meta.url);
if (existsSync(envUrl)) process.loadEnvFile(envUrl);

import {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  PermissionFlagsBits,
  OverwriteType,
  ApplicationCommandOptionType,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  AttachmentBuilder,
  Events,
} from "discord.js";

const TOKEN = process.env.DISCORD_TOKEN;
const GUILD_ID = process.env.GUILD_ID || null;
if (!TOKEN) {
  console.error("Missing DISCORD_TOKEN (env or .env).");
  process.exit(1);
}

const {
  ViewChannel,
  SendMessages,
  ReadMessageHistory,
  AttachFiles,
  EmbedLinks,
  AddReactions,
  ManageMessages,
  ManageChannels,
  CreatePublicThreads,
  SendVoiceMessages,
  Administrator,
} = PermissionFlagsBits;

const TICKETS_CATEGORY = "🎫 Tickets";
const PANEL_CHANNEL = "create-ticket";
const LOG_CHANNEL = "ticket-logs";
const TICKET_DATA_CHANNEL = "ticket-data";
const TICKET_TOPIC_TEXT = "Private support ticket — only you and the admin team can see this channel.";
const WELCOME_CHANNEL = "welcome";
const STAT_CHANNEL_PREFIX = "Homies:";
const MOD_LOG_CHANNEL = "mod-logs";
const PROOF_CHANNEL = "payment-proof";
const RULES_CHANNEL = "rules";
const ANNOUNCE_CHANNEL = "announcements";
const MILESTONES = [10, 25, 50, 100];
const RULES_AGREE_ID = "rules_accept";
const KARMA_ROLES = [
  { name: "1k karma", min: 1000 },
  { name: "5k karma", min: 5000 },
  { name: "10k karma", min: 10000 },
];
const MEMBER_ROLE = "Member";
const VERIFIED_ROLE = "Verified";
const STAFF_ROLE_NAMES = ["Support Team", "Moderator"];
const ADMIN_ROLE = "Admin";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel, Partials.Message],
});

let highestTicketNumber = 0;

function resolveGuild() {
  if (GUILD_ID) return client.guilds.cache.get(GUILD_ID) ?? null;
  return client.guilds.cache.first() ?? null;
}

function findLogChannel(guild) {
  return guild.channels.cache.find((c) => c.type === ChannelType.GuildText && c.name === LOG_CHANNEL) ?? null;
}

function findTextChannel(guild, name) {
  const target = name.toLowerCase();
  return (
    guild.channels.cache.find(
      (c) => c.type === ChannelType.GuildText && c.name.toLowerCase() === target
    ) ?? null
  );
}

async function findWelcomeChannel(guild) {
  const cached = findTextChannel(guild, WELCOME_CHANNEL);
  if (cached) return cached;
  const fetched = await guild.channels.fetch().catch(() => null);
  if (!fetched) return null;
  return (
    fetched.find(
      (c) => c.type === ChannelType.GuildText && c.name.toLowerCase() === WELCOME_CHANNEL
    ) ?? null
  );
}

async function findStatChannel(guild) {
  const match = (c) => c && c.type === ChannelType.GuildVoice && c.name.startsWith(STAT_CHANNEL_PREFIX);
  const cached = guild.channels.cache.find(match);
  if (cached) return cached;
  const fetched = await guild.channels.fetch().catch(() => null);
  return fetched?.find(match) ?? null;
}

async function updateMemberCount(guild) {
  if (!guild) return;
  const channel = await findStatChannel(guild);
  if (!channel) return;
  const name = `${STAT_CHANNEL_PREFIX} ${guild.memberCount}`;
  if (channel.name === name) return;
  await channel.setName(name).catch((e) => console.warn("member count rename failed:", e.message));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cut(value, max = 1024) {
  const text = String(value ?? "");
  if (!text) return "(empty)";
  return text.length > max ? text.slice(0, max - 16) + "… (truncated)" : text;
}

async function sendModLog(guild, embed) {
  const channel = findTextChannel(guild, MOD_LOG_CHANNEL);
  if (!channel) return;
  await channel.send({ embeds: [embed] }).catch((e) => console.warn("mod log send failed:", e.message));
}

const RULES_TITLE = "Server Rules";

function buildRulesEmbed() {
  const embed = new EmbedBuilder()
    .setTitle(RULES_TITLE)
    .setDescription(
      "Welcome to **Sidehustle Hub**. Follow these rules to keep the server clean and useful for everyone.\n" +
        "Click **Agree to Rules** below to unlock the community channels."
    )
    .setColor(0x3498db)
    .addFields(
      { name: "1. Respect everyone", value: "No harassment, hate speech, slurs, threats, or personal attacks. Disagree without going after the person." },
      { name: "2. No spam or unsolicited ads", value: "No mass mentions, DM advertising, invite links, or self-promotion outside designated channels." },
      { name: "3. Use the right channel", value: "Keep chat in #general, off-topic in #off-topic, and ideas in #suggestions. #payment-proof is media only — text-only posts are removed. Support and appeals go through a private ticket." },
      { name: "4. No scams or shady schemes", value: "No phishing, fake giveaways, pump-and-dump, or \"guaranteed profit\" offers. Don't pitch anything you can't back up." },
      { name: "5. Keep it legal and clean", value: "No NSFW content, pirated material, malware, or illegal activity." },
      { name: "6. Protect privacy", value: "Don't share anyone's personal information, and never post passwords, tokens, or account credentials." },
      { name: "7. Follow Discord's rules", value: "Discord Terms of Service and Community Guidelines apply everywhere on this server." },
      { name: "8. Tickets", value: "Open a private ticket from #create-ticket for support. A valid Reddit profile link is required to open one." },
      { name: "Enforcement", value: "Breaking a rule can result in a warning, mute, kick, or ban. Staff decisions are final — open a ticket if you need clarification." }
    )
    .setFooter({ text: "Sidehustle Hub" })
    .setTimestamp();
  return embed;
}

async function ensureRules(guild) {
  const channel = findTextChannel(guild, RULES_CHANNEL);
  if (!channel) {
    console.warn(`Rules channel #${RULES_CHANNEL} not found.`);
    return;
  }
  const recent = await channel.messages.fetch({ limit: 50 }).catch(() => null);
  const existing = recent?.find(
    (m) => m.author.id === client.user.id && m.embeds.some((e) => e.title === RULES_TITLE)
  );
  const agreeRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(RULES_AGREE_ID).setLabel("Agree to Rules").setStyle(ButtonStyle.Success)
  );
  const payload = { embeds: [buildRulesEmbed()], components: [agreeRow] };
  if (existing) {
    await existing.edit(payload).catch((e) => console.warn("rules edit failed:", e.message));
    console.log("Rules refreshed.");
    return;
  }
  await channel.send(payload);
  console.log("Rules posted.");
}

const announcedMilestones = new Set();

function milestoneKey(count) {
  return `Milestone: ${count} members`;
}

async function loadAnnouncedMilestones(guild) {
  const channel = findTextChannel(guild, ANNOUNCE_CHANNEL);
  if (!channel) return;
  const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  if (!messages) return;
  for (const m of messages.values()) {
    for (const e of m.embeds || []) {
      const footer = e.footer?.text || "";
      if (footer.startsWith("Milestone: ")) announcedMilestones.add(footer);
    }
  }
}

async function checkMemberMilestone(guild) {
  const count = guild.members.cache.filter((m) => !m.user.bot).size;
  if (!MILESTONES.includes(count)) return;
  const key = milestoneKey(count);
  if (announcedMilestones.has(key)) return;
  const channel = findTextChannel(guild, ANNOUNCE_CHANNEL);
  if (!channel) return;
  announcedMilestones.add(key);
  const embed = new EmbedBuilder()
    .setTitle(`${count} Members Milestone`)
    .setDescription(`Sidehustle Hub just reached **${count} members**. Thanks to everyone who joined and keeps the place alive.`)
    .setColor(0xf1c40f)
    .setFooter({ text: key })
    .setTimestamp();
  await channel.send({ embeds: [embed] }).catch((e) => console.warn("milestone send failed:", e.message));
  console.log(`Milestone announced: ${count} members`);
}

function isAdmin(member) {
  if (!member || !("roles" in member)) return false;
  if (member.permissions?.has(Administrator)) return true;
  return member.roles.cache.some((r) => r.name === ADMIN_ROLE);
}

function isStaff(member) {
  if (!member || !("roles" in member)) return false;
  if (isAdmin(member)) return true;
  return member.roles.cache.some((r) => STAFF_ROLE_NAMES.includes(r.name));
}

function sanitizeName(name) {
  return name.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "user";
}

function topicGet(topic, key) {
  const hit = (topic || "").split(";").find((p) => p.startsWith(`${key}:`));
  return hit ? hit.slice(key.length + 1) : null;
}

function topicSet(topic, key, value) {
  const parts = (topic || "").split(";").filter((p) => p && !p.startsWith(`${key}:`));
  parts.push(`${key}:${value}`);
  return parts.join(";");
}

const ticketMetaCache = new Map();
const walletCache = new Map();
const CURRENCY_NAME = "coins";
const COINS_PER_DOLLAR = 100;
const WALLET_HISTORY_LIMIT = 10;

function isTicketChannel(channel) {
  return channel?.type === ChannelType.GuildText && /^ticket-\d+-/.test(channel.name || "");
}

function findTicketDataChannel(guild) {
  return (
    guild.channels.cache.find(
      (c) => c.type === ChannelType.GuildText && c.name.toLowerCase() === TICKET_DATA_CHANNEL
    ) ?? null
  );
}

function ticketNumFromName(name) {
  const m = String(name || "").match(/^ticket-(\d+)-/);
  return m ? m[1] : null;
}

function ticketOwnerFromOverwrites(channel) {
  try {
    const hit = channel.permissionOverwrites?.cache?.find(
      (o) => o.type === 1 && o.allow?.has?.(ViewChannel)
    );
    return hit?.id ?? null;
  } catch {
    return null;
  }
}

function metaFromTopic(topic) {
  const owner = topicGet(topic, "ticket-owner");
  if (!owner) return null;
  const dec = (value) => {
    if (!value) return null;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  return {
    channel: null,
    owner,
    num: topicGet(topic, "ticket-num") || null,
    reddit: dec(topicGet(topic, "reddit")),
    redditname: dec(topicGet(topic, "redditname")),
    redditcreated: topicGet(topic, "redditcreated") || null,
    redditkarma: topicGet(topic, "redditkarma") || null,
    claimed: topicGet(topic, "claimed") || null,
    claimedat: topicGet(topic, "claimedat") || null,
  };
}

function ticketMetaEmbed(guild, meta) {
  const channelId = meta.channel;
  const url = channelId ? `https://discord.com/channels/${guild.id}/${channelId}` : null;
  const num = meta.num || "????";
  const claimed = Boolean(meta.claimed);
  const created = meta.redditcreated ? Number(meta.redditcreated) : null;
  const claimedAt = meta.claimedat ? Number(meta.claimedat) : null;
  const embed = new EmbedBuilder()
    .setTitle(`Ticket #${num}`)
    .setColor(claimed ? 0x2ecc71 : 0xf39c12)
    .setDescription(url ? `[Open ticket channel](${url})` : "Ticket channel unavailable")
    .setFooter({ text: `Channel ID: ${channelId || "unknown"}` });
  const fields = [
    { name: "Ticket", value: url ? `[#${num}](${url})` : `#${num}`, inline: true },
    { name: "Owner", value: meta.owner ? `<@${meta.owner}>` : "Unknown", inline: true },
    { name: "Status", value: claimed ? "Claimed" : "Unclaimed", inline: true },
  ];
  if (meta.reddit) {
    fields.push({ name: "Reddit", value: `[u/${meta.redditname || "profile"}](${meta.reddit})`, inline: false });
  }
  if (meta.redditname) {
    fields.push({ name: "Reddit account", value: `u/${meta.redditname}`, inline: true });
  }
  if (created) {
    fields.push({ name: "Reddit created", value: `<t:${created}:D> (${created})`, inline: true });
  }
  if (meta.redditkarma != null && meta.redditkarma !== "") {
    fields.push({ name: "Reddit karma", value: String(meta.redditkarma), inline: true });
  }
  if (claimed) {
    fields.push({ name: "Claimed by", value: `<@${meta.claimed}>`, inline: true });
    if (claimedAt) fields.push({ name: "Claimed at", value: `<t:${claimedAt}:R> (${claimedAt})`, inline: true });
  } else {
    fields.push({ name: "Claimed by", value: "Unclaimed", inline: true });
  }
  embed.addFields(fields);
  return embed;
}

function parseTicketMetaMessage(message) {
  if (message.content) {
    try {
      const meta = JSON.parse(message.content);
      if (meta?.channel && meta?.owner) return { ...meta, metaMessageId: message.id, _legacy: true };
    } catch {}
  }
  const embed = message.embeds?.[0];
  if (!embed) return null;
  const fields = Object.fromEntries((embed.fields || []).map((f) => [f.name, f.value]));
  if (!fields.Ticket || !fields.Owner) return null;
  const channelMatch = fields.Ticket.match(/\/channels\/\d+\/(\d+)/);
  const ownerMatch = fields.Owner.match(/<@(\d+)>/);
  if (!channelMatch || !ownerMatch) return null;
  const numMatch = fields.Ticket.match(/#(\d+)/);
  const redditMatch = fields.Reddit?.match(/\]\((https?:\/\/[^)]+)\)/);
  const redditNameMatch = fields["Reddit account"]?.match(/u\/(\S+)/);
  const createdMatch = fields["Reddit created"]?.match(/\((\d+)\)/);
  const claimedMatch = fields["Claimed by"]?.match(/<@(\d+)>/);
  const claimedAtMatch = fields["Claimed at"]?.match(/\((\d+)\)/);
  return {
    channel: channelMatch[1],
    owner: ownerMatch[1],
    num: numMatch?.[1] || null,
    reddit: redditMatch?.[1] || null,
    redditname: redditNameMatch?.[1] || null,
    redditcreated: createdMatch?.[1] || null,
    redditkarma: fields["Reddit karma"] || null,
    claimed: claimedMatch?.[1] || null,
    claimedat: claimedAtMatch?.[1] || null,
    metaMessageId: message.id,
  };
}

async function saveTicketMeta(guild, channelId, meta) {
  meta.channel = channelId;
  const prev = ticketMetaCache.get(channelId);
  if (prev?.metaMessageId) meta.metaMessageId = prev.metaMessageId;
  ticketMetaCache.set(channelId, meta);
  const dataChannel = findTicketDataChannel(guild);
  if (!dataChannel) {
    console.warn(`#${TICKET_DATA_CHANNEL} not found; ticket metadata kept in memory only.`);
    return;
  }
  const payload = { content: "", embeds: [ticketMetaEmbed(guild, meta)] };
  try {
    if (meta.metaMessageId) {
      const edited = await dataChannel.messages.edit(meta.metaMessageId, payload);
      meta.metaMessageId = edited.id;
    } else {
      const sent = await dataChannel.send(payload);
      meta.metaMessageId = sent.id;
    }
  } catch {
    const sent = await dataChannel.send(payload).catch((e) => {
      console.warn("ticket metadata save failed:", e.message);
      return null;
    });
    if (sent) meta.metaMessageId = sent.id;
  }
}

async function deleteTicketMeta(guild, channelId) {
  const meta = ticketMetaCache.get(channelId);
  ticketMetaCache.delete(channelId);
  if (!meta?.metaMessageId) return;
  const dataChannel = findTicketDataChannel(guild);
  if (!dataChannel) return;
  await dataChannel.messages.delete(meta.metaMessageId).catch(() => {});
}

async function ensureTicketMeta(guild, channel) {
  let meta = ticketMetaCache.get(channel.id);
  if (meta) return meta;
  meta = metaFromTopic(channel.topic);
  if (!meta) {
    meta = {
      channel: channel.id,
      owner: ticketOwnerFromOverwrites(channel),
      num: ticketNumFromName(channel.name),
      claimed: null,
      claimedat: null,
    };
  }
  if (meta?.owner) await saveTicketMeta(guild, channel.id, meta);
  return meta;
}

async function loadTicketMeta(guild) {
  ticketMetaCache.clear();
  const dataChannel = findTicketDataChannel(guild);
  if (!dataChannel) console.warn(`#${TICKET_DATA_CHANNEL} not found; run setup-server.mjs.`);
  if (dataChannel) {
    let before;
    for (let page = 0; page < 10; page++) {
      const batch = await dataChannel.messages
        .fetch({ limit: 100, ...(before ? { before } : {}) })
        .catch(() => null);
      if (!batch || batch.size === 0) break;
      for (const message of batch.values()) {
        const meta = parseTicketMetaMessage(message);
        if (meta?.channel && meta?.owner && !ticketMetaCache.has(meta.channel)) {
          if (meta._legacy) {
            delete meta._legacy;
            await dataChannel.messages
              .edit(message.id, { content: "", embeds: [ticketMetaEmbed(guild, meta)] })
              .catch((e) => console.warn("ticket metadata beautify failed:", e.message));
          }
          ticketMetaCache.set(meta.channel, meta);
        }
      }
      before = batch.last().id;
      if (batch.size < 100) break;
    }
  }
  for (const channel of guild.channels.cache.values()) {
    if (!isTicketChannel(channel)) continue;
    if (ticketMetaCache.has(channel.id)) {
      if (channel.topic !== TICKET_TOPIC_TEXT) await channel.setTopic(TICKET_TOPIC_TEXT).catch(() => {});
      continue;
    }
    const legacy = metaFromTopic(channel.topic);
    if (legacy) {
      legacy.channel = channel.id;
      await saveTicketMeta(guild, channel.id, legacy);
      await channel.setTopic(TICKET_TOPIC_TEXT).catch(() => {});
      console.log(`Migrated ticket metadata for #${channel.name}.`);
    }
  }
  console.log(`Ticket metadata loaded: ${ticketMetaCache.size} open ticket(s).`);
}

function walletMessageId(guild, userId) {
  const wallet = walletCache.get(userId);
  return wallet?.messageId ?? null;
}

function walletHistoryLine(entry) {
  const sign = entry.delta >= 0 ? "+" : "";
  const reason = String(entry.reason || "no reason").replace(/\r?\n/g, " ");
  const atSeconds = Math.floor(Number(entry.at || Date.now()) / 1000);
  return `${sign}${Math.trunc(Number(entry.delta))} — ${reason} — <@${entry.by || "0"}> — <t:${atSeconds}:R>`;
}

function walletEmbed(wallet) {
  const embed = new EmbedBuilder()
    .setTitle("Coin Wallet")
    .setColor(0xf1c40f)
    .setDescription(`<@${wallet.wallet}>`)
    .addFields(
      { name: "User", value: `<@${wallet.wallet}>`, inline: true },
      { name: "Balance", value: walletLine(wallet.balance), inline: true },
      { name: "Rate", value: `${COINS_PER_DOLLAR} ${CURRENCY_NAME} = $1.00`, inline: true }
    );
  if (wallet.updatedAt) {
    embed.addFields({
      name: "Updated",
      value: `<t:${Math.floor(wallet.updatedAt / 1000)}:F>`,
      inline: false,
    });
  }
  const history = wallet.history?.length
    ? wallet.history.slice(-WALLET_HISTORY_LIMIT).map(walletHistoryLine).join("\n")
    : "No transactions yet.";
  embed.addFields({ name: "History", value: cut(history, 1024), inline: false });
  return embed;
}

function parseWalletMessage(message) {
  if (message.content) {
    try {
      const data = JSON.parse(message.content);
      if (data?.wallet) return { ...data, messageId: message.id, _legacy: true };
    } catch {}
  }
  const embed = message.embeds?.[0];
  if (!embed || embed.title !== "Coin Wallet") return null;
  const fields = Object.fromEntries((embed.fields || []).map((f) => [f.name, f.value]));
  const userMatch = fields.User?.match(/<@(\d+)>/);
  if (!userMatch) return null;
  const balanceMatch = fields.Balance?.replace(/,/g, "").match(/(\d+)/);
  const history = [];
  for (const line of String(fields.History || "").split("\n")) {
    const m = line.match(/^([+-]?\d+) — (.*) — <@(\d+)> — <t:(\d+):R>$/);
    if (!m) continue;
    history.push({
      delta: Number(m[1]),
      reason: m[2],
      by: m[3],
      at: Number(m[4]) * 1000,
    });
  }
  return {
    wallet: userMatch[1],
    balance: Number(balanceMatch?.[1] || 0),
    history,
    updatedAt: Date.now(),
    messageId: message.id,
  };
}

async function saveWallet(guild, userId, patch = {}) {
  const prev = walletCache.get(userId) ?? { wallet: userId, balance: 0, history: [] };
  const next = {
    wallet: userId,
    balance: Math.max(0, Math.trunc(Number(patch.balance ?? prev.balance ?? 0))),
    updatedAt: Date.now(),
    history: patch.history ?? prev.history ?? [],
  };
  if (next.history.length > WALLET_HISTORY_LIMIT) next.history = next.history.slice(-WALLET_HISTORY_LIMIT);
  const prevMessageId = prev.messageId;
  if (prevMessageId) next.messageId = prevMessageId;
  walletCache.set(userId, next);
  const dataChannel = findTicketDataChannel(guild);
  if (!dataChannel) {
    console.warn(`#${TICKET_DATA_CHANNEL} not found; wallet kept in memory only.`);
    return next;
  }
  const payload = { content: "", embeds: [walletEmbed(next)] };
  try {
    if (next.messageId) {
      const edited = await dataChannel.messages.edit(next.messageId, payload);
      next.messageId = edited.id;
    } else {
      const sent = await dataChannel.send(payload);
      next.messageId = sent.id;
    }
  } catch {
    const sent = await dataChannel.send(payload).catch((e) => {
      console.warn("wallet save failed:", e.message);
      return null;
    });
    if (sent) next.messageId = sent.id;
  }
  return next;
}

async function loadWallets(guild) {
  walletCache.clear();
  const dataChannel = findTicketDataChannel(guild);
  if (!dataChannel) return;
  let before;
  for (let page = 0; page < 10; page++) {
    const batch = await dataChannel.messages
      .fetch({ limit: 100, ...(before ? { before } : {}) })
      .catch(() => null);
    if (!batch || batch.size === 0) break;
    for (const message of batch.values()) {
      const data = parseWalletMessage(message);
      if (data?.wallet && !walletCache.has(data.wallet)) {
        if (data._legacy) {
          delete data._legacy;
          await dataChannel.messages
            .edit(message.id, { content: "", embeds: [walletEmbed(data)] })
            .catch((e) => console.warn("wallet beautify failed:", e.message));
        }
        walletCache.set(data.wallet, data);
      }
    }
    before = batch.last().id;
    if (batch.size < 100) break;
  }
  console.log(`Wallets loaded: ${walletCache.size}`);
}

function getWallet(guild, userId) {
  const cached = walletCache.get(userId);
  if (cached) return cached;
  const fresh = { wallet: userId, balance: 0, history: [], updatedAt: null };
  walletCache.set(userId, fresh);
  return fresh;
}

function usdLine(coins) {
  return `$${(Number(coins || 0) / COINS_PER_DOLLAR).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function walletLine(amount) {
  return `${Number(amount || 0).toLocaleString("en-US")} ${CURRENCY_NAME} (${usdLine(amount)})`;
}

async function handleWallet(interaction) {
  const requested = interaction.options.getUser("user");
  const target = requested ?? interaction.user;
  if (requested && requested.id !== interaction.user.id && !isAdmin(interaction.member)) {
    return interaction.reply({
      content: "Admin only — you can only check your own wallet with /wallet.",
      flags: MessageFlags.Ephemeral,
    });
  }
  const wallet = getWallet(interaction.guild, target.id);
  const embed = new EmbedBuilder()
    .setTitle(`${target.username}'s Wallet`)
    .setColor(0xf1c40f)
    .addFields(
      { name: "Balance", value: walletLine(wallet.balance), inline: true },
      { name: "User", value: `${target} (${target.id})`, inline: true },
      { name: "Rate", value: `${COINS_PER_DOLLAR} ${CURRENCY_NAME} = $1.00`, inline: true }
    )
    .setTimestamp();
  if (wallet.history?.length) {
    const recent = wallet.history
      .slice(-5)
      .reverse()
      .map((entry) => {
        const sign = entry.delta >= 0 ? "+" : "";
        return `${sign}${Number(entry.delta).toLocaleString("en-US")} — ${entry.reason || "no reason"} (<t:${Math.floor(entry.at / 1000)}:R>)`;
      })
      .join("\n");
    embed.addFields({ name: "Recent activity", value: cut(recent, 1024), inline: false });
  }
  return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

async function handleCoinAdjust(interaction, sign) {
  if (!isAdmin(interaction.member)) {
    return interaction.reply({ content: "Admin only.", flags: MessageFlags.Ephemeral });
  }
  const target = interaction.options.getUser("user");
  const amount = interaction.options.getInteger("amount");
  if (!target || !amount || amount <= 0) {
    return interaction.reply({ content: "Amount must be a positive whole number.", flags: MessageFlags.Ephemeral });
  }
  if (target.bot) {
    return interaction.reply({ content: "Bots can't hold wallets.", flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const guild = interaction.guild;
  const wallet = getWallet(guild, target.id);
  const delta = sign * amount;
  if (wallet.balance + delta < 0) {
    return interaction.editReply({
      content: `${target} only has ${walletLine(wallet.balance)} — can't remove ${walletLine(amount)}.`,
    });
  }
  const reason = interaction.options.getString("reason") || (sign > 0 ? "Admin added coins" : "Admin removed coins");
  const history = [...(wallet.history ?? []), { delta, reason, by: interaction.user.id, at: Date.now() }];
  const updated = await saveWallet(guild, target.id, { balance: wallet.balance + delta, history });
  const verb = sign > 0 ? "Added" : "Removed";
  const embed = new EmbedBuilder()
    .setTitle(`${verb} ${walletLine(amount)}`)
    .setColor(sign > 0 ? 0x2ecc71 : 0xe74c3c)
    .addFields(
      { name: "Member", value: `${target} (${target.id})`, inline: true },
      { name: "Amount", value: `${sign > 0 ? "+" : "-"}${walletLine(amount)}`, inline: true },
      { name: "New balance", value: walletLine(updated.balance), inline: true },
      { name: "Reason", value: cut(reason, 512), inline: false },
      { name: "By", value: `${interaction.user} (${interaction.user.id})`, inline: true }
    )
    .setTimestamp();
  await sendModLog(guild, embed);
  return interaction.editReply({
    content: `${verb} ${walletLine(amount)} ${sign > 0 ? "to" : "from"} ${target}. New balance: **${walletLine(updated.balance)}**.`,
  });
}

async function handleTopCoins(interaction) {
  const wallets = [...walletCache.values()]
    .filter((w) => w.balance > 0)
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 10);
  if (!wallets.length) {
    return interaction.reply({ content: "No wallets have coins yet.", flags: MessageFlags.Ephemeral });
  }
  const lines = wallets.map((w, index) => {
    const medal = index === 0 ? "🥇" : index === 1 ? "🥈" : index === 2 ? "🥉" : `#${index + 1}`;
    return `${medal} <@${w.wallet}> — **${walletLine(w.balance)}**`;
  });
  const embed = new EmbedBuilder()
    .setTitle(`${CURRENCY_NAME[0].toUpperCase()}${CURRENCY_NAME.slice(1)} Leaderboard`)
    .setColor(0xf1c40f)
    .setDescription(lines.join("\n"))
    .setFooter({ text: `${COINS_PER_DOLLAR} ${CURRENCY_NAME} = $1.00` })
    .setTimestamp();
  return interaction.reply({ embeds: [embed] });
}

function findOpenTicketForUser(guild, userId) {
  for (const channel of guild.channels.cache.values()) {
    if (!isTicketChannel(channel)) continue;
    const meta = ticketMetaCache.get(channel.id) ?? metaFromTopic(channel.topic);
    const owner = meta?.owner ?? ticketOwnerFromOverwrites(channel);
    if (owner === userId) return channel;
  }
  return null;
}

const AUTO_CLAIM_ADMIN_ID = "1143600681673048145"; // Rishab / mokaky_1089

async function pickAutoClaimAdmin(guild) {
  let members;
  try {
    members = await guild.members.fetch();
  } catch {
    members = guild.members.cache;
  }
  const byId = members.get(AUTO_CLAIM_ADMIN_ID);
  if (byId && !byId.user.bot && isAdmin(byId)) return byId;
  const byName = [...members.values()].find(
    (m) => !m.user.bot && m.user.username.toLowerCase() === "mokaky_1089" && isAdmin(m)
  );
  return byName ?? null;
}

async function disableClaimButton(channel, channelId) {
  const messages = await channel.messages.fetch({ limit: 20 }).catch(() => null);
  if (!messages) return;
  const target = messages.find(
    (m) =>
      m.author?.id === client.user.id &&
      m.components?.some((row) =>
        row.components?.some((c) => c.customId === `ticket_claim:${channelId}`)
      )
  );
  if (!target) return;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`ticket_claim:${channelId}`)
      .setLabel("Claimed")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId(`ticket_close:${channelId}`)
      .setLabel("Close")
      .setStyle(ButtonStyle.Danger)
  );
  await target.edit({ components: [row] }).catch(() => {});
}

async function autoClaimOpenTickets(guild) {
  const admin = await pickAutoClaimAdmin(guild);
  if (!admin) {
    console.warn("Auto-claim target mokaky_1089 not found; open tickets left unclaimed.");
    return;
  }
  const channels = [...guild.channels.cache.values()]
    .filter(isTicketChannel)
    .sort((a, b) =>
      String(ticketMetaCache.get(a.id)?.num || "").localeCompare(
        String(ticketMetaCache.get(b.id)?.num || "")
      )
    );
  let changed = 0;
  for (const channel of channels) {
    const meta = await ensureTicketMeta(guild, channel);
    if (!meta || meta.claimed === admin.id) continue;
    const previous = meta.claimed;
    meta.claimed = admin.id;
    meta.claimedat = String(Math.floor(Date.now() / 1000));
    await saveTicketMeta(guild, channel.id, meta);
    await channel.send(`${admin} claimed this ticket.`).catch(() => {});
    await disableClaimButton(channel, channel.id);
    console.log(
      `Auto-claimed #${meta.num || ticketNumFromName(channel.name)} by ${admin.user.tag}` +
        (previous ? ` (reassigned from ${previous})` : "")
    );
    changed++;
  }
  if (changed) console.log(`Auto-claimed ${changed} open ticket(s) to ${admin.user.tag}.`);
}

function unixTs(ms) {
  return `<t:${Math.floor(ms / 1000)}:f>`;
}

function formatAge(createdUtcSeconds) {
  const days = Math.max(0, Math.floor((Date.now() / 1000 - createdUtcSeconds) / 86400));
  const years = Math.floor(days / 365);
  const months = Math.floor((days % 365) / 30);
  if (years > 0) return `${years}y ${months}m`;
  if (months > 0) return `${months}mo ${days % 30}d`;
  return `${days}d`;
}

function formatDuration(ms) {
  if (ms == null) return "—";
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}h ${min % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

// --- Ticket pool / numbering ------------------------------------------------

function ticketOverwrites(guild, ownerId) {
  const adminRole = guild.roles.cache.find((r) => r.name === ADMIN_ROLE);
  const me = guild.members.me;
  const ows = [
    { id: guild.id, type: OverwriteType.Role, deny: [ViewChannel] },
    {
      id: ownerId,
      type: OverwriteType.Member,
      allow: [ViewChannel, SendMessages, ReadMessageHistory],
      deny: [AttachFiles, EmbedLinks, AddReactions, CreatePublicThreads, SendVoiceMessages],
    },
    {
      id: me.id,
      type: OverwriteType.Member,
      allow: [
        ViewChannel, SendMessages, ReadMessageHistory, ManageChannels,
        EmbedLinks, AttachFiles, AddReactions, ManageMessages,
      ],
    },
  ];
  if (adminRole) {
    ows.push({
      id: adminRole.id,
      type: OverwriteType.Role,
      allow: [
        ViewChannel, SendMessages, ReadMessageHistory, AttachFiles,
        EmbedLinks, AddReactions, ManageMessages, CreatePublicThreads,
      ],
    });
  }
  return ows;
}

async function ensureTicketsCategory(guild) {
  const existing = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildCategory && c.name === TICKETS_CATEGORY
  );
  if (existing) return existing;
  const created = await guild.channels.create({
    name: TICKETS_CATEGORY,
    type: ChannelType.GuildCategory,
    reason: "Separate category for private ticket channels",
  });
  console.log(`Created category: ${TICKETS_CATEGORY}`);
  return created;
}

async function syncTicketPrivacy(guild) {
  const ticketsCategory = await ensureTicketsCategory(guild).catch(() => null);
  for (const ch of guild.channels.cache.values()) {
    if (!isTicketChannel(ch)) continue;
    const meta = ticketMetaCache.get(ch.id) ?? metaFromTopic(ch.topic);
    const ownerId = meta?.owner ?? ticketOwnerFromOverwrites(ch);
    if (!ownerId) continue;
    const parent = ticketsCategory && ch.parentId !== ticketsCategory.id ? ticketsCategory.id : ch.parentId;
    await ch
      .edit({ permissionOverwrites: ticketOverwrites(guild, ownerId), topic: TICKET_TOPIC_TEXT, ...(parent ? { parent } : {}) })
      .catch((e) => console.warn(`privacy sync failed for #${ch.name}: ${e.message}`));
  }
}

async function scanHighestTicketNumber(guild) {
  let max = 0;
  for (const ch of guild.channels.cache.values()) {
    if (!isTicketChannel(ch)) continue;
    const num = ticketNumFromName(ch.name) || ticketMetaCache.get(ch.id)?.num;
    if (num && /^\d+$/.test(num)) max = Math.max(max, Number(num));
  }
  const logChannel = findLogChannel(guild);
  if (logChannel) {
    let before;
    for (let page = 0; page < 10; page++) {
      const batch = await logChannel.messages
        .fetch({ limit: 100, ...(before ? { before } : {}) })
        .catch(() => null);
      if (!batch || batch.size === 0) break;
      for (const m of batch.values()) {
        for (const e of m.embeds || []) {
          if (e.title !== "Ticket Closed") continue;
          const v = e.fields?.find((f) => f.name === "Ticket")?.value || "";
          const mm = v.match(/#(\d+)/);
          if (mm) max = Math.max(max, Number(mm[1]));
        }
      }
      before = batch.last().id;
      if (batch.size < 100) break;
    }
  }
  highestTicketNumber = Math.max(highestTicketNumber, max);
  console.log(`Next ticket number: #${String(highestTicketNumber + 1).padStart(4, "0")}`);
}

// --- Reddit lookup ----------------------------------------------------------

const REDDIT_UA = "web:discord-ticket-bot:v1.0 (support ticket vetting)";
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REDDIT_HELPER = join(SCRIPT_DIR, "reddit_lookup.py");
const REDDIT_ENDPOINTS = [
  (u) => `https://www.reddit.com/user/${encodeURIComponent(u)}/about.json?raw_json=1`,
  (u) => `https://old.reddit.com/user/${encodeURIComponent(u)}/about.json?raw_json=1`,
  (u) => `https://api.reddit.com/user/${encodeURIComponent(u)}/about?raw_json=1`,
];

let redditToken = null;
let redditTokenExp = 0;

async function getRedditToken() {
  const id = process.env.REDDIT_CLIENT_ID;
  const secret = process.env.REDDIT_CLIENT_SECRET;
  if (!id || !secret) return null;
  if (redditToken && Date.now() < redditTokenExp - 60000) return redditToken;
  const res = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": REDDIT_UA,
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`token http ${res.status}`);
  const data = await res.json();
  redditToken = data.access_token;
  redditTokenExp = Date.now() + (Number(data.expires_in) || 3600) * 1000;
  return redditToken;
}

function lookupRedditViaCookies(username) {
  if (!process.env.REDDIT_SESSIONS) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "python3",
      [REDDIT_HELPER, username],
      { env: process.env, timeout: 15000, maxBuffer: 256 * 1024 },
      (err, stdout, stderr) => {
        const errTail = String(stderr || "").trim().split("\n").pop();
        if (errTail) console.warn(`reddit helper stderr: ${errTail.slice(0, 200)}`);
        try {
          const parsed = JSON.parse(String(stdout || "").trim());
          if (parsed && typeof parsed.status === "string") return resolve(parsed);
        } catch {}
        const reason = err ? (err.killed ? "helper timeout" : `helper ${err.code || "error"}`) : "helper bad output";
        resolve({ status: "unavailable", reason });
      }
    );
  });
}

function parseRedditAbout(json) {
  const d = json?.data;
  if (!d || d.is_suspended === true || !d.name) {
    return { status: "missing", reason: "suspended or missing" };
  }
  const createdUtc = Number(d.created_utc);
  const linkKarma = Number(d.link_karma ?? 0);
  const commentKarma = Number(d.comment_karma ?? 0);
  return {
    status: "ok",
    username: d.name,
    createdUtc,
    linkKarma,
    commentKarma,
    totalKarma: Number(d.total_karma ?? linkKarma + commentKarma),
  };
}

async function lookupReddit(username) {
  const headers = { "User-Agent": REDDIT_UA, Accept: "application/json" };
  let lastReason = "unknown";

  // Preferred: OAuth app-only token (works from cloud IPs that public JSON blocks).
  try {
    const token = await getRedditToken();
    if (token) {
      const res = await fetch(`https://oauth.reddit.com/user/${encodeURIComponent(username)}/about?raw_json=1`, {
        headers: { ...headers, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (res.status === 404) return { status: "missing", reason: "not found" };
      if (res.ok) return parseRedditAbout(await res.json());
      lastReason = `oauth http ${res.status}`;
    }
  } catch (err) {
    lastReason = `oauth ${err.name === "TimeoutError" ? "timeout" : err.message}`;
  }

  // Preferred on cloud IPs: authenticated reddit_session cookies + curl_cffi Chrome TLS.
  try {
    const cookieResult = await lookupRedditViaCookies(username);
    if (cookieResult) {
      if (cookieResult.status === "ok" || cookieResult.status === "missing") return cookieResult;
      lastReason = `cookies ${cookieResult.reason || "unavailable"}`;
    }
  } catch (err) {
    lastReason = `cookies ${err.message}`;
  }

  for (const build of REDDIT_ENDPOINTS) {
    try {
      const res = await fetch(build(username), { headers, signal: AbortSignal.timeout(5000) });
      if (res.status === 404) {
        return { status: "missing", reason: "not found" };
      }
      if (!res.ok) {
        lastReason = `http ${res.status}`;
        continue;
      }
      return parseRedditAbout(await res.json());
    } catch (err) {
      lastReason = err.name === "TimeoutError" ? "timeout" : err.message;
    }
  }
  console.warn(`reddit lookup unavailable for ${username}: ${lastReason}`);
  return { status: "unavailable", reason: lastReason };
}

function parseRedditProfile(raw) {
  const url = String(raw || "").trim();
  if (!url) return null;
  let u;
  try {
    u = new URL(url.startsWith("http") ? url : `https://${url}`);
  } catch {
    return null;
  }
  if (!/^(www\.|old\.|np\.|m\.)?reddit\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(?:u|user)\/([A-Za-z0-9_-]{2,30})(?:\/s\/[A-Za-z0-9]+)?\/?$/i);
  if (!m) return null;
  const username = m[1];
  return { username, url: `https://www.reddit.com/user/${username}/` };
}

// --- Panel + modal ----------------------------------------------------------

function buildPanelMessage() {
  const embed = new EmbedBuilder()
    .setTitle("🎫 Support Tickets")
    .setDescription(
      "Need help?\n\n" +
        "Click **Open Ticket** below to create a private ticket channel with the admin team.\n" +
        "You'll be asked for your **Reddit profile link** when opening a ticket."
    )
    .setColor(0x3498db);
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("ticket_open")
      .setLabel("Open Ticket")
      .setEmoji("🎫")
      .setStyle(ButtonStyle.Primary)
  );
  return { embeds: [embed], components: [row] };
}

async function ensurePanel(guild) {
  const panel = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildText && c.name === PANEL_CHANNEL
  );
  if (!panel) {
    console.warn(`Panel channel #${PANEL_CHANNEL} not found. Run setup-server.mjs first.`);
    return;
  }
  const recent = await panel.messages.fetch({ limit: 50 }).catch(() => null);
  const existing = recent?.find(
    (m) => m.author.id === client.user.id && m.components.some((r) => r.components.some((b) => b.customId === "ticket_open"))
  );
  if (existing) {
    await existing.edit(buildPanelMessage()).catch(() => {});
    console.log("Ticket panel refreshed.");
    return;
  }
  await panel.send(buildPanelMessage());
  console.log("Ticket panel posted.");
}

function buildTicketModal(prefill = "") {
  const input = new TextInputBuilder()
    .setCustomId("reddit_link")
    .setLabel("Reddit profile link")
    .setPlaceholder("https://www.reddit.com/user/your-username/")
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(200);
  if (prefill) input.setValue(prefill);
  return new ModalBuilder()
    .setCustomId("ticket_modal")
    .setTitle("Open Support Ticket")
    .addComponents(new ActionRowBuilder().addComponents(input));
}

async function findMemberRole(guild) {
  return (
    guild.roles.cache.find((r) => r.name === MEMBER_ROLE) ??
    (await guild.roles.fetch().then((rs) => rs.find((r) => r.name === MEMBER_ROLE)).catch(() => null))
  );
}

async function findVerifiedRole(guild) {
  return (
    guild.roles.cache.find((r) => r.name === VERIFIED_ROLE) ??
    (await guild.roles.fetch().then((rs) => rs.find((r) => r.name === VERIFIED_ROLE)).catch(() => null))
  );
}

async function grantVerifiedRoles(guild, member, reason = "Verified via support ticket") {
  const memberRole = await findMemberRole(guild);
  const verifiedRole = await findVerifiedRole(guild);
  const rolesToAdd = [];
  if (memberRole && !member.roles.cache.has(memberRole.id)) rolesToAdd.push(memberRole.id);
  if (verifiedRole && !member.roles.cache.has(verifiedRole.id)) rolesToAdd.push(verifiedRole.id);
  if (!rolesToAdd.length) return;
  await member.roles.add(rolesToAdd, reason).catch((e) => {
    console.warn(`Verified role grant failed for ${member.user.tag}: ${e.message}`);
  });
}

async function syncVerifiedRoles(guild) {
  const memberRole = await findMemberRole(guild);
  const verifiedRole = await findVerifiedRole(guild);
  if (!memberRole || !verifiedRole) {
    if (!verifiedRole) console.warn(`Role "${VERIFIED_ROLE}" not found — run setup-server.mjs.`);
    return;
  }
  const members = await guild.members.fetch().catch(() => guild.members.cache);
  const missing = [...members.values()].filter(
    (m) => !m.user.bot && m.roles.cache.has(memberRole.id) && !m.roles.cache.has(verifiedRole.id)
  );
  for (const member of missing) {
    await member.roles.add(verifiedRole, "Verified role sync").catch((e) => {
      console.warn(`Verified role sync failed for ${member.user.tag}: ${e.message}`);
    });
    await sleep(250);
  }
  if (missing.length) console.log(`Verified role synced for ${missing.length} member(s).`);
}

async function sendWelcome(member) {
  const guild = member.guild;
  const channel = await findWelcomeChannel(guild);
  if (!channel) {
    console.warn(`Welcome channel #${WELCOME_CHANNEL} not found.`);
    return false;
  }
  const byName = (name) =>
    guild.channels.cache.find((c) => c.type === ChannelType.GuildText && c.name.toLowerCase() === name) ?? null;
  const rules = byName("rules");
  const general = byName("general");
  const offTopic = byName("off-topic");
  const ticketPanel = byName(PANEL_CHANNEL);
  const lines = [
    `Hey ${member}, welcome to **Sidehustle Hub**!`,
    "",
    rules
      ? `Head to <#${rules.id}> and click **Agree to Rules** to unlock the community channels.`
      : "Head to #rules and click **Agree to Rules** to unlock the community channels.",
    `Once verified, chat in ${general ? `<#${general.id}>` : "#general"} or ${offTopic ? `<#${offTopic.id}>` : "#off-topic"} — and open a private ticket${ticketPanel ? ` from <#${ticketPanel.id}>` : " from #create-ticket"} whenever you need help.`,
  ];
  const embed = new EmbedBuilder()
    .setTitle("Welcome to Sidehustle Hub!")
    .setDescription(lines.join("\n"))
    .setColor(0x3498db)
    .setTimestamp();
  await channel.send({
    content: `${member}`,
    embeds: [embed],
    allowedMentions: { parse: [], users: [member.id] },
  });
  return true;
}

async function handleRulesAccept(interaction) {
  const guild = interaction.guild;
  const member = (await guild.members.fetch(interaction.user.id).catch(() => null)) ?? interaction.member;
  const role = await findMemberRole(guild);
  if (!role) {
    return interaction.reply({ content: "Member role is not configured. Ping an admin.", flags: MessageFlags.Ephemeral });
  }
  const verifiedRole = await findVerifiedRole(guild);
  const rolesToAdd = [];
  if (!member.roles.cache.has(role.id)) rolesToAdd.push(role.id);
  if (verifiedRole && !member.roles.cache.has(verifiedRole.id)) rolesToAdd.push(verifiedRole.id);
  if (!rolesToAdd.length) {
    return interaction.reply({ content: "You already agreed to the rules — you're all set.", flags: MessageFlags.Ephemeral });
  }
  try {
    await member.roles.add(rolesToAdd, "Accepted server rules");
  } catch (err) {
    console.warn(`Rules accept role add failed for ${interaction.user.tag}: ${err.message}`);
    return interaction.reply({ content: "Could not assign the Member role. Ping an admin.", flags: MessageFlags.Ephemeral });
  }
  const embed = new EmbedBuilder()
    .setTitle("Member Verified")
    .setColor(0x2ecc71)
    .addFields(
      { name: "Member", value: `${interaction.user} (${interaction.user.tag})`, inline: true },
      { name: "User ID", value: interaction.user.id, inline: true }
    )
    .setTimestamp();
  await sendModLog(guild, embed);
  return interaction.reply({
    content: "Rules accepted — welcome to Sidehustle Hub. You now have access to the community channels.",
    flags: MessageFlags.Ephemeral,
  });
}

async function getUnverifiedMembers(guild) {
  const memberRole = await findMemberRole(guild);
  const members = await guild.members.fetch().catch(() => guild.members.cache);
  if (!memberRole) return [];
  return [...members.values()]
    .filter(
      (m) =>
        !m.user.bot &&
        !m.roles.cache.has(memberRole.id) &&
        !isStaff(m)
    )
    .sort((a, b) => (a.joinedTimestamp ?? 0) - (b.joinedTimestamp ?? 0));
}

async function handleUnverified(interaction) {
  if (!isStaff(interaction.member)) {
    return interaction.reply({ content: "Staff only.", flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const guild = interaction.guild;
  const list = await getUnverifiedMembers(guild);
  const rules = findTextChannel(guild, RULES_CHANNEL);
  if (!list.length) {
    return interaction.editReply({ content: "Everyone has agreed to the rules — no unverified members." });
  }
  const mentions = list.map((m) => `<@${m.id}>`);
  const shown = mentions.slice(0, 60).join(" ");
  const rawMentions = cut(mentions.slice(0, 150).join(" "), 1800);
  const embed = new EmbedBuilder()
    .setTitle("Unverified Members")
    .setColor(0xf1c40f)
    .setDescription(
      `**${list.length}** member${list.length === 1 ? "" : "s"} haven't clicked **Agree to Rules** yet:\n\n${shown}` +
        (list.length > 60 ? `\n…and ${list.length - 60} more.` : "") +
        `\n\n**Copy-paste mentions**\n\`\`\`\n${rawMentions}\n\`\`\``
    )
    .setFooter({ text: `Use /nudge to DM all of them${rules ? ` • #rules: ${rules.id}` : ""}` })
    .setTimestamp();
  return interaction.editReply({ embeds: [embed] });
}

async function handleVerified(interaction) {
  if (!isStaff(interaction.member)) {
    return interaction.reply({ content: "Staff only.", flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const guild = interaction.guild;
  const memberRole = await findMemberRole(guild);
  if (!memberRole) {
    return interaction.editReply({ content: "Member role is not configured." });
  }
  const members = await guild.members.fetch().catch(() => guild.members.cache);
  const list = [...members.values()]
    .filter((m) => !m.user.bot && m.roles.cache.has(memberRole.id))
    .sort((a, b) => (a.joinedTimestamp ?? 0) - (b.joinedTimestamp ?? 0));
  if (!list.length) {
    return interaction.editReply({ content: "No members have the **Member** role yet." });
  }
  const mentions = list.map((m) => `<@${m.id}>`);
  const shown = mentions.slice(0, 60).join(" ");
  const rawMentions = cut(mentions.slice(0, 150).join(" "), 1800);
  const embed = new EmbedBuilder()
    .setTitle("Verified Members (Member role)")
    .setColor(0x2ecc71)
    .setDescription(
      `**${list.length}** member${list.length === 1 ? "" : "s"} have clicked **Agree to Rules** (Member role):\n\n${shown}` +
        (list.length > 60 ? `\n…and ${list.length - 60} more.` : "") +
        `\n\n**Copy-paste mentions**\n\`\`\`\n${rawMentions}\n\`\`\``
    )
    .setFooter({ text: "Role name is Member — use /unverified for the opposite list" })
    .setTimestamp();
  return interaction.editReply({ embeds: [embed] });
}

async function handleNudge(interaction) {
  if (!isAdmin(interaction.member)) {
    return interaction.reply({ content: "Admin only.", flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const guild = interaction.guild;
  const list = await getUnverifiedMembers(guild);
  if (!list.length) {
    return interaction.editReply({ content: "Everyone has agreed to the rules — nothing to send." });
  }
  const rules = findTextChannel(guild, RULES_CHANNEL);
  let inviteLink = null;
  if (rules) {
    const invite = await rules
      .createInvite({ maxAge: 0, maxUses: 0, unique: false, reason: "Unverified member rules reminder" })
      .catch((e) => {
        console.warn("rules invite create failed:", e.message);
        return null;
      });
    if (invite) inviteLink = `https://discord.gg/${invite.code}`;
    else inviteLink = `https://discord.com/channels/${guild.id}/${rules.id}`;
  }
  const lines = [
    "Hey! You're in **Sidehustle Hub** but haven't accepted the rules yet.",
    rules
      ? `Please open <#${rules.id}> and click **Agree to Rules** so you can chat in the community and open support tickets.`
      : "Please open #rules and click **Agree to Rules** so you can chat and open support tickets.",
  ];
  if (inviteLink) lines.push(inviteLink);
  const content = lines.join("\n");
  const sent = [];
  const failed = [];
  for (const member of list) {
    try {
      await member.send({ content, allowedMentions: { parse: [] } });
      sent.push(member.id);
    } catch {
      failed.push(member.id);
    }
    await sleep(400);
  }
  const parts = [`Sent reminder DM to **${sent.length}** unverified member${sent.length === 1 ? "" : "s"}.`];
  if (failed.length) {
    parts.push(
      `Couldn't DM **${failed.length}** (closed DMs): ${cut(failed.map((id) => `<@${id}>`).join(" "), 1800)}\nMention them in ${rules ? `<#${rules.id}>` : "#rules"} to reach them.`
    );
  }
  return interaction.editReply({ content: cut(parts.join("\n\n"), 4000) });
}

async function syncKarmaRole(guild, member, totalKarma) {
  const fresh = (await guild.members.fetch(member.id).catch(() => null)) ?? member;
  member = fresh;
  const eligible = KARMA_ROLES.filter((tier) => totalKarma >= tier.min).pop() ?? null;
  const roles = await guild.roles.fetch().catch(() => null);
  if (!roles) return;
  const target = eligible ? roles.find((r) => r.name === eligible.name) ?? null : null;
  if (eligible && !target) {
    console.warn(`Karma role "${eligible.name}" not found.`);
  }
  const otherIds = KARMA_ROLES.filter((tier) => tier.name !== eligible?.name)
    .map((tier) => roles.find((r) => r.name === tier.name)?.id)
    .filter(Boolean);
  const removeIds = member.roles.cache.filter((r) => otherIds.includes(r.id)).map((r) => r.id);
  try {
    if (target && !member.roles.cache.has(target.id)) {
      await member.roles.add(target, `Reddit karma ${totalKarma}`);
      console.log(`Assigned karma role "${target.name}" to ${member.user.tag} (${totalKarma} karma)`);
    }
    if (removeIds.length) {
      await member.roles.remove(removeIds, `Reddit karma tier updated (${totalKarma})`);
    }
  } catch (err) {
    console.warn(`Karma role sync failed for ${member.user.tag}: ${err.message}`);
  }
}

async function buildTranscript(channel) {
  const collected = [];
  let before;
  for (let i = 0; i < 5; i++) {
    const batch = await channel.messages
      .fetch({ limit: 100, ...(before ? { before } : {}) })
      .catch(() => null);
    if (!batch || batch.size === 0) break;
    collected.push(...batch.values());
    before = batch.last().id;
    if (batch.size < 100) break;
  }
  collected.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const lines = collected.map((m) => {
    const when = new Date(m.createdTimestamp).toISOString();
    const body = (m.cleanContent || "").replace(/\r?\n/g, " ");
    const atts = m.attachments.size
      ? " [attachments: " + [...m.attachments.values()].map((a) => a.url).join(", ") + "]"
      : "";
    return `[${when}] ${m.author.tag}: ${body}${atts}`;
  });
  return { text: lines.join("\n") || "(no messages)", count: collected.length };
}

async function openTicketButton(interaction) {
  const existing = findOpenTicketForUser(interaction.guild, interaction.user.id);
  if (existing) {
    return interaction.reply({ content: `You already have an open ticket: <#${existing.id}>`, flags: MessageFlags.Ephemeral });
  }
  return interaction.showModal(buildTicketModal());
}

async function createTicketFromModal(interaction, redditRaw) {
  const parsed = parseRedditProfile(redditRaw);
  if (!parsed) {
    try {
      return await interaction.showModal(buildTicketModal(String(redditRaw || "").slice(0, 200)));
    } catch {
      return interaction.reply({
        content: "Invalid Reddit profile link. Click **Open Ticket** and use a link like `https://www.reddit.com/user/yourname/`.",
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  const guild = interaction.guild;
  const member = interaction.member;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const existing = findOpenTicketForUser(guild, member.id);
  if (existing) {
    return interaction.editReply({ content: `You already have an open ticket: <#${existing.id}>` });
  }

  await grantVerifiedRoles(guild, member, "Opened support ticket");

  const lookup = await lookupReddit(parsed.username);
  if (lookup.status === "ok") {
    await syncKarmaRole(guild, member, lookup.totalKarma).catch(() => {});
  }
  if (lookup.status === "missing") {
    const retry = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("ticket_open").setLabel("Try Again").setStyle(ButtonStyle.Secondary)
    );
    return interaction.editReply({
      content: `The Reddit account **u/${parsed.username}** doesn't exist or is suspended. Check the link and try again.`,
      components: [retry],
    });
  }

  const category = await ensureTicketsCategory(guild);

  const ticketNumber = ++highestTicketNumber;
  const numStr = String(ticketNumber).padStart(4, "0");

  const channel = await guild.channels.create({
    name: `ticket-${numStr}-${sanitizeName(member.user.username)}`,
    type: ChannelType.GuildText,
    parent: category?.id,
    topic: TICKET_TOPIC_TEXT,
    permissionOverwrites: ticketOverwrites(guild, member.id),
    reason: `Ticket #${numStr} opened by ${member.user.tag}`,
  });

  const autoAdmin = await pickAutoClaimAdmin(guild).catch(() => null);
  await saveTicketMeta(guild, channel.id, {
    channel: channel.id,
    owner: member.id,
    num: numStr,
    reddit: parsed.url,
    redditname: lookup.status === "ok" ? lookup.username : null,
    redditcreated: lookup.status === "ok" ? String(lookup.createdUtc) : null,
    redditkarma: lookup.status === "ok" ? String(lookup.totalKarma) : null,
    claimed: autoAdmin ? autoAdmin.id : null,
    claimedat: autoAdmin ? String(Math.floor(Date.now() / 1000)) : null,
  });

  const displayName = lookup.status === "ok" ? lookup.username : parsed.username;
  const embed = new EmbedBuilder()
    .setTitle(`Support Ticket #${numStr}`)
    .setDescription(
      `Hello ${member}, thanks for reaching out.\n\n` +
        "Only you and the admin team can see this channel. Please describe your issue in detail."
    )
    .addFields({
      name: "Reddit Profile",
      value: `[u/${displayName}](${parsed.url})`,
      inline: false,
    });
  if (lookup.status === "ok") {
    embed.addFields(
      {
        name: "Account Age",
        value: `${formatAge(lookup.createdUtc)} · joined <t:${lookup.createdUtc}:D>`,
        inline: true,
      },
      {
        name: "Karma",
        value: `${lookup.totalKarma.toLocaleString()} total (${lookup.linkKarma.toLocaleString()} post · ${lookup.commentKarma.toLocaleString()} comment)`,
        inline: true,
      }
    );
  } else {
    embed.addFields({
      name: "Reddit Lookup",
      value: "Could not verify right now — check the profile manually.",
      inline: false,
    });
  }
  embed.setColor(0x3498db).setTimestamp();

  const claimButton = new ButtonBuilder()
    .setCustomId(`ticket_claim:${channel.id}`)
    .setLabel(autoAdmin ? "Claimed" : "Claim")
    .setStyle(autoAdmin ? ButtonStyle.Secondary : ButtonStyle.Success);
  if (autoAdmin) claimButton.setDisabled(true);
  const row = new ActionRowBuilder().addComponents(
    claimButton,
    new ButtonBuilder().setCustomId(`ticket_close:${channel.id}`).setLabel("Close").setStyle(ButtonStyle.Danger)
  );

  await channel.send({
    content: `${member} — the admin team has been notified.`,
    embeds: [embed],
    components: [row],
  });
  if (autoAdmin) {
    await channel.send(`${autoAdmin} claimed this ticket.`);
    console.log(`Auto-claimed #${numStr} by ${autoAdmin.user.tag}`);
  }

  return interaction.editReply({ content: `Ticket #${numStr} opened: <#${channel.id}>` });
}

// --- Claim / close ----------------------------------------------------------

async function claimTicket(interaction) {
  const channelId = interaction.customId.split(":")[1];
  const guild = interaction.guild;
  const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  if (!channel) {
    return interaction.reply({ content: "Ticket channel no longer exists.", flags: MessageFlags.Ephemeral });
  }
  if (!isAdmin(interaction.member)) {
    return interaction.reply({ content: "Only admins can claim tickets.", flags: MessageFlags.Ephemeral });
  }
  const meta = (await ensureTicketMeta(guild, channel)) || {
    channel: channel.id,
    owner: ticketOwnerFromOverwrites(channel),
    num: ticketNumFromName(channel.name),
  };
  if (meta.claimed) {
    return interaction.reply({ content: `Already claimed by <@${meta.claimed}>.`, flags: MessageFlags.Ephemeral });
  }
  meta.claimed = interaction.user.id;
  meta.claimedat = String(Math.floor(Date.now() / 1000));
  await saveTicketMeta(guild, channel.id, meta);
  if (channel.topic !== TICKET_TOPIC_TEXT) await channel.setTopic(TICKET_TOPIC_TEXT).catch(() => {});
  await disableClaimButton(channel, channel.id);
  await channel.send(`${interaction.user} claimed this ticket.`);
  return interaction.reply({ content: "You claimed this ticket.", flags: MessageFlags.Ephemeral });
}

async function closeConfirmPrompt(interaction) {
  const channelId = interaction.customId.split(":")[1];
  const channel = interaction.guild.channels.cache.get(channelId);
  if (!channel) {
    return interaction.reply({ content: "Ticket channel no longer exists.", flags: MessageFlags.Ephemeral });
  }
  const meta = await ensureTicketMeta(interaction.guild, channel);
  const ownerId = meta?.owner ?? ticketOwnerFromOverwrites(channel);
  const allowed = isAdmin(interaction.member) || interaction.user.id === ownerId;
  if (!allowed) {
    return interaction.reply({ content: "Only an admin or the ticket owner can close this ticket.", flags: MessageFlags.Ephemeral });
  }
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`ticket_close_confirm:${channelId}`)
      .setLabel("Confirm Close")
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId("ticket_close_cancel")
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Secondary)
  );
  return interaction.reply({
    content: "Close this ticket? A transcript will be saved to the admin logs and the channel deleted.",
    components: [row],
    flags: MessageFlags.Ephemeral,
  });
}

async function closeTicket(interaction) {
  const channelId = interaction.customId.split(":")[1];
  const guild = interaction.guild;
  const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  if (!channel) {
    return interaction.update({ content: "Ticket channel no longer exists.", components: [] });
  }
  const meta = await ensureTicketMeta(guild, channel);
  const ownerId = meta?.owner ?? ticketOwnerFromOverwrites(channel);
  const allowed = isAdmin(interaction.member) || interaction.user.id === ownerId;
  if (!allowed) {
    return interaction.reply({ content: "Not allowed.", flags: MessageFlags.Ephemeral });
  }
  await interaction.update({ content: "Closing ticket and saving transcript...", components: [] });

  const { text, count } = await buildTranscript(channel);
  const logChannel = findLogChannel(guild);
  if (logChannel) {
    const num = meta?.num || ticketNumFromName(channel.name) || "0000";
    const claimedId = meta?.claimed;
    const claimedAt = Number(meta?.claimedat || 0) * 1000;
    const redditUrl = meta?.reddit || null;
    const rName = meta?.redditname;
    const rCreated = meta?.redditcreated;
    const rKarma = meta?.redditkarma;
    let redditAccount = "not verified";
    try {
      if (rName && rCreated && rKarma) {
        redditAccount = `u/${rName} · joined <t:${rCreated}:D> · ${Number(rKarma).toLocaleString()} karma`;
      }
    } catch {}

    const closedAt = Date.now();
    const embed = new EmbedBuilder()
      .setTitle("Ticket Closed")
      .addFields(
        { name: "Ticket", value: `#${num}`, inline: true },
        { name: "Owner", value: ownerId ? `<@${ownerId}>` : "unknown", inline: true },
        { name: "Opened", value: unixTs(channel.createdTimestamp), inline: true },
        { name: "Claimed by", value: claimedId ? `<@${claimedId}>` : "Unclaimed", inline: true },
        { name: "Claimed at", value: claimedAt ? unixTs(claimedAt) : "—", inline: true },
        { name: "Closed by", value: `<@${interaction.user.id}>`, inline: true },
        { name: "Closed at", value: unixTs(closedAt), inline: true },
        { name: "Messages", value: String(count), inline: true },
        { name: "Reddit Profile", value: redditUrl || "not provided", inline: false },
        { name: "Reddit Account", value: redditAccount, inline: false }
      )
      .setColor(0xe74c3c)
      .setTimestamp(closedAt);
    const file = new AttachmentBuilder(Buffer.from(text, "utf8"), {
      name: `transcript-${channel.name}-${Date.now()}.txt`,
    });
    await logChannel.send({ embeds: [embed], files: [file] }).catch((e) => console.warn("log send failed:", e.message));
  }
  await channel.delete(`Ticket closed by ${interaction.user.tag}`).catch((e) => console.warn("delete failed:", e.message));
  await deleteTicketMeta(guild, channelId);
}

// --- /stats -----------------------------------------------------------------

async function collectClosedTickets(guild) {
  const logChannel = findLogChannel(guild);
  const closed = [];
  if (!logChannel) return closed;
  let before;
  for (let page = 0; page < 10; page++) {
    const batch = await logChannel.messages
      .fetch({ limit: 100, ...(before ? { before } : {}) })
      .catch(() => null);
    if (!batch || batch.size === 0) break;
    for (const m of batch.values()) {
      for (const e of m.embeds || []) {
        if (e.title !== "Ticket Closed") continue;
        const field = (name) => e.fields?.find((f) => f.name === name)?.value || "";
        const at = (name) => {
          const mm = field(name).match(/<t:(\d+):/);
          return mm ? Number(mm[1]) * 1000 : null;
        };
        const uid = (name) => {
          const mm = field(name).match(/<@!?(\d+)>/);
          return mm ? mm[1] : null;
        };
        closed.push({
          openedAt: at("Opened"),
          claimedById: uid("Claimed by"),
          claimedAt: at("Claimed at"),
          closedById: uid("Closed by"),
          closedAt: at("Closed at") ?? m.createdTimestamp,
        });
      }
    }
    before = batch.last().id;
    if (batch.size < 100) break;
  }
  return closed;
}

async function handleStats(interaction) {
  if (!isStaff(interaction.member)) {
    return interaction.reply({ content: "Staff only.", flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const guild = interaction.guild;
  const open = guild.channels.cache.filter((c) => isTicketChannel(c)).size;
  const closed = await collectClosedTickets(guild);
  const now = Date.now();
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const closedToday = closed.filter((t) => t.closedAt >= startOfDay.getTime()).length;
  const closedWeek = closed.filter((t) => t.closedAt >= now - 7 * 86400000).length;
  const mean = (arr) => (arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null);
  const avgClaim = mean(
    closed.filter((t) => t.claimedAt && t.openedAt).map((t) => t.claimedAt - t.openedAt).filter((d) => d >= 0)
  );
  const avgClose = mean(
    closed.filter((t) => t.closedAt && t.openedAt).map((t) => t.closedAt - t.openedAt).filter((d) => d >= 0)
  );

  const staffMap = new Map();
  for (const t of closed) {
    if (t.claimedById) {
      const e = staffMap.get(t.claimedById) || { claimed: 0, closed: 0 };
      e.claimed++;
      staffMap.set(t.claimedById, e);
    }
    if (t.closedById) {
      const e = staffMap.get(t.closedById) || { claimed: 0, closed: 0 };
      e.closed++;
      staffMap.set(t.closedById, e);
    }
  }
  const leaderboard =
    [...staffMap.entries()]
      .sort((a, b) => b[1].claimed + b[1].closed - (a[1].claimed + a[1].closed))
      .slice(0, 10)
      .map(([id, s]) => `<@${id}> — claimed ${s.claimed} · closed ${s.closed}`)
      .join("\n") || "No closed tickets yet";

  const embed = new EmbedBuilder()
    .setTitle("Ticket Stats")
    .setColor(0x3498db)
    .addFields(
      { name: "Open tickets", value: String(open), inline: true },
      { name: "Closed today", value: String(closedToday), inline: true },
      { name: "Closed (7d)", value: String(closedWeek), inline: true },
      { name: "Avg claim time", value: formatDuration(avgClaim), inline: true },
      { name: "Avg close time", value: formatDuration(avgClose), inline: true },
      { name: "Staff", value: leaderboard, inline: false }
    )
    .setTimestamp();
  return interaction.editReply({ embeds: [embed] });
}

// --- /userinfo --------------------------------------------------------------

async function handleUserInfo(interaction) {
  if (!isStaff(interaction.member)) {
    return interaction.reply({ content: "Staff only.", flags: MessageFlags.Ephemeral });
  }
  const user = interaction.options.getUser("user") ?? interaction.user;
  const member = await interaction.guild.members.fetch(user.id).catch(() => null);
  if (!member) {
    return interaction.reply({ content: "That user is not in this server.", flags: MessageFlags.Ephemeral });
  }
  const roles = member.roles.cache
    .filter((r) => r.id !== interaction.guild.id)
    .sort((a, b) => b.position - a.position)
    .map((r) => `<@&${r.id}>`);
  const accountSec = Math.floor(member.user.createdTimestamp / 1000);
  const joinedSec = member.joinedTimestamp ? Math.floor(member.joinedTimestamp / 1000) : null;
  const fields = [
    { name: "User", value: `${member.user} (${member.user.tag})`, inline: true },
    { name: "ID", value: member.id, inline: true },
    { name: "Bot", value: member.user.bot ? "Yes" : "No", inline: true },
    { name: "Account created", value: `<t:${accountSec}:F> (<t:${accountSec}:R>)`, inline: false },
    {
      name: "Joined server",
      value: joinedSec ? `<t:${joinedSec}:F> (<t:${joinedSec}:R>)` : "Unknown",
      inline: false,
    },
    { name: "Top role", value: roles[0] ?? "None", inline: true },
    { name: "Roles", value: cut(roles.join(" ") || "None"), inline: false },
  ];
  if (member.nickname) fields.splice(1, 0, { name: "Nickname", value: member.nickname, inline: true });
  const embed = new EmbedBuilder()
    .setTitle(`User Info — ${member.user.username}`)
    .setThumbnail(member.user.displayAvatarURL({ size: 256 }))
    .setColor(member.displayColor || 0x3498db)
    .addFields(fields)
    .setTimestamp();
  return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

// --- /purge -----------------------------------------------------------------

async function handlePurge(interaction) {
  if (!isAdmin(interaction.member)) {
    return interaction.reply({ content: "Admin only.", flags: MessageFlags.Ephemeral });
  }
  const amount = interaction.options.getInteger("amount", true);
  const target = interaction.options.getChannel("channel") ?? interaction.channel;
  if (!target || typeof target.bulkDelete !== "function") {
    return interaction.reply({ content: "Pick a standard text channel.", flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const cutoff = Date.now() - 14 * 86400000;
  let remaining = amount;
  let deletedTotal = 0;
  let skippedOld = 0;
  let errorText = null;
  while (remaining > 0) {
    const fetched = await target.messages
      .fetch({ limit: Math.min(remaining, 100) })
      .catch((err) => {
        errorText = err.message;
        return null;
      });
    if (!fetched || fetched.size === 0) break;
    const young = fetched.filter((m) => m.createdTimestamp > cutoff);
    skippedOld += fetched.size - young.size;
    if (young.size === 0) break;
    const deleted = await target.bulkDelete(young, true).catch((err) => {
      errorText = err.message;
      return null;
    });
    if (!deleted || deleted.size === 0) break;
    deletedTotal += deleted.size;
    remaining -= deleted.size;
  }

  const embed = new EmbedBuilder()
    .setTitle("Messages Purged")
    .setColor(0xe74c3c)
    .addFields(
      { name: "Admin", value: `${interaction.user} (${interaction.user.tag})`, inline: true },
      { name: "Channel", value: `<#${target.id}>`, inline: true },
      { name: "Requested", value: String(amount), inline: true },
      { name: "Deleted", value: String(deletedTotal), inline: true }
    )
    .setTimestamp();
  if (skippedOld) embed.addFields({ name: "Skipped", value: `${skippedOld} older than 14 days`, inline: true });
  await sendModLog(interaction.guild, embed);

  const parts = [`Deleted **${deletedTotal}** message${deletedTotal === 1 ? "" : "s"} from <#${target.id}>.`];
  if (skippedOld) parts.push(`Skipped ${skippedOld} message${skippedOld === 1 ? "" : "s"} older than 14 days (Discord bulk-delete limit).`);
  if (errorText) parts.push(`Stopped early: ${errorText}`);
  return interaction.editReply({ content: parts.join("\n") });
}

// --- Events -----------------------------------------------------------------

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand() && interaction.commandName === "stats") {
      return await handleStats(interaction);
    }
    if (interaction.isChatInputCommand() && interaction.commandName === "userinfo") {
      return await handleUserInfo(interaction);
    }
    if (interaction.isChatInputCommand() && interaction.commandName === "purge") {
      return await handlePurge(interaction);
    }
    if (interaction.isChatInputCommand() && interaction.commandName === "unverified") {
      return await handleUnverified(interaction);
    }
    if (interaction.isChatInputCommand() && interaction.commandName === "verified") {
      return await handleVerified(interaction);
    }
    if (interaction.isChatInputCommand() && interaction.commandName === "nudge") {
      return await handleNudge(interaction);
    }
    if (interaction.isChatInputCommand() && interaction.commandName === "wallet") {
      return await handleWallet(interaction);
    }
    if (interaction.isChatInputCommand() && interaction.commandName === "addcoins") {
      return await handleCoinAdjust(interaction, 1);
    }
    if (interaction.isChatInputCommand() && interaction.commandName === "removecoins") {
      return await handleCoinAdjust(interaction, -1);
    }
    if (interaction.isChatInputCommand() && interaction.commandName === "topcoins") {
      return await handleTopCoins(interaction);
    }
    if (interaction.isModalSubmit() && interaction.customId === "ticket_modal") {
      const redditLink = interaction.fields.getTextInputValue("reddit_link");
      return await createTicketFromModal(interaction, redditLink);
    }
    if (!interaction.isButton()) return;
    if (interaction.customId === RULES_AGREE_ID) return await handleRulesAccept(interaction);
    if (interaction.customId === "ticket_open") return await openTicketButton(interaction);
    if (interaction.customId.startsWith("ticket_claim:")) return await claimTicket(interaction);
    if (interaction.customId.startsWith("ticket_close:")) return await closeConfirmPrompt(interaction);
    if (interaction.customId.startsWith("ticket_close_confirm:")) return await closeTicket(interaction);
    if (interaction.customId === "ticket_close_cancel") {
      return await interaction.update({ content: "Cancelled.", components: [] });
    }
  } catch (err) {
    console.error("interaction error:", err);
    const payload = { content: "Something went wrong handling that action.", flags: MessageFlags.Ephemeral };
    try {
      if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
      else await interaction.reply(payload);
    } catch {}
  }
});

client.on(Events.GuildMemberAdd, async (member) => {
  if (member.user.bot) return;
  console.log(`Member joined: ${member.user.tag} — awaiting rules verification`);
  try {
    const sent = await sendWelcome(member);
    if (sent) console.log(`Welcome sent for ${member.user.tag} in #${WELCOME_CHANNEL}`);
  } catch (err) {
    console.warn(`Failed to send welcome for ${member.user.tag}: ${err.message}`);
  }
  try {
    await checkMemberMilestone(member.guild);
  } catch (err) {
    console.warn(`Milestone check failed: ${err.message}`);
  }
});

client.on(Events.GuildMemberAdd, async (member) => {
  if (member.user.bot) return;
  const accountAge = Date.now() - member.user.createdTimestamp;
  const embed = new EmbedBuilder()
    .setTitle("Member Joined")
    .setColor(0x2ecc71)
    .addFields(
      { name: "Member", value: `${member} (${member.user.tag})`, inline: true },
      { name: "User ID", value: member.id, inline: true },
      {
        name: "Account created",
        value: `${unixTs(member.user.createdTimestamp)}${accountAge < 7 * 86400000 ? " (new account)" : ""}`,
        inline: true,
      },
      { name: "Member count", value: String(member.guild.memberCount), inline: true }
    )
    .setTimestamp();
  await sendModLog(member.guild, embed);
});

client.on(Events.GuildMemberAdd, async (member) => {
  await updateMemberCount(member.guild).catch((e) => console.warn("member count update failed:", e.message));
});

client.on(Events.GuildMemberRemove, async (member) => {
  await updateMemberCount(member.guild).catch((e) => console.warn("member count update failed:", e.message));
  if (member.user.bot) return;
  const roles = member.roles?.cache
    ? member.roles.cache.filter((r) => r.id !== member.guild.id).map((r) => `<@&${r.id}>`).join(" ")
    : "";
  const embed = new EmbedBuilder()
    .setTitle("Member Left")
    .setColor(0xe74c3c)
    .addFields(
      { name: "Member", value: `${member.user.tag} (${member.id})`, inline: true },
      {
        name: "Joined",
        value: member.joinedTimestamp ? unixTs(member.joinedTimestamp) : "Unknown",
        inline: true,
      },
      { name: "Roles", value: cut(roles || "None"), inline: false }
    )
    .setTimestamp();
  await sendModLog(member.guild, embed);
});

client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
  const added = newMember.roles.cache.filter(
    (r) => r.id !== newMember.guild.id && !oldMember.roles.cache.has(r.id)
  );
  const removed = oldMember.roles.cache.filter(
    (r) => r.id !== newMember.guild.id && !newMember.roles.cache.has(r.id)
  );
  const nicknameChanged = oldMember.nickname !== newMember.nickname;
  if (!added.size && !removed.size && !nicknameChanged) return;
  const fields = [
    { name: "Member", value: `${newMember} (${newMember.user.tag})`, inline: true },
    { name: "User ID", value: newMember.id, inline: true },
  ];
  if (added.size) fields.push({ name: "Roles added", value: cut(added.map((r) => `<@&${r.id}>`).join(" ")), inline: false });
  if (removed.size) fields.push({ name: "Roles removed", value: cut(removed.map((r) => `<@&${r.id}>`).join(" ")), inline: false });
  if (nicknameChanged) {
    fields.push({
      name: "Nickname",
      value: cut(`${oldMember.nickname ?? oldMember.user.username} -> ${newMember.nickname ?? newMember.user.username}`),
      inline: false,
    });
  }
  const embed = new EmbedBuilder().setTitle("Member Updated").setColor(0x3498db).addFields(fields).setTimestamp();
  await sendModLog(newMember.guild, embed);
});

client.on(Events.MessageCreate, async (message) => {
  if (!message.guild || message.author?.bot) return;
  if (message.channel?.name?.toLowerCase() !== PROOF_CHANNEL) return;
  const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (isAdmin(member)) return;
  const hasMedia = message.attachments.size > 0 || message.stickers.size > 0;
  if (hasMedia) return;
  await message.delete().catch(() => {});
  const notice = await message.channel
    .send({
      content: `${message.author}, \`#${PROOF_CHANNEL}\` is media only — text-only messages are removed.`,
      allowedMentions: { parse: [], users: [message.author.id] },
    })
    .catch(() => null);
  if (notice) setTimeout(() => notice.delete().catch(() => {}), 5000);
});

client.on(Events.MessageDelete, async (message) => {
  if (!message.guild) return;
  if (message.channel?.name?.toLowerCase() === MOD_LOG_CHANNEL) return;
  if (message.author?.bot) return;
  const author = message.author
    ? `${message.author} (${message.author.tag ?? message.author.id})`
    : "Unknown";
  const fields = [
    { name: "Author", value: cut(author, 256), inline: true },
    { name: "Channel", value: message.channel ? `<#${message.channel.id}>` : "Unknown", inline: true },
    {
      name: "Content",
      value: cut(message.content || (message.partial ? "(uncached message)" : "(no text content)")),
      inline: false,
    },
  ];
  if (message.attachments?.size) {
    fields.push({ name: "Attachments", value: String(message.attachments.size), inline: true });
  }
  const embed = new EmbedBuilder().setTitle("Message Deleted").setColor(0xe74c3c).addFields(fields).setTimestamp();
  await sendModLog(message.guild, embed);
});

client.on(Events.MessageUpdate, async (oldMessage, newMessage) => {
  if (!newMessage.guild) return;
  if (newMessage.channel?.name?.toLowerCase() === MOD_LOG_CHANNEL) return;
  if (newMessage.author?.bot) return;
  const before = oldMessage.content ?? null;
  const after = newMessage.content ?? null;
  if (before == null && after == null) return;
  if (before === after) return;
  const author = newMessage.author
    ? `${newMessage.author} (${newMessage.author.tag ?? newMessage.author.id})`
    : "Unknown";
  const channelText = newMessage.channel
    ? `<#${newMessage.channel.id}> · [jump](https://discord.com/channels/${newMessage.guild.id}/${newMessage.channel.id}/${newMessage.id})`
    : "Unknown";
  const embed = new EmbedBuilder()
    .setTitle("Message Edited")
    .setColor(0xf39c12)
    .addFields(
      { name: "Author", value: cut(author, 256), inline: true },
      { name: "Channel", value: cut(channelText, 256), inline: true },
      { name: "Before", value: cut(before ?? "(unknown — message not cached)"), inline: false },
      { name: "After", value: cut(after ?? "(empty)"), inline: false }
    )
    .setTimestamp();
  await sendModLog(newMessage.guild, embed);
});

client.once(Events.ClientReady, async (c) => {
  console.log(`Ticket bot online as ${c.user.tag}`);
  const guild = resolveGuild();
  if (!guild) {
    console.error("Bot is not in any guild yet. Invite it, then restart.");
    return;
  }
  console.log(`Guild: ${guild.name} (${guild.id})`);
  await loadTicketMeta(guild).catch((e) => console.warn("ticket metadata load failed:", e.message));
  await loadWallets(guild).catch((e) => console.warn("wallet load failed:", e.message));
  await scanHighestTicketNumber(guild).catch((e) => console.warn("scan failed:", e.message));
  await syncTicketPrivacy(guild).catch((e) => console.warn("privacy sync failed:", e.message));
  await autoClaimOpenTickets(guild).catch((e) => console.warn("auto-claim failed:", e.message));
  await guild.commands
    .set([
      { name: "stats", description: "Show ticket statistics" },
      {
        name: "userinfo",
        description: "Show info about a server member (staff only)",
        options: [
          {
            type: ApplicationCommandOptionType.User,
            name: "user",
            description: "Member to inspect",
            required: false,
          },
        ],
      },
      {
        name: "unverified",
        description: "List members who haven't accepted the rules (staff only)",
      },
      {
        name: "verified",
        description: "List members who accepted the rules / have the Member role (staff only)",
      },
      {
        name: "nudge",
        description: "DM unverified members a reminder to click Agree to Rules (Admin only)",
      },
      {
        name: "wallet",
        description: "Check a member's coin wallet",
        options: [
          {
            type: ApplicationCommandOptionType.User,
            name: "user",
            description: "Member whose wallet to view (defaults to you)",
            required: false,
          },
        ],
      },
      {
        name: "addcoins",
        description: "Add coins to a member's wallet (Admin only)",
        options: [
          {
            type: ApplicationCommandOptionType.User,
            name: "user",
            description: "Member to credit",
            required: true,
          },
          {
            type: ApplicationCommandOptionType.Integer,
            name: "amount",
            description: "How many coins to add",
            required: true,
            min_value: 1,
            max_value: 1000000000,
          },
          {
            type: ApplicationCommandOptionType.String,
            name: "reason",
            description: "Why these coins were added",
            required: false,
            max_length: 200,
          },
        ],
      },
      {
        name: "removecoins",
        description: "Remove coins from a member's wallet (Admin only)",
        options: [
          {
            type: ApplicationCommandOptionType.User,
            name: "user",
            description: "Member to debit",
            required: true,
          },
          {
            type: ApplicationCommandOptionType.Integer,
            name: "amount",
            description: "How many coins to remove",
            required: true,
            min_value: 1,
            max_value: 1000000000,
          },
          {
            type: ApplicationCommandOptionType.String,
            name: "reason",
            description: "Why these coins were removed",
            required: false,
            max_length: 200,
          },
        ],
      },
      {
        name: "topcoins",
        description: "Show the coin leaderboard",
      },
      {
        name: "purge",
        description: "Delete messages from a channel (Admin only)",
        options: [
          {
            type: ApplicationCommandOptionType.Integer,
            name: "amount",
            description: "How many messages to delete (1-1000)",
            required: true,
            min_value: 1,
            max_value: 1000,
          },
          {
            type: ApplicationCommandOptionType.Channel,
            name: "channel",
            description: "Channel to delete from (defaults to current channel)",
            required: false,
            channel_types: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
          },
        ],
      },
    ])
    .then(() => console.log("Slash commands /stats, /userinfo, /purge registered."))
    .catch((e) => console.warn("command register failed:", e.message));
  await ensurePanel(guild).catch((e) => console.warn("panel error:", e.message));
  await ensureRules(guild).catch((e) => console.warn("rules error:", e.message));
  await syncVerifiedRoles(guild).catch((e) => console.warn("verified role sync failed:", e.message));
  await loadAnnouncedMilestones(guild).catch((e) => console.warn("milestone load error:", e.message));
  await updateMemberCount(guild).catch((e) => console.warn("member count update failed:", e.message));
  const statChannel = await findStatChannel(guild).catch(() => null);
  console.log(statChannel ? `Member count channel: ${statChannel.name} (${statChannel.id})` : `Member count channel starting with "${STAT_CHANNEL_PREFIX}" not found.`);
  setInterval(() => updateMemberCount(resolveGuild()).catch(() => {}), 5 * 60 * 1000);
  const modLogChannel = findTextChannel(guild, MOD_LOG_CHANNEL);
  console.log(modLogChannel ? `Mod log channel: #${modLogChannel.name} (${modLogChannel.id})` : `Mod log channel #${MOD_LOG_CHANNEL} not found.`);
  const welcomeChannel = await findWelcomeChannel(guild).catch(() => null);
  console.log(welcomeChannel ? `Welcome channel: #${welcomeChannel.name} (${welcomeChannel.id})` : `Welcome channel #${WELCOME_CHANNEL} not found.`);
  console.log(`Reddit cookie sessions: ${process.env.REDDIT_SESSIONS ? "configured" : "not set"}`);
  lookupReddit("reddit")
    .then((r) => console.log(`Reddit lookup self-test: ${r.status}${r.username ? " " + r.username : r.reason ? " (" + r.reason + ")" : ""}`))
    .catch((e) => console.warn("Reddit self-test error:", e.message));
  lookupReddit("zz_no_such_user_7f3c9a")
    .then((r) => console.log(`Reddit missing self-test: ${r.status}${r.reason ? " (" + r.reason + ")" : ""}`))
    .catch((e) => console.warn("Reddit missing self-test error:", e.message));
});

client.on(Events.Error, (err) => console.error("client error:", err));

// Render Web Service requires an HTTP port; free instances sleep without traffic.
if (process.env.PORT) {
  const port = Number(process.env.PORT);
  createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok wallet-v1");
  }).listen(port, "0.0.0.0", () => console.log(`Health server listening on :${port}`));
}

client.login(TOKEN).catch((err) => {
  console.error("login failed:", err.message);
  process.exit(1);
});
