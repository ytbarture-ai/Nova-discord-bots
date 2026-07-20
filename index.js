/**
 * ============================================================
 *  AUTOMOD BOT - Discord.js v14
 *  Inspiré des fonctionnalités "Premium Automod" de :
 *  Dyno, Draftbot, Honeypot, Carl-bot
 * ------------------------------------------------------------
 *  Fonctionnalités incluses :
 *   - Anti-spam (messages répétés / trop rapides)
 *   - Anti-invitations Discord
 *   - Anti-liens (avec whitelist de domaines)
 *   - Filtre de mots interdits
 *   - Anti-mention massive (@everyone/@here spam, mass ping)
 *   - Anti-majuscules (CAPS LOCK)
 *   - Anti-raid (détection d'arrivées massives + compte récent)
 *   - Honeypot (salon piège = ban instantané)
 *   - Système d'avertissements (warns) avec sanctions progressives
 *   - Logs dans un salon dédié
 *   - Commandes de configuration (préfixe !)
 * ============================================================
 */

const {
  Client,
  GatewayIntentBits,
  Partials,
  PermissionsBitField,
  EmbedBuilder,
  Collection,
} = require('discord.js');
require('dotenv').config();

// ============================================================
// CONFIGURATION
// ============================================================
const CONFIG = {
  PREFIX: '!',

  // Salon où les logs de modération sont envoyés (nom du salon)
  LOG_CHANNEL_NAME: 'automod-logs',

  // Salon "piège" façon Honeypot : quiconque écrit dedans est banni instantanément
  HONEYPOT_CHANNEL_NAME: 'ne-pas-ecrire-ici',

  // Anti-spam
  SPAM: {
    MAX_MESSAGES: 5,       // nombre de messages
    INTERVAL_MS: 5000,     // ...en X millisecondes
    MAX_DUPLICATES: 3,     // messages identiques consécutifs tolérés
  },

  // Anti-mention
  MENTIONS: {
    MAX_MENTIONS_PER_MESSAGE: 5,
    BAN_ON_EVERYONE_SPAM: true,
  },

  // Anti-caps
  CAPS: {
    MIN_LENGTH: 10,        // longueur minimum du message pour vérifier
    MAX_CAPS_PERCENT: 70,  // % de majuscules toléré
  },

  // Anti-lien
  LINKS: {
    BLOCK_ALL_LINKS: false, // true = bloque tous les liens sauf whitelist
    WHITELIST_DOMAINS: ['tenor.com', 'giphy.com', 'youtube.com', 'youtu.be'],
    BLOCK_DISCORD_INVITES: true,
  },

  // Mots interdits (regex simples, insensible à la casse)
  BANNED_WORDS: [
    // Ajoute ici tes mots/expressions interdits
    'motinterdit1',
    'motinterdit2',
  ],

  // Anti-raid
  RAID: {
    JOIN_THRESHOLD: 10,      // nombre de joins
    JOIN_INTERVAL_MS: 10000, // ...en X ms déclenche le mode anti-raid
    MIN_ACCOUNT_AGE_MS: 1000 * 60 * 60 * 24 * 7, // 7 jours minimum
    LOCKDOWN_DURATION_MS: 1000 * 60 * 10, // verrouillage auto pendant 10 min
  },

  // Système de warns -> sanctions progressives
  WARN_THRESHOLDS: {
    3: 'mute_10m',
    5: 'mute_1h',
    7: 'kick',
    10: 'ban',
  },

  // Rôles/utilisateurs ignorés par l'automod (mettre les IDs)
  IGNORED_ROLE_IDS: [],
  IGNORED_USER_IDS: [],
};

// ============================================================
// CLIENT DISCORD
// ============================================================
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration,
  ],
  partials: [Partials.Message, Partials.Channel, Partials.GuildMember],
});

// Stockage en mémoire (remplaçable par une DB : SQLite, Mongo, etc.)
const userMessageLog = new Collection();   // anti-spam
const userWarns = new Collection();        // warns par utilisateur
const recentJoins = [];                    // anti-raid
let lockdownActive = false;

// ============================================================
// UTILITAIRES
// ============================================================

function isIgnored(member) {
  if (!member) return false;
  if (CONFIG.IGNORED_USER_IDS.includes(member.id)) return true;
  if (member.roles?.cache?.some((r) => CONFIG.IGNORED_ROLE_IDS.includes(r.id))) return true;
  if (member.permissions?.has(PermissionsBitField.Flags.Administrator)) return true;
  return false;
}

