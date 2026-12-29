#!/usr/bin/env node
// setup-server.mjs — builds the support/ticket Discord server skeleton via REST API.
// Zero dependencies. Requires Node 18+ (global fetch).
//
// Usage:
//   DISCORD_TOKEN="Bot token" node setup-server.mjs              (auto-detects single guild)
//   DISCORD_TOKEN="Bot token" GUILD_ID="id" node setup-server.mjs
//
// Bot needs Administrator (Manage Roles + Manage Channels) and must be above the roles it edits.
// Idempotent: re-running updates existing roles/channels to match this config.

import { existsSync } from "node:fs";

const envUrl = new URL(".env", import.meta.url);
if (existsSync(envUrl)) process.loadEnvFile(envUrl);

const TOKEN = process.env.DISCORD_TOKEN;
if (!TOKEN) {
  console.error("Missing DISCORD_TOKEN (env or .env).");
  process.exit(1);
}

const API = "https://discord.com/api/v10";
const AUTH = {
  Authorization: `Bot ${TOKEN}`,
  "Content-Type": "application/json",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, { method = "GET", body } = {}) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: AUTH,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      const waitMs = Math.ceil((data.retry_after ?? 1) * 1000) + 150;
      console.warn(`  rate limited, waiting ${waitMs}ms`);
      await sleep(waitMs);
      continue;
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
    return data;
  }
  throw new Error(`rate-limit retries exhausted on ${method} ${path}`);
}

// Discord permission bits as BigInt (avoids JS float precision loss).
const B = {
  createInvite: 1n << 0n,
  admin: 1n << 3n,
  manageChannels: 1n << 4n,
  addReact: 1n << 6n,
  view: 1n << 10n,
  send: 1n << 11n,
  tts: 1n << 12n,
  manageMsg: 1n << 13n,
  embed: 1n << 14n,
  attach: 1n << 15n,
  read: 1n << 16n,
  mentionEveryone: 1n << 17n,
  extEmoji: 1n << 18n,
  connect: 1n << 20n,
  speak: 1n << 21n,
  manageRoles: 1n << 28n,
  manageWebhooks: 1n << 29n,
  useAppCommands: 1n << 31n,
  manageThreads: 1n << 34n,
  createPublicThreads: 1n << 35n,
  createPrivateThreads: 1n << 36n,
  extStickers: 1n << 37n,
  sendInThreads: 1n << 38n,
  useActivities: 1n << 39n,
  sendVoiceMessages: 1n << 46n,
};
const bits = (...masks) => masks.reduce((acc, m) => acc | m, 0n);
const mask = (big) => big.toString();

// Members: view + send + read history ONLY. Everything else denied.
const MEMBER_ALLOW = bits(B.view, B.send, B.read);
const MEMBER_DENY = bits(
  B.createInvite, B.manageChannels, B.addReact, B.tts, B.manageMsg, B.embed,
  B.attach, B.mentionEveryone, B.extEmoji, B.manageRoles, B.manageWebhooks,
  B.manageThreads, B.createPublicThreads, B.createPrivateThreads, B.extStickers,
  B.sendInThreads, B.useActivities, B.sendVoiceMessages
);
const MEDIA_ALLOW = bits(B.view, B.send, B.read, B.attach, B.embed);
const MEDIA_DENY = bits(
  B.createInvite, B.manageChannels, B.addReact, B.tts, B.manageMsg,
  B.mentionEveryone, B.extEmoji, B.manageRoles, B.manageWebhooks,
  B.manageThreads, B.createPublicThreads, B.createPrivateThreads, B.extStickers,
  B.sendInThreads, B.useActivities, B.sendVoiceMessages
);

const STAFF_GUILD_PERMS = bits(
  B.view, B.send, B.read, B.attach, B.embed, B.addReact, B.manageMsg,
  B.extEmoji, B.useAppCommands, B.sendInThreads, B.createPublicThreads
);
const STAFF_CHANNEL_ALLOW = bits(
  B.view, B.send, B.read, B.attach, B.embed, B.addReact, B.manageMsg,
  B.extEmoji, B.useAppCommands, B.sendInThreads, B.createPublicThreads
);

