require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  PermissionsBitField,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Collection,
} = require("discord.js");

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;

// ======= CONFIG =======
const CATEGORY_MOBILE_NAME = "MOBILE";
const CATEGORY_EMULADOR_NAME = "EMULADOR";
const CATEGORY_MISTO_NAME = "MISTO";
const MATCH_CATEGORY_NAME = "PARTIDAS";

// ID do cargo ADM (Modo dev > copiar ID no cargo)
const ADM_ROLE_ID = "COLOQUE_AQUI_O_ID_DO_CARGO_ADM";

// valores base
const VALUES = [50, 20, 10, 5, 2, 1];

// taxa por líder
const ROOM_FEE_PER_LEADER = 0.5;

// (opcional) banner igual seu exemplo (setImage)
const MISTO_BANNER_URL = null; // "https://seu-link-da-imagem.png";

// timeout confirmação
const CONFIRM_TIMEOUT_MS = 3 * 60 * 1000;

// ======= QUEUES =======
// Sempre vamos usar keyTicket com 4 partes: group|mode|value|emuCount
// mobile/emulador usam emuCount=0
const GROUPS = {
  mobile: { category: CATEGORY_MOBILE_NAME, short: "mob", label: "MOBILE" },
  emulador: { category: CATEGORY_EMULADOR_NAME, short: "emu", label: "EMULADOR" },
  misto: { category: CATEGORY_MISTO_NAME, short: "misto", label: "MISTO" },
};

// modos
const MODES = ["1v1", "2v2", "3v3", "4v4"];

// misto não tem 1v1 e tem opções por modo:
const MISTO_EMU_OPTIONS = {
  "2v2": [1],
  "3v3": [1, 2],
  "4v4": [1, 2, 3],
};

// ======= STATE =======
const queues = new Map(); // keyTicket -> Set(userId) max 2
const userInAnyQueue = new Map(); // userId -> keyTicket
const ticketKeyToMessage = new Map(); // keyTicketBase -> { channelId, messageId } (base sem emuCount pra achar a msg)
let MATCH_CATEGORY_ID = null;

// partidas: channelId -> { leaders, keyTicket, confirmed:Set, confirmMessageId, timeout }
const matches = new Map();

// ======= HELPERS =======
function brl(v) {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function randomDigits(n = 6) {
  let s = "";
  for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 10);
  return s;
}

function modeToChannel(mode) {
  return mode.replace("v", "x");
}

// 4 partes sempre
function makeTicketKey(group, mode, baseValue, emuCount = 0) {
  return `${group}|${mode}|${baseValue}|${emuCount}`;
}

function parseTicketKey(keyTicket) {
  const [group, mode, baseStr, emuStr] = keyTicket.split("|");
  return { group, mode, baseValue: Number(baseStr), emuCount: Number(emuStr) };
}

// baseKey para localizar a mensagem do ticket (não depende do emuCount)
function makeTicketBaseKey(group, mode, baseValue) {
  return `${group}|${mode}|${baseValue}`;
}

function getQueueSet(keyTicket) {
  if (!queues.has(keyTicket)) queues.set(keyTicket, new Set());
  return queues.get(keyTicket);
}

// Remove user da fila que ele estiver (qualquer uma)
function removeUserFromCurrentQueue(userId) {
  const cur = userInAnyQueue.get(userId);
  if (!cur) return null;
  const set = getQueueSet(cur);
  set.delete(userId);
  userInAnyQueue.delete(userId);
  return cur; // keyTicket que ele saiu
}

// Remove user do ticket-base específico (ex: misto|3v3|10, independente do emuCount)
function removeUserFromTicketBase(userId, baseKey) {
  const cur = userInAnyQueue.get(userId);
  if (!cur) return null;
  if (!cur.startsWith(baseKey + "|")) return null;

  const set = getQueueSet(cur);
  set.delete(userId);
  userInAnyQueue.delete(userId);
  return cur;
}

function groupTitle(group, mode) {
  if (group === "misto") return `${mode.toUpperCase()} Misto`;
  if (group === "mobile") return "Filas Mobile";
  return "Filas Emulador";
}