async function getLogChannel(guild) {
  return guild.channels.cache.find(
    (c) => c.name === CONFIG.LOG_CHANNEL_NAME && c.isTextBased()
  );
}

async function logAction(guild, { title, description, color = 0xff5555, fields = [] }) {
  const channel = await getLogChannel(guild);
  if (!channel) return;
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setColor(color)
    .addFields(fields)
    .setTimestamp();
  channel.send({ embeds: [embed] }).catch(() => {});
}

async function deleteAndWarn(message, reason) {
  try {
    await message.delete();
  } catch (_) {}

  await addWarn(message.member, reason, message.guild);

  message.channel
    .send(`⚠️ ${message.author}, ton message a été supprimé : **${reason}**`)
    .then((m) => setTimeout(() => m.delete().catch(() => {}), 5000))
    .catch(() => {});
}

async function addWarn(member, reason, guild) {
  if (!member) return;
  const current = (userWarns.get(member.id) || 0) + 1;
  userWarns.set(member.id, current);

  await logAction(guild, {
    title: '⚠️ Avertissement ajouté',
    description: `${member} a reçu un avertissement.\n**Raison :** ${reason}\n**Total :** ${current}`,
    color: 0xffaa00,
  });

  const sanction = CONFIG.WARN_THRESHOLDS[current];
  if (sanction) await applySanction(member, sanction, guild, `Seuil de ${current} avertissements atteint`);
}

async function applySanction(member, sanction, guild, reason) {
  try {
    switch (sanction) {
      case 'mute_10m':
        await member.timeout(10 * 60 * 1000, reason);
        break;
      case 'mute_1h':
        await member.timeout(60 * 60 * 1000, reason);
        break;
      case 'kick':
        await member.kick(reason);
        break;
      case 'ban':
        await member.ban({ reason });
        break;
    }
    await logAction(guild, {
      title: `🔨 Sanction appliquée : ${sanction}`,
      description: `${member} a reçu la sanction **${sanction}**\n**Raison :** ${reason}`,
      color: 0xff0000,
    });
  } catch (err) {
    console.error('Erreur sanction :', err);
  }
}

function containsBadWord(content) {
  const lower = content.toLowerCase();
  return CONFIG.BANNED_WORDS.some((word) => lower.includes(word.toLowerCase()));
}

function containsDiscordInvite(content) {
  return /(discord\.gg|discord(?:app)?\.com\/invite|dsc\.gg)\/\S+/i.test(content);
}

function extractLinks(content) {
  const regex = /https?:\/\/[^\s]+/gi;
  return content.match(regex) || [];
}

function isLinkWhitelisted(link) {
  try {
    const url = new URL(link);
    return CONFIG.LINKS.WHITELIST_DOMAINS.some((domain) => url.hostname.includes(domain));
  } catch {
    return false;
  }
}

function getCapsPercent(content) {
  const letters = content.replace(/[^a-zA-Z]/g, '');
  if (letters.length < CONFIG.CAPS.MIN_LENGTH) return 0;
  const upper = letters.replace(/[^A-Z]/g, '');
  return (upper.length / letters.length) * 100;
}

// ============================================================
// ANTI-SPAM (messages répétés / trop rapides)
// ============================================================
function checkSpam(message) {
  const key = message.author.id;
  const now = Date.now();
  const log = userMessageLog.get(key) || [];

  // Nettoyer les vieux messages hors intervalle
  const recent = log.filter((m) => now - m.time < CONFIG.SPAM.INTERVAL_MS);
  recent.push({ content: message.content, time: now });
  userMessageLog.set(key, recent);

  // Trop de messages dans l'intervalle
  if (recent.length > CONFIG.SPAM.MAX_MESSAGES) {
    return 'Spam détecté (trop de messages en peu de temps)';
  }

  // Messages dupliqués consécutifs
  const lastMessages = recent.slice(-CONFIG.SPAM.MAX_DUPLICATES);
  if (
    lastMessages.length === CONFIG.SPAM.MAX_DUPLICATES &&
    lastMessages.every((m) => m.content === lastMessages[0].content && m.content.length > 0)
  ) {
    return 'Spam détecté (messages dupliqués)';
  }

  return null;
}