const ROLES = [
  { name: "Admin", color: 0xe74c3c, permissions: mask(bits(B.admin)), hoist: true, mentionable: false },
  {
    name: "Moderator",
    color: 0xe74c3c,
    permissions: mask(bits(STAFF_GUILD_PERMS, B.manageChannels, B.manageRoles, B.manageThreads)),
    hoist: true,
    mentionable: true,
  },
  { name: "Support Team", color: 0x3498db, permissions: mask(STAFF_GUILD_PERMS), hoist: true, mentionable: true },
  { name: "Member", color: 0x000000, permissions: "0", hoist: false, mentionable: false },
  { name: "Verified", color: 0x2ecc71, permissions: "0", hoist: false, mentionable: true },
  { name: "1k karma", color: 0xcd7f32, permissions: "0", hoist: false, mentionable: false },
  { name: "5k karma", color: 0xc0c0c0, permissions: "0", hoist: false, mentionable: false },
  { name: "10k karma", color: 0xffd700, permissions: "0", hoist: false, mentionable: false },
];

// type 0 = text channel
const STRUCTURE = [
  {
    category: "📢 Information",
    channels: [
      { name: "welcome", locked: true },
      { name: "rules", locked: true },
      { name: "announcements", locked: true },
    ],
  },
  {
    category: "📋 Tasks",
    adminWriteCategory: true,
    channels: [
      { name: "task", adminWrite: true },
    ],
  },
  {
    category: "📊 Stats",
    channels: [
      { name: "Homies: 0", type: 2, statChannel: true },
    ],
  },
  {
    category: "🎫 Support",
    channels: [
      { name: "create-ticket", ticketPanel: true },
      { name: "ticket-logs", adminOnly: true },
    ],
  },
  {
    category: "🎫 Tickets",
    channels: [],
  },
  {
    category: "💬 Community",
    channels: [
      { name: "general", publicChat: true },
      { name: "off-topic", publicChat: true },
      { name: "suggestions", publicChat: true },
      { name: "proof", mediaOnly: true },
    ],
  },
  {
    category: "🔧 Staff",
    staffOnly: true,
    channels: [
      { name: "staff-chat" },
      { name: "staff-commands" },
      { name: "mod-logs", adminOnly: true },
      { name: "ticket-data", adminOnly: true },
    ],
  },
];

