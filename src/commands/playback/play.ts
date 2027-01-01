import { type Attachment, channelMention, EmbedBuilder, InteractionContextType, MessageFlags, PermissionsBitField, SlashCommandBuilder, SlashCommandStringOption } from 'discord.js';
import { Utils, type YT, YTNodes } from 'youtubei.js';
import { getInnertube } from '../../innertube/index.js';
import { Track } from '../../player.js';
import { bestThumbnail, channelURL, createVoiceConnection, extractPlaylistId, extractVideoId, isDiscordAttachmentURL, normalizeOptions, normalizeURL, playlistURL, resolveURL } from '../../utils.js';
import { MessageCommand, SlashCommand } from '../command.js';
import type { CommandContext, MessageCommandContext, SlashCommandContext } from '../commandContext.js';
import type { CommandManagers } from '../commandManager.js';
import resume from './resume.js';

export async function canManagePlayback(ctx: CommandContext<true>): Promise<boolean> {
    const { player } = ctx;
    if (player.isPlaying()) {
        if (ctx.isSlashCommand()) {
            await ctx.deferReply();
        }
        const me = await ctx.guild.members.fetchMe();
        const channel = me.voice.channel;
        if (channel) {
            if (ctx.member.voice.channelId === channel.id) {
                if (ctx.isOwner() || ctx.member.permissionsIn(channel).has(PermissionsBitField.Flags.Speak)) {
                    return true;
                } else {
                    await ctx.reply(`You don't have permission to speak in ${channelMention(channel.id)}.`);
                }
            } else {
                await ctx.reply('You must be in the same voice channel as the bot to use this command.');
            }
        } else {
            await ctx.reply('Nothing is playing.');
        }
    } else {
        await ctx.reply({ flags: MessageFlags.Ephemeral, content: 'Nothing is playing.' });
    }
    return false;
}

export async function canViewPlayback(ctx: CommandContext<true>): Promise<boolean> {
    const { player } = ctx;
    if (player.isPlaying()) {
        return true;
    } else {
        await ctx.reply({ flags: MessageFlags.Ephemeral, content: 'Nothing is playing.' });
    }
    return false;
}

export async function connectToSpeak(ctx: CommandContext<true>): Promise<boolean> {
    const channel = ctx.member.voice.channel;
    if (!channel) {
        await ctx.reply({ flags: MessageFlags.Ephemeral, content: 'You are not in a voice channel.' });
        return false;
    }
    if (!ctx.isOwner() && !ctx.member.permissionsIn(channel).has(PermissionsBitField.Flags.Speak)) {
        await ctx.reply({ flags: MessageFlags.Ephemeral, content: `You don't have permission to speak in ${channelMention(channel.id)}.` });
        return false;
    }
    if (ctx.isSlashCommand()) {
        await ctx.deferReply();
    }
    const me = await ctx.guild.members.fetchMe();
    if (!me.permissionsIn(channel).has(PermissionsBitField.Flags.Speak)) {
        await ctx.reply(`I don't have sufficient permissions to speak in ${channelMention(channel.id)}.`);
        return false;
    } else if (me.voice.channelId !== channel.id) {
        if (channel.joinable) {
            createVoiceConnection(channel);
            return true;
        } else {
            await ctx.reply(`I don't have sufficient permissions to connect to ${channelMention(channel.id)}.`);
            return false;
        }
    } else {
        return true;
    }
}

export async function playPlaylist(ctx: CommandContext<true>, playlist: YT.Playlist): Promise<void> {
    const { player } = ctx;
    let totalAdded = 0;
    do {
        for (const video of playlist.videos) {
            if (video.is(YTNodes.PlaylistVideo) && video.is_playable || video.is(YTNodes.LockupView)) {
                const track = Track.fromPlaylistItem(video);
                const index = await player.enqueue(track);
                // NOTE: Failed tracks are skipped if prepared during enqueue
                if (index === 0) {
                    await ctx.reply({ content: '**Now Playing**:', ...track.toMessage() });
                } else if (index > 0) {
                    totalAdded++;
                }
            }
        }
    } while (playlist.has_continuation && (playlist = await playlist.getContinuation()));

    const { info } = playlist;
    const eb = new EmbedBuilder()
        .setTitle(info.title ?? 'Unknown')
        .setURL(playlistURL(playlist.endpoint!.payload.playlistId))
        .setThumbnail(bestThumbnail(info.thumbnails).url);
    const { author, subtitle } = info;
    if (author) {
        eb.setAuthor({ name: author.name, url: author.endpoint?.toURL() ?? channelURL(author.id) });
    } else if (subtitle) {
        eb.setAuthor(normalizeOptions({ name: subtitle.toString(), url: subtitle.endpoint?.toURL() }))
    }
    await ctx.replyOrFollowUp({
        content: '**Added ' + totalAdded + ' tracks to the queue**:',
        embeds: [eb.toJSON()]
    });
}

