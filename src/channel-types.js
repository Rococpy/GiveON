import { ChannelType } from 'discord.js';

// Both support ordinary bot messages; forum/media channels require thread creation.
export const MESSAGE_CHANNEL_TYPES = Object.freeze([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
export const isMessageChannel = channel => Boolean(channel && MESSAGE_CHANNEL_TYPES.includes(channel.type));
