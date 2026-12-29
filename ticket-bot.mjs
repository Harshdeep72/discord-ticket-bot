#!/usr/bin/env node
// ticket-bot.mjs — button-based support ticket system.
// Open ticket -> private channel (owner + staff) -> claim / close transfer with transcript log.
//
// Run: node ticket-bot.mjs   (reads DISCORD_TOKEN from .env)
// Bot needs: Administrator or (Manage Channels, Manage Roles, View Channels, Send Messages,
//            Read Message History, Embed Links, Attach Files, Manage Messages).

import { existsSync } from "node:fs";
import { createServer } from "node:http";

const envUrl = new URL(".env", import.meta.url);
if (existsSync(envUrl)) process.loadEnvFile(envUrl);

import {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  PermissionFlagsBits,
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

const SUPPORT_CATEGORY = "🎫 Support";
const PANEL_CHANNEL = "create-ticket";
const LOG_CHANNEL = "ticket-logs";
const MEMBER_ROLE = "Member";
const STAFF_ROLE_NAMES = ["Support Team", "Moderator"];

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});

function resolveGuild() {
  if (GUILD_ID) return client.guilds.cache.get(GUILD_ID) ?? null;
  return client.guilds.cache.first() ?? null;
}

function staffRoles(guild) {
  return guild.roles.cache.filter((r) => STAFF_ROLE_NAMES.includes(r.name));
}

function isStaff(member) {
  if (!member || !("roles" in member)) return false;
  if (member.permissions?.has(Administrator)) return true;
  return member.roles.cache.some((r) => STAFF_ROLE_NAMES.includes(r.name));
}

function sanitizeName(name) {
  return name.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "user";
}

function buildPanelMessage() {
  const embed = new EmbedBuilder()
    .setTitle("🎫 Support Tickets")
    .setDescription(
      "Need help from the support team?\n\n" +
        "Click **Open Ticket** below to create a private channel with staff.\n" +
        "Please describe your issue clearly once the ticket opens."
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
  const m = u.pathname.match(/^\/(?:u|user)\/([A-Za-z0-9_-]{2,30})\/?$/i);
  if (!m) return null;
  const username = m[1];
  return { username, url: `https://www.reddit.com/user/${username}/` };
}

function redditFromTopic(topic) {
  const tag = ";reddit:";
  const idx = (topic || "").indexOf(tag);
  if (idx === -1) return null;
  const encoded = topic.slice(idx + tag.length).split(";")[0];
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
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
    console.log("Ticket panel already present.");
    return;
  }
  await panel.send(buildPanelMessage());
  console.log("Ticket panel posted.");
}

async function assignMemberRoleToHumans(guild) {
  const role = guild.roles.cache.find((r) => r.name === MEMBER_ROLE);
  if (!role) return;
  const members = await guild.members.fetch().catch(() => null);
  if (!members) return;
  for (const member of members.values()) {
    if (member.user.bot || member.roles.cache.has(role.id)) continue;
    await member.roles.add(role, "Auto-assign Member role").catch(() => {});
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
  const existing = interaction.guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildText && c.topic?.startsWith(`ticket-owner:${interaction.user.id}`)
  );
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

  const category =
    guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === SUPPORT_CATEGORY) ??
    (interaction.channel?.parentId ? guild.channels.cache.get(interaction.channel.parentId) : null);

  const existing = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildText && c.topic?.startsWith(`ticket-owner:${member.id}`)
  );
  if (existing) {
    return interaction.editReply({ content: `You already have an open ticket: <#${existing.id}>` });
  }

  const me = guild.members.me;
  const overwrites = [
    { id: guild.id, deny: [ViewChannel] },
    {
      id: member.id,
      allow: [ViewChannel, SendMessages, ReadMessageHistory],
      deny: [AttachFiles, EmbedLinks, AddReactions, CreatePublicThreads, SendVoiceMessages],
    },
    {
      id: me.id,
      allow: [
        ViewChannel, SendMessages, ReadMessageHistory, ManageChannels,
        EmbedLinks, AttachFiles, AddReactions, ManageMessages,
      ],
    },
    ...staffRoles(guild).map((r) => ({
      id: r.id,
      allow: [
        ViewChannel, SendMessages, ReadMessageHistory, AttachFiles,
        EmbedLinks, AddReactions, ManageMessages, CreatePublicThreads,
      ],
    })),
  ];

  const channel = await guild.channels.create({
    name: `ticket-${sanitizeName(member.user.username)}`,
    type: ChannelType.GuildText,
    parent: category?.id,
    topic: `ticket-owner:${member.id};reddit:${encodeURIComponent(parsed.url)}`,
    permissionOverwrites: overwrites,
    reason: `Ticket opened by ${member.user.tag}`,
  });

  const embed = new EmbedBuilder()
    .setTitle("Support Ticket")
    .setDescription(
      `Hello ${member}, thanks for reaching out.\n\n` +
        "A staff member will be with you shortly. Please describe your issue in as much detail as possible."
    )
    .addFields({
      name: "Reddit Profile",
      value: `[u/${parsed.username}](${parsed.url})`,
      inline: false,
    })
    .setColor(0x3498db)
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ticket_claim:${channel.id}`).setLabel("Claim").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`ticket_close:${channel.id}`).setLabel("Close").setStyle(ButtonStyle.Danger)
  );

  await channel.send({
    content: `${member} — staff have been notified.`,
    embeds: [embed],
    components: [row],
  });

  return interaction.editReply({ content: `Ticket opened: <#${channel.id}>` });
}