function guildOverwrites(roleByName, everyoneId) {
  const roleId = (name) => {
    const r = roleByName[name];
    if (!r) throw new Error(`role missing after setup: ${name}`);
    return r.id;
  };
  const ow = (id, allow, deny) => ({ id, type: 0, allow: mask(allow), deny: mask(deny) });

  const make = (spec) => {
    if (spec.adminOnly) {
      const admin = roleByName["Admin"];
      const ows = [ow(everyoneId, 0n, B.view)];
      for (const staffName of ["Support Team", "Moderator"]) {
        const r = roleByName[staffName];
        if (r) ows.push(ow(r.id, 0n, B.view));
      }
      if (admin) {
        ows.push(ow(admin.id, bits(B.view, B.send, B.read, B.attach, B.embed, B.addReact, B.manageMsg), 0n));
      }
      return ows;
    }
    if (spec.staffOnly) {
      return [
        ow(everyoneId, 0n, B.view),
        ow(roleId("Support Team"), STAFF_CHANNEL_ALLOW, 0n),
        ow(roleId("Moderator"), STAFF_CHANNEL_ALLOW, 0n),
      ];
    }
    if (spec.locked) {
      return [
        ow(everyoneId, bits(B.view, B.read), bits(B.send, B.addReact, B.embed, B.attach, B.tts, B.mentionEveryone)),
        ow(roleId("Member"), bits(B.view, B.read), bits(B.send, B.addReact, B.embed, B.attach, B.tts, B.mentionEveryone)),
        ow(roleId("Moderator"), bits(B.send, B.addReact, B.embed, B.attach), 0n),
      ];
    }
    if (spec.statChannel) {
      return [
        ow(everyoneId, B.view, B.connect),
        ow(roleId("Member"), B.view, B.connect),
      ];
    }
    if (spec.adminWrite) {
      const readOnly = bits(B.send, B.addReact, B.embed, B.attach, B.tts, B.mentionEveryone);
      const chatAllow = bits(B.view, B.read, B.send, B.attach, B.embed, B.addReact);
      const ows = [
        ow(everyoneId, bits(B.view, B.read), readOnly),
        ow(roleId("Member"), chatAllow, 0n),
        ow(roleId("Admin"), chatAllow, 0n),
      ];
      const verified = roleByName["Verified"];
      if (verified) ows.push(ow(verified.id, chatAllow, 0n));
      return ows;
    }
    if (spec.ticketPanel) {
      const panelReadOnly = bits(
        B.send, B.addReact, B.embed, B.attach, B.tts, B.mentionEveryone,
        B.createInvite, B.createPublicThreads, B.createPrivateThreads, B.sendVoiceMessages
      );
      return [
        ow(everyoneId, bits(B.view, B.read), panelReadOnly),
        ow(roleId("Member"), bits(B.view, B.read), panelReadOnly),
        ow(roleId("Support Team"), bits(B.send, B.addReact, B.embed, B.attach, B.read), 0n),
        ow(roleId("Moderator"), bits(B.send, B.addReact, B.embed, B.attach, B.read), 0n),
      ];
    }
    if (spec.publicChat) {
      return [
        ow(everyoneId, 0n, B.view),
        ow(roleId("Member"), MEMBER_ALLOW, MEMBER_DENY),
      ];
    }
    if (spec.mediaOnly) {
      return [
        ow(everyoneId, 0n, B.view),
        ow(roleId("Member"), MEDIA_ALLOW, MEDIA_DENY),
      ];
    }
    return undefined;
  };

  const category = (spec) => {
    if (spec.staffOnly) {
      return [
        ow(everyoneId, 0n, B.view),
        ow(roleId("Support Team"), B.view, 0n),
        ow(roleId("Moderator"), B.view, 0n),
      ];
    }
    if (spec.adminWriteCategory) {
      const readOnly = bits(B.send, B.addReact, B.embed, B.attach, B.tts, B.mentionEveryone);
      const chatAllow = bits(B.view, B.read, B.send, B.attach, B.embed, B.addReact);
      const ows = [
        ow(everyoneId, bits(B.view, B.read), readOnly),
        ow(roleId("Member"), chatAllow, 0n),
        ow(roleId("Admin"), chatAllow, 0n),
      ];
      const verified = roleByName["Verified"];
      if (verified) ows.push(ow(verified.id, chatAllow, 0n));
      return ows;
    }
    return undefined;
  };

  return { make, category };
}