/**
 * ========= EMBEDS =========
 * Mobile/Emu: botão Entrar/Sair
 * Misto: botões 1Emu/2Emu/3Emu + Sair (entrar já define qual fila interna)
 */
function buildTicketPayload(group, mode, baseValue, playersPreview, emuButtons = []) {
  const isMisto = group === "misto";
  const title = isMisto ? `${mode.toUpperCase()} Misto` : group === "mobile" ? "Filas Mobile" : "Filas Emulador";

  const embed = new EmbedBuilder()
    .setTitle(title)
    .addFields(
      { name: "💰 Valor Partida", value: brl(baseValue), inline: false },
      { name: "🗡️ Modo", value: isMisto ? `${mode.toUpperCase()} Misto` : `${mode.toUpperCase()} ${GROUPS[group].label}`, inline: false },
      {
        name: "👤 Jogadores na fila",
        value: playersPreview.length ? playersPreview.map(id => `<@${id}>`).join("\n") : "Nenhum jogador na fila.",
        inline: false
      }
    )
    .setColor(0x2b2d31);

  if (isMisto && MISTO_BANNER_URL) embed.setImage(MISTO_BANNER_URL);

  // Componentes
  if (!isMisto) {
    // normal
    const keyTicket = makeTicketKey(group, mode, baseValue, 0);

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`join|${keyTicket}`).setLabel("Entrar na fila").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`leave_base|${makeTicketBaseKey(group, mode, baseValue)}`).setLabel("Sair").setStyle(ButtonStyle.Danger)
    );

    return { embeds: [embed], components: [row] };
  }

  // misto: botões de emu + sair
  const row = new ActionRowBuilder();

  for (const emuCount of emuButtons) {
    const keyTicket = makeTicketKey("misto", mode, baseValue, emuCount);
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`join|${keyTicket}`)
        .setLabel(`${emuCount} Emu`)
        .setStyle(ButtonStyle.Secondary)
        .setEmoji("🖥️")
    );
  }

  // botão sair remove do ticket-base (qualquer emuCount daquele valor/modo)
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(`leave_base|${makeTicketBaseKey("misto", mode, baseValue)}`)
      .setLabel("Sair")
      .setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [row] };
}

function buildMatchPayload(keyTicket) {
  const { group, mode, baseValue, emuCount } = parseTicketKey(keyTicket);

  let desc =
    `**Modo:** ${mode.toUpperCase()} ${group === "misto" ? "MISTO" : GROUPS[group].label}\n` +
    `**Valor Partida:** ${brl(baseValue)}\n` +
    `**Taxa da sala:** ${brl(ROOM_FEE_PER_LEADER)}\n`;

  if (group === "misto") {
    desc += `**Emuladores:** ${emuCount}\n`;
  }

  desc += `\nClique em **Confirmar** para aceitar.`;

  const embed = new EmbedBuilder()
    .setTitle("✅ Confirmação de partida")
    .setDescription(desc)
    .setColor(0x2b2d31);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`confirm|${keyTicket}`).setLabel("✅ Confirmar").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`cancel|${keyTicket}`).setLabel("❌ Cancelar").setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [row] };
}

// ======= DISCORD HELPERS =======
async function getOrCreateCategory(guild, name) {
  const existing = guild.channels.cache.find(
    (ch) => ch.type === ChannelType.GuildCategory && ch.name.toLowerCase() === name.toLowerCase()
  );
  if (existing) return existing;
  return guild.channels.create({ name, type: ChannelType.GuildCategory });
}

async function getOrCreateTextChannel(guild, name, parentId) {
  const existing = guild.channels.cache.find((ch) => ch.type === ChannelType.GuildText && ch.name === name);
  if (existing) {
    if (existing.parentId !== parentId) await existing.setParent(parentId).catch(() => {});
    return existing;
  }
  return guild.channels.create({ name, type: ChannelType.GuildText, parent: parentId });
}