// ============================================================
// EVENT : messageCreate -> cœur de l'automod
// ============================================================
client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;

  const member = message.member;

  // ---- Commandes préfixées ----
  if (message.content.startsWith(CONFIG.PREFIX)) {
    return handleCommand(message);
  }

  // ---- HONEYPOT : quiconque écrit ici est banni immédiatement ----
  if (message.channel.name === CONFIG.HONEYPOT_CHANNEL_NAME) {
    try {
      await message.delete();
      await member.ban({ reason: 'Honeypot : a écrit dans le salon piège' });
      await logAction(message.guild, {
        title: '🍯 Honeypot déclenché',
        description: `${message.author.tag} (${message.author.id}) a été banni pour avoir écrit dans le salon piège.`,
        color: 0x000000,
      });
    } catch (err) {
      console.error(err);
    }
    return;
  }

  if (isIgnored(member)) return;

  const content = message.content;

  // ---- Anti-spam ----
  const spamReason = checkSpam(message);
  if (spamReason) return deleteAndWarn(message, spamReason);

  // ---- Anti mot interdit ----
  if (containsBadWord(content)) {
    return deleteAndWarn(message, 'Utilisation d’un mot interdit');
  }

  // ---- Anti invitation Discord ----
  if (CONFIG.LINKS.BLOCK_DISCORD_INVITES && containsDiscordInvite(content)) {
    return deleteAndWarn(message, 'Partage d’invitation Discord non autorisé');
  }

  // ---- Anti-lien ----
  if (CONFIG.LINKS.BLOCK_ALL_LINKS) {
    const links = extractLinks(content);
    const hasBadLink = links.some((l) => !isLinkWhitelisted(l));
    if (hasBadLink) return deleteAndWarn(message, 'Lien non autorisé');
  }

  // ---- Anti mention massive ----
  const mentionCount = message.mentions.users.size + message.mentions.roles.size;
  if (mentionCount > CONFIG.MENTIONS.MAX_MENTIONS_PER_MESSAGE) {
    return deleteAndWarn(message, 'Mention massive (spam de pings)');
  }
  if (
    CONFIG.MENTIONS.BAN_ON_EVERYONE_SPAM &&
    (message.mentions.everyone) &&
    !member.permissions.has(PermissionsBitField.Flags.MentionEveryone)
  ) {
    await message.delete().catch(() => {});
    await applySanction(member, 'kick', message.guild, 'Tentative d’abus de @everyone/@here');
    return;
  }

  // ---- Anti-caps ----
  if (getCapsPercent(content) > CONFIG.CAPS.MAX_CAPS_PERCENT) {
    return deleteAndWarn(message, 'Trop de majuscules (CAPS LOCK)');
  }
});

// ============================================================
// EVENT : guildMemberAdd -> anti-raid + vérification compte
// ============================================================
client.on('guildMemberAdd', async (member) => {
  const now = Date.now();

  // Compte trop récent
  const accountAge = now - member.user.createdTimestamp;
  if (accountAge < CONFIG.RAID.MIN_ACCOUNT_AGE_MS) {
    await logAction(member.guild, {
      title: '🚩 Compte suspect détecté',
      description: `${member} a un compte créé il y a moins de ${Math.round(
        CONFIG.RAID.MIN_ACCOUNT_AGE_MS / (1000 * 60 * 60 * 24)
      )} jours.`,
      color: 0xffcc00,
    });
    // Option : kick auto pendant un raid actif
    if (lockdownActive) {
      await member.kick('Anti-raid : compte trop récent pendant un lockdown').catch(() => {});
      return;
    }
  }

  // Détection de raid (arrivées massives)
  recentJoins.push(now);
  while (recentJoins.length && now - recentJoins[0] > CONFIG.RAID.JOIN_INTERVAL_MS) {
    recentJoins.shift();
  }

  if (recentJoins.length >= CONFIG.RAID.JOIN_THRESHOLD && !lockdownActive) {
    lockdownActive = true;
    await logAction(member.guild, {
      title: '🚨 MODE ANTI-RAID ACTIVÉ 🚨',
      description: `Trop d’arrivées détectées (${recentJoins.length} en ${
        CONFIG.RAID.JOIN_INTERVAL_MS / 1000
      }s). Verrouillage temporaire activé.`,
      color: 0xff0000,
    });

    try {
      const everyoneRole = member.guild.roles.everyone;
      await member.guild.channels.cache
        .filter((c) => c.isTextBased())
        .forEach((c) =>
          c.permissionOverwrites
            .edit(everyoneRole, { SendMessages: false })
            .catch(() => {})
        );
    } catch (err) {
      console.error(err);
    }

    setTimeout(async () => {
      lockdownActive = false;
      try {
        const everyoneRole = member.guild.roles.everyone;
        await member.guild.channels.cache
          .filter((c) => c.isTextBased())
          .forEach((c) =>
            c.permissionOverwrites
              .edit(everyoneRole, { SendMessages: null })
              .catch(() => {})
          );
        await logAction(member.guild, {
          title: '✅ Mode anti-raid désactivé',
          description: 'Le verrouillage automatique a été levé.',
          color: 0x00ff00,
        });
      } catch (err) {
        console.error(err);
      }
    }, CONFIG.RAID.LOCKDOWN_DURATION_MS);
  }
});