export async function playTrack(ctx: CommandContext<true>, track: Track, thumbnailKey?: string): Promise<void> {
    const { player } = ctx;
    const position = await player.enqueue(track);
    if (position < 0) {
        await ctx.reply(`An error occurred while attempting to play the video.`);
    } else if (position === 0) {
        await ctx.reply({ content: '**Now Playing**:', ...track.toMessage() }, thumbnailKey);
    } else {
        await ctx.reply(
            {
                content: '**Added to the Queue**:',
                ...track.toMessage({ name: 'Position', value: position.toLocaleString(), inline: true })
            },
            thumbnailKey
        );
    }
}

export default async function execute(ctx: CommandContext<true>, { input, attachment }: { input?: string | undefined, attachment?: Attachment | undefined }): Promise<void> {
    if (await connectToSpeak(ctx)) {
        if (attachment) {
            try {
                const url = attachment.url;
                const track = await Track.fromURL(url);
                await playTrack(ctx, track);
            } catch {
                await ctx.reply('The URL is invalid.');
            }
        } else if (input != null) {
            const innertube = await getInnertube();
            const url = resolveURL(input);
            if (url) {
                // URL
                const videoId = extractVideoId(url);
                if (videoId != null) {
                    // video URL
                    let track;
                    try {
                        track = await Track.fromVideoId(videoId);
                    } catch (error) {
                        if (error instanceof Utils.InnertubeError) {
                            await ctx.reply('The video URL is invalid.');
                        } else if (Error.isError(error)) {
                            await ctx.reply(`Error: ${error.message}`);
                        } else {
                            console.error(error);
                            await ctx.reply('An unexpected error ocurred.');
                        }
                        return;
                    }
                    await playTrack(ctx, track);
                    return;
                }
                const playlistId = extractPlaylistId(url);
                if (playlistId != null) {
                    // playlist URL
                    const playlist = await innertube.getPlaylist(playlistId).catch(() => null);
                    if (playlist) {
                        await playPlaylist(ctx, playlist);
                    } else {
                        await ctx.reply('The playlist URL is invalid.');
                    }
                    return;
                }
                if (ctx.isOwner() || isDiscordAttachmentURL(url)) {
                    // Only allow discord attachments URLs for anyone who isn't the owner
                    try {
                        const track = await Track.fromURL(url);
                        await playTrack(ctx, track, normalizeURL(url));
                    } catch {
                        await ctx.reply('The URL could not be played.');
                    }
                } else {
                    await ctx.reply('Invalid URL.');
                }
            } else {
                // search query
                const search = await innertube.search(input, { type: 'video' });
                const video = search.results.firstOfType(YTNodes.Video);
                if (video) {
                    await playTrack(ctx, Track.fromSearchResult(video));
                } else {
                    await ctx.reply('There were no valid results for your query.');
                }
            }
        } else {
            await ctx.reply('You must provide a link or search query.');
        }
    }
}

const DEFAULT_MEMBER_PERMISSIONS = new PermissionsBitField([
    PermissionsBitField.Flags.Connect,
    PermissionsBitField.Flags.Speak
]).freeze();

const slashCommand = new SlashCommand<true>({
    data: new SlashCommandBuilder()
        .setName('play')
        .setDescription('Play something from YouTube.')
        .addStringOption(
            new SlashCommandStringOption()
                .setName('query')
                .setDescription('A YouTube link or search query.')
                .setRequired(true)
        )
        .setContexts(InteractionContextType.Guild)
        .setDefaultMemberPermissions(DEFAULT_MEMBER_PERMISSIONS.bitfield),
    async execute(ctx: SlashCommandContext<true>): Promise<void> {
        const options = ctx.interaction.options;

        const input = options.getString('query', true);

        await execute(ctx, { input });
    }
});
const messageCommand = new MessageCommand<true>({
    aliases: ['play'],
    memberPermissions: DEFAULT_MEMBER_PERMISSIONS,
    dmPermission: false,
    arguments: [{ name: 'query', optional: true }],
    description: 'Plays something from YouTube using the [query] as a link or search query. If any atachments are added the bot will attempt to play them as audio, otherwise if no query is provided the resume command will be executed.',
    async execute(ctx: MessageCommandContext<true>): Promise<void> {
        let [input] = ctx.getArguments(1);
        const attachment = ctx.message.attachments.first();

        if (!input && !attachment) {
            await resume(ctx);
            return;
        }

        if (input?.startsWith('<') && input.endsWith('>')) {
            // input is surrounded by sharp brackets, check if the inner content is a URL
            const innerContent = input.substring(1, input.length - 1);
            if (URL.canParse(innerContent)) {
                // input is a url with auto-embedding suppressed, so strip the sharp brackets
                input = innerContent;
            }
        }

        await execute(ctx, { input, attachment });
    }
});

export function registerPlayCommand({ slashCommands, messageCommands }: CommandManagers): void {
    slashCommands.register(slashCommand);
    messageCommands?.register(messageCommand);
}