async function claimTicket(interaction) {
  const channelId = interaction.customId.split(":")[1];
  const guild = interaction.guild;
  const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  if (!channel) {
    return interaction.reply({ content: "Ticket channel no longer exists.", flags: MessageFlags.Ephemeral });
  }
  if (!isStaff(interaction.member)) {
    return interaction.reply({ content: "Only support staff can claim tickets.", flags: MessageFlags.Ephemeral });
  }
  const topic = channel.topic || "";
  if (topic.includes(";claimed:")) {
    const claimedId = topic.split(";claimed:")[1];
    return interaction.reply({ content: `Already claimed by <@${claimedId}>.`, flags: MessageFlags.Ephemeral });
  }
  await channel.setTopic(`${topic};claimed:${interaction.user.id}`).catch(() => {});
  await channel.send(`${interaction.user} claimed this ticket.`);
  return interaction.reply({ content: "You claimed this ticket.", flags: MessageFlags.Ephemeral });
}

async function closeConfirmPrompt(interaction) {
  const channelId = interaction.customId.split(":")[1];
  const channel = interaction.guild.channels.cache.get(channelId);
  if (!channel) {
    return interaction.reply({ content: "Ticket channel no longer exists.", flags: MessageFlags.Ephemeral });
  }
  const ownerId = (channel.topic || "").replace("ticket-owner:", "").split(";")[0];
  const allowed = isStaff(interaction.member) || interaction.user.id === ownerId;
  if (!allowed) {
    return interaction.reply({ content: "Only staff or the ticket owner can close this ticket.", flags: MessageFlags.Ephemeral });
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
    content: "Close this ticket? A transcript will be saved to the logs and the channel deleted.",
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
  const ownerId = (channel.topic || "").replace("ticket-owner:", "").split(";")[0];
  const allowed = isStaff(interaction.member) || interaction.user.id === ownerId;
  if (!allowed) {
    return interaction.reply({ content: "Not allowed.", flags: MessageFlags.Ephemeral });
  }
  await interaction.update({ content: "Closing ticket and saving transcript...", components: [] });

  const { text, count } = await buildTranscript(channel);
  const logChannel = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildText && c.name === LOG_CHANNEL
  );
  if (logChannel) {
    const ownerTag = ownerId ? `<@${ownerId}>` : "unknown";
    const redditUrl = redditFromTopic(channel.topic);
    const embed = new EmbedBuilder()
      .setTitle("Ticket Closed")
      .addFields(
        { name: "Ticket", value: `#${channel.name}`, inline: true },
        { name: "Owner", value: ownerTag, inline: true },
        { name: "Closed by", value: `${interaction.user.tag}`, inline: true },
        { name: "Messages", value: String(count), inline: true },
        { name: "Reddit Profile", value: redditUrl ? redditUrl : "not provided", inline: false }
      )
      .setColor(0xe74c3c)
      .setTimestamp();
    const file = new AttachmentBuilder(Buffer.from(text, "utf8"), {
      name: `transcript-${channel.name}-${Date.now()}.txt`,
    });
    await logChannel.send({ embeds: [embed], files: [file] }).catch((e) => console.warn("log send failed:", e.message));
  }
  await channel.delete(`Ticket closed by ${interaction.user.tag}`).catch((e) => console.warn("delete failed:", e.message));
}

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isModalSubmit() && interaction.customId === "ticket_modal") {
      const redditLink = interaction.fields.getTextInputValue("reddit_link");
      return await createTicketFromModal(interaction, redditLink);
    }
    if (!interaction.isButton()) return;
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
  const role = member.guild.roles.cache.find((r) => r.name === MEMBER_ROLE);
  if (role) await member.roles.add(role, "Auto-assign Member role").catch(() => {});
});

client.once(Events.ClientReady, async (c) => {
  console.log(`Ticket bot online as ${c.user.tag}`);
  const guild = resolveGuild();
  if (!guild) {
    console.error("Bot is not in any guild yet. Invite it, then restart.");
    return;
  }
  console.log(`Guild: ${guild.name} (${guild.id})`);
  await assignMemberRoleToHumans(guild).catch(() => {});
  await ensurePanel(guild).catch((e) => console.warn("panel error:", e.message));
});

client.on(Events.Error, (err) => console.error("client error:", err));

// Render Web Service requires an HTTP port; free instances sleep without traffic.
if (process.env.PORT) {
  const port = Number(process.env.PORT);
  createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  }).listen(port, "0.0.0.0", () => console.log(`Health server listening on :${port}`));
}

client.login(TOKEN).catch((err) => {
  console.error("login failed:", err.message);
  process.exit(1);
});