// indexa tickets existentes lendo o customId do botão (join| ou leave_base|)
async function indexExistingTickets(channel) {
  const msgs = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  if (!msgs) return;

  for (const msg of msgs.values()) {
    if (msg.author.id !== channel.client.user.id) continue;

    const rows = msg.components ?? [];
    let baseKey = null;

    for (const row of rows) {
      for (const c of row.components ?? []) {
        const id = c.customId;
        if (typeof id !== "string") continue;

        if (id.startsWith("leave_base|")) {
          baseKey = id.slice("leave_base|".length); // group|mode|value
          break;
        }
      }
      if (baseKey) break;
    }

    if (!baseKey) continue;

    ticketKeyToMessage.set(baseKey, { channelId: channel.id, messageId: msg.id });
  }
}

async function upsertTicketMessage(guild, channel, group, mode, baseValue) {
  const baseKey = makeTicketBaseKey(group, mode, baseValue);
  const map = ticketKeyToMessage.get(baseKey);

  // players preview: pega a fila "mais relevante" pro preview
  // - normal: group|mode|value|0
  // - misto: mostra todos os players de todas as opções (sem misturar no match)
  let playersPreview = [];

  if (group !== "misto") {
    const set = getQueueSet(makeTicketKey(group, mode, baseValue, 0));
    playersPreview = [...set];
  } else {
    const opts = MISTO_EMU_OPTIONS[mode] || [];
    const all = [];
    for (const emuCount of opts) {
      const set = getQueueSet(makeTicketKey("misto", mode, baseValue, emuCount));
      for (const id of set) all.push(id);
    }
    playersPreview = all;
  }

  const payload = buildTicketPayload(
    group,
    mode,
    baseValue,
    playersPreview,
    group === "misto" ? (MISTO_EMU_OPTIONS[mode] || []) : []
  );

  if (!map) {
    const msg = await channel.send(payload);
    ticketKeyToMessage.set(baseKey, { channelId: channel.id, messageId: msg.id });
    return;
  }

  const msg = await channel.messages.fetch(map.messageId).catch(() => null);
  if (!msg) {
    const newMsg = await channel.send(payload);
    ticketKeyToMessage.set(baseKey, { channelId: channel.id, messageId: newMsg.id });
    return;
  }

  await msg.edit(payload).catch(() => {});
}

async function refreshTicket(guild, group, mode, baseValue) {
  const baseKey = makeTicketBaseKey(group, mode, baseValue);
  const map = ticketKeyToMessage.get(baseKey);
  if (!map) return;

  const channel = await guild.channels.fetch(map.channelId).catch(() => null);
  if (!channel || channel.type !== ChannelType.GuildText) return;

  await upsertTicketMessage(guild, channel, group, mode, baseValue);
}

// ======= MATCH =======
async function createMatchChannel(guild, keyTicket, leaders) {
  if (!MATCH_CATEGORY_ID) {
    const matchCat = guild.channels.cache.find(
      (ch) => ch.type === ChannelType.GuildCategory && ch.name.toLowerCase() === MATCH_CATEGORY_NAME.toLowerCase()
    );
    MATCH_CATEGORY_ID = matchCat?.id ?? null;
  }

  const channelName = `partida-${randomDigits(6)}`;

  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel] },

    ...(ADM_ROLE_ID && ADM_ROLE_ID !== "COLOQUE_AQUI_O_ID_DO_CARGO_ADM"
      ? [{
          id: ADM_ROLE_ID,
          allow: [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.SendMessages,
            PermissionsBitField.Flags.ReadMessageHistory,
          ],
        }]
      : []),

    ...leaders.map((id) => ({
      id,
      allow: [
        PermissionsBitField.Flags.ViewChannel,
        PermissionsBitField.Flags.SendMessages,
        PermissionsBitField.Flags.ReadMessageHistory,
      ],
    })),
  ];

  const ch = await guild.channels.create({
    name: channelName,
    type: ChannelType.GuildText,
    parent: MATCH_CATEGORY_ID ?? undefined,
    permissionOverwrites: overwrites,
  });

  const mentionPlayers = leaders.map((id) => `<@${id}>`).join(" ");
  const mentionAdm = ADM_ROLE_ID && ADM_ROLE_ID !== "COLOQUE_AQUI_O_ID_DO_CARGO_ADM" ? ` <@&${ADM_ROLE_ID}>` : "";

  const payload = buildMatchPayload(keyTicket);

  const confirmMsg = await ch.send({
    content: `${mentionPlayers}${mentionAdm}`,
    ...payload,
  });

  matches.set(ch.id, {
    leaders,
    keyTicket,
    confirmed: new Set(),
    confirmMessageId: confirmMsg.id,
    timeout: setTimeout(async () => {
      if (!matches.has(ch.id)) return;
      await ch.send("⏳ Tempo esgotado. Partida **cancelada**.");
      matches.delete(ch.id);
      setTimeout(() => ch.delete().catch(() => {}), 10_000);
    }, CONFIRM_TIMEOUT_MS),
  });

  return ch;
}