async function main() {
  const me = await api("/users/@me");
  console.log(`Bot: ${me.username} (${me.id})`);

  let guildId = process.env.GUILD_ID;
  if (!guildId) {
    const guilds = await api("/users/@me/guilds");
    if (guilds.length === 1) {
      guildId = guilds[0].id;
    } else {
      console.error(`Bot is in ${guilds.length} guilds. Set GUILD_ID explicitly:`);
      for (const g of guilds) console.error(`  ${g.id}  ${g.name}`);
      process.exit(1);
    }
  }

  const guild = await api(`/guilds/${guildId}`);
  console.log(`Guild: ${guild.name} (${guild.id})`);
  const everyoneId = guild.id;

  // --- Roles: create or update -----------------------------------------
  const existingRoles = await api(`/guilds/${guild.id}/roles`);
  const roleByName = Object.fromEntries(existingRoles.map((r) => [r.name, r]));

  for (const role of ROLES) {
    const existing = roleByName[role.name];
    if (existing) {
      try {
        const updated = await api(`/guilds/${guild.id}/roles/${existing.id}`, {
          method: "PATCH",
          body: role,
        });
        roleByName[role.name] = updated;
        console.log(`  role updated: ${role.name}`);
      } catch (err) {
        console.warn(`  role skipped (above bot in hierarchy): ${role.name} — ${err.message}`);
      }
    } else {
      const created = await api(`/guilds/${guild.id}/roles`, { method: "POST", body: role });
      roleByName[role.name] = created;
      console.log(`  role created: ${role.name}`);
    }
    await sleep(250);
  }

  // Ensure karma roles sit above the neutral Member/Verified roles so their
  // colours show on member names instead of being hidden by a higher role.
  const desiredOrder = ["Member", "Verified", "1k karma", "5k karma", "10k karma"];
  const basePosition = roleByName["Member"]?.position ?? 1;
  const rolePositions = desiredOrder
    .map((name, index) => roleByName[name] && { id: roleByName[name].id, position: basePosition + index })
    .filter(Boolean);
  if (rolePositions.length) {
    try {
      await api(`/guilds/${guild.id}/roles`, { method: "PATCH", body: rolePositions });
      console.log("  role order updated: karma roles above Member/Verified");
    } catch (err) {
      console.warn(`  role order update skipped: ${err.message}`);
    }
  }

  // Lock @everyone at guild level: channels grant exactly what members may do.
  await api(`/guilds/${guild.id}/roles/${everyoneId}`, {
    method: "PATCH",
    body: { permissions: "0" },
  });
  console.log("  @everyone guild permissions zeroed");

  // Stop "joined the party / Wave to say hi!" system messages in #general.
  await api(`/guilds/${guild.id}`, {
    method: "PATCH",
    body: { system_channel_flags: 1 | 8 },
  });
  console.log("  join notifications suppressed");

  // --- Categories + channels -------------------------------------------
  const existingChannels = await api(`/guilds/${guild.id}/channels`);
  const categoryByName = new Map();
  const channelByKey = new Map();
  for (const c of existingChannels) {
    if (c.type === 4) categoryByName.set(c.name, c);
    else channelByKey.set(`${c.parent_id || "root"}:${c.name}`, c);
  }

  const { make, category } = guildOverwrites(roleByName, everyoneId);

  for (const catSpec of STRUCTURE) {
    let cat = categoryByName.get(catSpec.category);
    const catOw = category(catSpec);
    if (!cat) {
      const body = { name: catSpec.category, type: 4 };
      if (catOw) body.permission_overwrites = catOw;
      cat = await api(`/guilds/${guild.id}/channels`, { method: "POST", body });
      categoryByName.set(catSpec.category, cat);
      console.log(`  category created: ${catSpec.category}`);
    } else if (catOw) {
      await api(`/channels/${cat.id}`, {
        method: "PATCH",
        body: { permission_overwrites: catOw },
      });
      console.log(`  category updated: ${catSpec.category}`);
    } else {
      console.log(`  category exists: ${catSpec.category}`);
    }
    await sleep(250);

    for (const chSpec of catSpec.channels) {
      const key = `${cat.id}:${chSpec.name}`;
      const channelType = chSpec.type ?? 0;
      const body = {
        name: chSpec.name,
        type: channelType,
        parent_id: cat.id,
      };
      if (chSpec.topic) body.topic = chSpec.topic;
      const ow = make(chSpec);
      if (ow) body.permission_overwrites = ow;

      const existing = chSpec.statChannel
        ? existingChannels.find(
            (c) => c.type === 2 && (c.name.startsWith("Homies:") || (c.parent_id === cat.id && c.type === 2))
          ) ?? channelByKey.get(key)
        : channelByKey.get(key) || existingChannels.find((c) => c.name === chSpec.name && c.type === channelType);
      if (existing) {
        // Keep the live member-count label when the bot has already renamed it.
        const patch = chSpec.statChannel ? { ...body, name: existing.name } : body;
        await api(`/channels/${existing.id}`, { method: "PATCH", body: patch });
        channelByKey.set(key, existing);
        console.log(`    channel updated: ${channelType === 2 ? "🔒 " : "#"}${existing.name}`);
      } else {
        const created = await api(`/guilds/${guild.id}/channels`, { method: "POST", body });
        channelByKey.set(key, created);
        console.log(`    channel created: ${channelType === 2 ? "🔒 " : "#"}${chSpec.name}`);
      }
      await sleep(250);
    }
  }

  console.log("\nDone. Server skeleton is ready. Start the ticket bot: node ticket-bot.mjs");
}

main().catch((err) => {
  console.error(`\nSetup failed: ${err.message}`);
  process.exit(1);
});