// ============================================================
// COMMANDES DE MODÉRATION (préfixe !)
// ============================================================
async function handleCommand(message) {
  const args = message.content.slice(CONFIG.PREFIX.length).trim().split(/ +/);
  const command = args.shift().toLowerCase();

  const hasModPerms = message.member.permissions.has(
    PermissionsBitField.Flags.ModerateMembers
  );

  switch (command) {
    case 'warn': {
      if (!hasModPerms) return message.reply('❌ Tu n’as pas la permission.');
      const target = message.mentions.members.first();
      if (!target) return message.reply('Utilisation : `!warn @membre raison`');
      const reason = args.slice(1).join(' ') || 'Aucune raison fournie';
      await addWarn(target, reason, message.guild);
      message.reply(`✅ ${target} a été averti.`);
      break;
    }

    case 'warns': {
      const target = message.mentions.members.first() || message.member;
      const count = userWarns.get(target.id) || 0;
      message.reply(`${target} a **${count}** avertissement(s).`);
      break;
    }

    case 'clearwarns': {
      if (!hasModPerms) return message.reply('❌ Tu n’as pas la permission.');
      const target = message.mentions.members.first();
      if (!target) return message.reply('Utilisation : `!clearwarns @membre`');
      userWarns.delete(target.id);
      message.reply(`✅ Avertissements de ${target} réinitialisés.`);
      break;
    }

    case 'purge': {
      if (!hasModPerms) return message.reply('❌ Tu n’as pas la permission.');
      const amount = parseInt(args[0], 10);
      if (!amount || amount < 1 || amount > 100)
        return message.reply('Utilisation : `!purge <1-100>`');
      await message.channel.bulkDelete(amount + 1, true).catch(() => {});
      message.channel
        .send(`🧹 ${amount} messages supprimés.`)
        .then((m) => setTimeout(() => m.delete().catch(() => {}), 3000));
      break;
    }

    case 'lockdown': {
      if (!hasModPerms) return message.reply('❌ Tu n’as pas la permission.');
      lockdownActive = !lockdownActive;
      const everyoneRole = message.guild.roles.everyone;
      await message.channel.permissionOverwrites.edit(everyoneRole, {
        SendMessages: lockdownActive ? false : null,
      });
      message.reply(lockdownActive ? '🔒 Salon verrouillé.' : '🔓 Salon déverrouillé.');
      break;
    }

    case 'help': {
      const embed = new EmbedBuilder()
        .setTitle('📋 Commandes Automod')
        .setColor(0x5865f2)
        .setDescription(
          [
            '`!warn @membre raison` - Avertir un membre',
            '`!warns [@membre]` - Voir le nombre d’avertissements',
            '`!clearwarns @membre` - Réinitialiser les avertissements',
            '`!purge <nombre>` - Supprimer des messages',
            '`!lockdown` - Verrouiller/déverrouiller le salon',
          ].join('\n')
        );
      message.reply({ embeds: [embed] });
      break;
    }
  }
}

// ============================================================
// DÉMARRAGE
// ============================================================
client.once('ready', () => {
  console.log(`✅ Connecté en tant que ${client.user.tag}`);
  console.log(`🛡️  Automod actif sur ${client.guilds.cache.size} serveur(s)`);
});

client.login(process.env.DISCORD_TOKEN);