async function tryMatch(guild, keyTicket) {
  const set = getQueueSet(keyTicket);
  if (set.size < 2) return null;

  const leaders = [...set].slice(0, 2);

  // remove ambos da fila
  for (const id of leaders) {
    set.delete(id);
    userInAnyQueue.delete(id);
  }

  // atualiza ticket visual
  const { group, mode, baseValue } = parseTicketKey(keyTicket);
  await refreshTicket(guild, group, mode, baseValue);

  // cria partida
  return await createMatchChannel(guild, keyTicket, leaders);
}

// ======= SETUP =======
async function setupAll(guild) {
  // categoria partidas
  const matchCat = await getOrCreateCategory(guild, MATCH_CATEGORY_NAME);
  MATCH_CATEGORY_ID = matchCat.id;

  // categorias de filas
  const catMobile = await getOrCreateCategory(guild, CATEGORY_MOBILE_NAME);
  const catEmu = await getOrCreateCategory(guild, CATEGORY_EMULADOR_NAME);
  const catMisto = await getOrCreateCategory(guild, CATEGORY_MISTO_NAME);

  // canais mobile/emulador (1 por modo)
  for (const group of ["mobile", "emulador"]) {
    const parent = group === "mobile" ? catMobile : catEmu;

    for (const mode of MODES) {
      const channelName = `${modeToChannel(mode)}-${GROUPS[group].short}`;
      const channel = await getOrCreateTextChannel(guild, channelName, parent.id);

      await indexExistingTickets(channel);

      for (const baseValue of VALUES) {
        // garante fila
        getQueueSet(makeTicketKey(group, mode, baseValue, 0));
        await upsertTicketMessage(guild, channel, group, mode, baseValue);
      }
    }
  }

  // canais misto (1 por modo: 2v2,3v3,4v4)
  for (const mode of ["2v2", "3v3", "4v4"]) {
    const channelName = `${modeToChannel(mode)}-misto`;
    const channel = await getOrCreateTextChannel(guild, channelName, catMisto.id);

    await indexExistingTickets(channel);

    for (const baseValue of VALUES) {
      // cria filas internas por emuCount
      for (const emuCount of (MISTO_EMU_OPTIONS[mode] || [])) {
        getQueueSet(makeTicketKey("misto", mode, baseValue, emuCount));
      }

      await upsertTicketMessage(guild, channel, "misto", mode, baseValue);
    }
  }
}

// ======= CLIENT =======
const client = new Client({
  intents: [GatewayIntentBits.Guilds],
  partials: [Partials.Channel],
});

client.commands = new Collection();

const setupCmd = new SlashCommandBuilder()
  .setName("setup_filas")
  .setDescription("Cria/atualiza filas Mobile/Emulador/Misto e tickets (sem duplicar).");

client.commands.set(setupCmd.name, setupCmd);

client.once("ready", async () => {
  console.log(`Logado como ${client.user.tag}`);
  await client.application.commands.set([setupCmd.toJSON()]);
  console.log("Comando /setup_filas registrado.");
});

client.on("interactionCreate", async (interaction) => {
  try {
    // slash
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === "setup_filas") {
        await interaction.reply({ content: "✅ Montando filas e tickets...", ephemeral: true });
        await setupAll(interaction.guild);
        return interaction.followUp({ content: "✅ Pronto! Filas atualizadas.", ephemeral: true });
      }
    }

    // botões
    if (!interaction.isButton()) return;

    const parts = interaction.customId.split("|");
    const action = parts.shift();
    const rest = parts.join("|");

    const userId = interaction.user.id;

    // sair pelo ticket base
    if (action === "leave_base") {
      const baseKey = rest; // group|mode|value

      // tenta remover só dessa base
      const removedKeyTicket = removeUserFromTicketBase(userId, baseKey);
      if (!removedKeyTicket) {
        return interaction.reply({ content: "Você não está nessa fila.", ephemeral: true });
      }

      const [group, mode, baseStr] = baseKey.split("|");
      await refreshTicket(interaction.guild, group, mode, Number(baseStr));

      return interaction.reply({ content: "🚪 Saiu da fila.", ephemeral: true });
    }

    // entrar (join)
    if (action === "join") {
      const keyTicket = rest; // group|mode|value|emuCount
      const { group, mode, baseValue } = parseTicketKey(keyTicket);

      // já está em outra fila?
      if (userInAnyQueue.has(userId)) {
        const cur = userInAnyQueue.get(userId);
        return interaction.reply({
          content: `Você já está em uma fila.\nFila atual: **${cur}**\nSaia dela antes.`,
          ephemeral: true
        });
      }

      const set = getQueueSet(keyTicket);

      if (set.has(userId)) return interaction.reply({ content: "Você já está nessa fila.", ephemeral: true });
      if (set.size >= 2) return interaction.reply({ content: "Essa fila já está cheia (2 líderes).", ephemeral: true });

      set.add(userId);
      userInAnyQueue.set(userId, keyTicket);

      await refreshTicket(interaction.guild, group, mode, baseValue);

      const matchChannel = await tryMatch(interaction.guild, keyTicket);

      if (matchChannel) {
        return interaction.reply({ content: `🎮 Sua partida foi criada: <#${matchChannel.id}>`, ephemeral: true });
      }

      return interaction.reply({ content: "✅ Entrou na fila. Aguardando outro líder...", ephemeral: true });
    }

    // confirmar/cancelar
    if (action === "confirm" || action === "cancel") {
      const keyTicket = rest;

      const match = matches.get(interaction.channel.id);
      if (!match) return interaction.reply({ content: "Essa partida já foi finalizada.", ephemeral: true });
      if (!match.leaders.includes(userId)) return interaction.reply({ content: "Você não faz parte dessa partida.", ephemeral: true });

      const mentionPlayers = match.leaders.map((id) => `<@${id}>`).join(" ");
      const mentionAdm = ADM_ROLE_ID && ADM_ROLE_ID !== "COLOQUE_AQUI_O_ID_DO_CARGO_ADM" ? ` <@&${ADM_ROLE_ID}>` : "";

      if (action === "cancel") {
        clearTimeout(match.timeout);
        matches.delete(interaction.channel.id);

        if (match.confirmMessageId) {
          const msg = await interaction.channel.messages.fetch(match.confirmMessageId).catch(() => null);
          if (msg) await msg.delete().catch(() => {});
        }

        await interaction.reply({ content: "❌ Você cancelou a partida.", ephemeral: true });
        await interaction.channel.send(`${mentionPlayers}${mentionAdm}\n❌ Partida **cancelada**.`);
        setTimeout(() => interaction.channel.delete().catch(() => {}), 10_000);
        return;
      }

      // confirm
      match.confirmed.add(userId);
      const missing = match.leaders.filter((id) => !match.confirmed.has(id));

      await interaction.reply({ content: "✅ Confirmado!", ephemeral: true });

      if (missing.length === 0) {
        clearTimeout(match.timeout);
        matches.delete(interaction.channel.id);

        if (match.confirmMessageId) {
          const msg = await interaction.channel.messages.fetch(match.confirmMessageId).catch(() => null);
          if (msg) await msg.delete().catch(() => {});
        }

        await interaction.channel.send(`${mentionPlayers}${mentionAdm}\n✅ **Aposta confirmada!** Aguarde o **ADM**.`);
      } else {
        await interaction.channel.send(`Aguardando confirmação de: ${missing.map((id) => `<@${id}>`).join(" ")}`);
      }
    }
  } catch (err) {
    console.error(err);
    if (interaction.isRepliable()) {
      interaction.reply({ content: "Deu erro. Olha o console do bot.", ephemeral: true }).catch(() => {});
    }
  }
});

client.login(DISCORD_TOKEN);
