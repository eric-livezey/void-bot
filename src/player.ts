import { type AudioPlayer, AudioPlayerStatus, AudioResource, createAudioPlayer, createAudioResource, type CreateAudioResourceOptions, getVoiceConnection, type PlayerSubscription, VoiceConnection, VoiceConnectionStatus } from '@discordjs/voice';
import { ActionRowBuilder, type APIEmbedField, AttachmentBuilder, ButtonBuilder, ButtonStyle, Colors, ContainerBuilder, EmbedBuilder, type MessageActionRowComponentBuilder, MessageFlags, type MessagePayloadOption, type RestOrArray, SeparatorBuilder, type Snowflake, TextDisplayBuilder, time, TimestampStyles } from 'discord.js';
import { parseWebStream } from 'music-metadata';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import Innertube, { ClientType, UniversalCache, type YT, YTNodes } from 'youtubei.js';
import { BotguardService } from './innertube/botguard.js';
import { createStream, getInnertube } from './innertube/index.js';
import { channelURL, Duration, formatListItem, generateVideoThumbnailURL, getCachedThumbnailURL, normalizeOptions, normalizeURL, type Options, parseYTDuration, videoURL } from './utils.js';
import * as ytdlp from './ytdlp.js';

const AUDIO_CACHE_DIR = path.join('.', 'cache', 'audio');
const SHOULD_DOWNLOAD = false;
const MAX_RETRIES = 5;
const MAX_PAGE_SIZE = 20;
const DEFAULT_CREATE_AUDIO_RESOURCE_OPTIONS = Object.freeze({
    inlineVolume: true
}) satisfies CreateAudioResourceOptions<null>;

export interface TrackAuthor {
    /**
     * Author name.
     */
    readonly name: string | null;
    /**
     * URL to author.
     */
    readonly url: string | null;
    /**
     * URL to author icon.
     */
    readonly iconURL: string | null;
}

export type TrackAuthorOptions = Options<TrackAuthor>;

export interface TrackOptions {
    url?: string | undefined;
    thumbnail?: AttachmentBuilder | string | undefined;
    duration?: number | undefined;
    author?: TrackAuthorOptions | undefined;
    shouldPreload?: boolean;
}

export type PrepareFunction<M = null> = (player: Player) => Promise<AudioResource<M>> | AudioResource<M>;

/**
 * Represents a track to played by a player.
 */
export class Track<M = null> {
    /**
     * The title of the track.
     */
    public readonly title: string;
    /**
     * The URL to the track.
     */
    public readonly url: string | null;
    /**
     * The URL to the thumbnail image.
     */
    public readonly thumbnail: AttachmentBuilder | string | null;
    /**
     * The track's duration in milliseconds.
     */
    public readonly duration: number | null;
    /**
     * The track's author's info.
     */
    public readonly author: TrackAuthor;
    /**
     * `true` if the track should be preloaded before streaming.
     */
    public readonly shouldPreload: boolean;
    private audioResource: Promise<AudioResource<M> | null> | AudioResource<M> | null;
    private error: Error | null;
    private readonly preparefn: PrepareFunction<M>;
    /**
     * Returns the current state of the {@link AudioResource} object associated with the track.
     */
    public get resource(): Promise<AudioResource<M> | null> | AudioResource<M> | null {
        return this.audioResource;
    }
    /**
     * @param preparefn A function which resolves an {@link AudioResource} to be used.
     * @param title The title of the track.
     * @param options Track options.
     */
    public constructor(preparefn: PrepareFunction<M>, title: string, options?: TrackOptions) {
        this.audioResource = null;
        this.error = null;
        this.preparefn = preparefn;
        this.shouldPreload = options?.shouldPreload ?? false;
        this.title = title;
        options ??= {};
        this.url = options.url ?? null;
        this.thumbnail = options.thumbnail ?? null;
        this.duration = options.duration ?? null;
        this.author = {
            name: options.author?.name ?? null,
            url: options.author?.url ?? null,
            iconURL: options.author?.iconURL ?? null
        };
    }
    /**
     * Create a track from a URL. A track created this way will never be downloaded.
     *
     * @param url A url to an audio file.
     * @param title The title of the track.
     * @param options Track details.
     */
    public static async fromURL(url: URL | string, title?: string, options?: TrackOptions): Promise<Track> {
        url = new URL(url);
        const prepare = async () => {
            const res = await fetch(url);
            validateResponse(res);
            const stream = Readable.fromWeb(res.body);
            return createAudioResource(stream, { inlineVolume: true });
        };
        const res = await fetch(url);
        validateResponse(res);
        let metadata;
        try {
            metadata = await parseWebStream(res.body, res.headers.get('Content-Type') ?? undefined, { skipPostHeaders: true });
        } catch (e) {
            console.error(e);
        }
        const common = metadata?.common;
        title ??= common?.title || url.pathname.substring(url.pathname.lastIndexOf('/') + 1) || 'Unknown Title';
        options ??= {};
        if (common?.artist) {
            // NOTE: ID3 tags are stupidly inconsistent in their delimiters. Only id3v2.4 separates
            // by artists by a NULL byte but id3v2.4 is largely unsupported. Though not
            // standardized, ";" seems to be the most common delimiter which doesn't often present
            // issues when delimiting artists
            const artists = common.artist.split(';');
            options.author ??= { name: artists.length === 1 ? artists[0] : [artists.slice(0, -1).join(', '), ...artists.slice(-1)].join(' & ') };
        }
        if (metadata?.format.duration) {
            options.duration = metadata?.format.duration * 1000;
        }
        let picture;
        if (common?.picture && (picture = common.picture[0]) != null) {
            options.thumbnail = getCachedThumbnailURL(normalizeURL(url)) ?? new AttachmentBuilder(sharp(Buffer.from(picture.data)).resize(120), { name: 'thumbnail.png' });
        }
        options.url ??= url.toString();
        return new Track(prepare, title, options);
    }
    /**
     * Creates a track from a YouTube video ID.
     *
     * @param videoId A YouTube video ID.
     */
    public static async fromVideoId(videoId: string): Promise<Track> {
        const innertube = await getInnertube();
        const videoInfo = await innertube.getBasicInfo(videoId);
        return Track.fromVideoInfo(videoId, videoInfo);
    }
    /**
     * Creates a track from an innertube video info object.
     *
     * @param videoInfo An innertube video info object.
     */
    public static fromVideoInfo(videoId: string, videoInfo: YT.VideoInfo): Track {
        const { basic_info: basicInfo, playability_status: playabilityStatus } = videoInfo;
        if (playabilityStatus?.status !== 'OK') {
            const playabilityReason = playabilityStatus?.reason;
            throw new Error(
                playabilityReason == null
                    ? 'Cannot play video.'
                    : 'Cannot play video: ' + (playabilityStatus?.status === 'LOGIN_REQUIRED' && playabilityReason === 'Sign in to confirm your age'
                        ? 'Video is age restricted.'
                        : playabilityReason));
        }
        const prepare = _createInnertubePrepare(videoId);
        const duration = basicInfo.duration;
        const channel = basicInfo.channel;
        const channelId = channel?.id;
        const details = {
            url: videoURL(videoId, true),
            thumbnail: generateVideoThumbnailURL(videoId),
            duration: duration != null ? duration * 1000 : undefined,
            author: {
                name: basicInfo.author ?? channel?.name,
                url: channelId ? channelURL(channelId) : undefined
            }
        } satisfies TrackOptions;
        return new Track(prepare, basicInfo.title ?? 'Unknown', details);
    }
    /**
     * Creates a track from a YouTube video search result.
     * 
     * @param result A YouTube video search result.
     */
    public static fromSearchResult(result: YTNodes.Video): Track {
        const videoId = result.video_id;
        const prepare = _createInnertubePrepare(videoId);
        const details = {
            url: videoURL(videoId, true),
            thumbnail: generateVideoThumbnailURL(videoId),
            duration: result.duration.seconds * 1000,
            author: {
                name: result.author.name,
                url: result.author.url
            }
        } satisfies TrackOptions;
        return new Track(prepare, result.title.toString(), details);
    }
    /**
     * Creates a track from a playlist item.
     *
     * @param item A playlist item.
     */
    public static fromPlaylistItem(item: YTNodes.PlaylistVideo | YTNodes.LockupView): Track {
        if (item.is(YTNodes.LockupView)) {
            return this.fromLockupView(item);
        }
        const videoId = item.id;
        const prepare = _createInnertubePrepare(videoId);
        const details = {
            url: videoURL(videoId, true),
            thumbnail: generateVideoThumbnailURL(videoId),
            duration: item.duration.seconds * 1000,
            author: {
                name: item.author.name,
                url: item.author.url
            }
        } satisfies TrackOptions;
        return new Track(prepare, item.title.toString(), details);
    }
    public static fromLockupView(item: YTNodes.LockupView): Track {
        const videoId = item.content_id;
        if (videoId == null) {
            throw new Error('Video ID not found.');
        }
        const prepare = _createInnertubePrepare(videoId);
        let duration;
        const contentImage = item.content_image;
        if (contentImage?.is(YTNodes.ThumbnailView)) {
            const formattedDuration = contentImage.overlays.firstOfType(YTNodes.ThumbnailBottomOverlayView)?.badges.first()?.text;
            if (formattedDuration != null) {
                duration = parseYTDuration(formattedDuration);
            }
        }
        let author;
        const authorText = item.metadata?.metadata?.metadata_rows[0]?.metadata_parts?.[0]?.text;
        if (authorText != null) {
            author = {
                name: authorText.toString(),
                url: authorText.endpoint?.toURL()
            } satisfies TrackAuthorOptions;
        }
        const details = {
            url: videoURL(videoId, true),
            thumbnail: generateVideoThumbnailURL(videoId),
            duration,
            author
        } satisfies TrackOptions;
        return new Track(prepare, item.metadata?.title?.toString() ?? 'Unknown', details);
    }
    /**
     * Creates a track from an album item.
     * 
     * **NOTE**: This may have have different metadata than its YouTube video equivalent.
     *
     * @param item An album item.
     */
    public static fromAlbumItem(item: YTNodes.MusicResponsiveListItem): Track {
        const videoId = item.id;
        if (videoId == null) {
            throw new Error('Video ID not found.');
        }
        const prepare = _createInnertubePrepare(videoId);
        const seconds = item.duration?.seconds;
        const artist = item.artists?.[0];
        const details = {
            url: videoURL(videoId, true),
            thumbnail: generateVideoThumbnailURL(videoId),
            duration: seconds ? seconds * 1000 : undefined,
            author: {
                name: artist?.name,
                url: artist?.endpoint?.toURL()
            }
        } satisfies TrackOptions;
        return new Track(prepare, item.title?.toString() ?? 'Unknown', details);
    }
    /**
     * Returns whether the track has been resolved successfully.
     */
    public isResolved(): this is this & { resource: AudioResource<M>; } {
        return this.resource instanceof AudioResource;
    }
    /**
     * Returns whether the track has been prepared.
     */
    public isPrepared(): this is this & { resource: Promise<AudioResource<M> | null> | AudioResource<M> } {
        return this.audioResource != null;
    }
    /**
     * Reset the track which allows the audio resource to be created again.
     */
    public reset(): void {
        this.audioResource = null;
        this.error = null;
    }
    /**
     * Prepare the audio resource. If the resource is already being prepared, nothing will happen.
     *
     * @param player The player to prepare the track for.
     */
    public prepare(player: Player): void {
        if (!this.isPrepared()) {
            this.audioResource = new Promise<AudioResource<M>>(resolve => {
                resolve(this.preparefn(player));
            }).catch(error => {
                this.error = error;
                return null;
            });
        }
    }
    /**
     * Resolve the audio resource.
     *
     * @param player The player to prepare the track for.
     */
    public async resolve(player: Player): Promise<AudioResource<M>> {
        if (this.isResolved()) {
            return this.resource as AudioResource<M>;
        }
        this.prepare(player);
        this.audioResource = await this.resource;
        if (this.error != null || !this.isResolved()) {
            throw this.error ?? new Error('the resource could not be resolved to an AudioResource');
        }
        return this.resource as AudioResource<M>;
    }
    get formattedDuration() {
        if (this.duration === null && (!this.isResolved() || !this.resource.started)) {
            return null;
        }
        let formattedDuration = this.duration != null ? Duration.format(this.duration) : 'unknown';
        if (this.isResolved() && this.resource.started) {
            formattedDuration = `${Duration.format(this.resource.playbackDuration)}/${formattedDuration}`;
        }
        return formattedDuration;
    }
    get compactLines() {
        const lines = [this.url != null ? `**[${this.title}](${this.url})**` : this.title];
        const formattedDuration = this.formattedDuration;
        if (formattedDuration !== null) {
            lines.push(formattedDuration);
        }
        return lines;
    }
    /**
     * Returns a APIEmbed representation of the track.
     *
     * @param fields Additional embed fields.
     */
    public toMessage(...fields: RestOrArray<APIEmbedField>): MessagePayloadOption {
        const eb = new EmbedBuilder();
        const files: AttachmentBuilder[] = [];
        eb.setTitle(this.title);
        if (this.url != null) {
            eb.setURL(this.url);
        }
        if (this.author.name != null) {
            eb.setAuthor(normalizeOptions(this.author as TrackAuthor & { name: string }, true));
        }
        if (this.thumbnail != null) {
            if (this.thumbnail instanceof AttachmentBuilder) {
                let thumbnail;
                if (this.url && (thumbnail = getCachedThumbnailURL(normalizeURL(this.url)))) {
                    eb.setThumbnail(thumbnail);
                } else {
                    files.push(this.thumbnail);
                    eb.setThumbnail(`attachment://${this.thumbnail.name}`);
                }
            } else {
                eb.setThumbnail(this.thumbnail);
            }
        }
        const formattedDuration = this.formattedDuration;
        if (formattedDuration !== null) {
            eb.addFields({ name: 'Duration', value: formattedDuration, inline: true });
        }
        if (fields.length > 0) {
            eb.addFields(...fields);
        }
        return { embeds: [eb], files };
    }
}

/**
 * Represents a queue of tracks. Ensures that the first track is the queue is always prepared.
 */
export class Queue implements Iterable<Track<unknown>> {
    private readonly player: Player;
    private readonly list: Track<unknown>[];
    public constructor(player: Player) {
        this.player = player;
        this.list = [];
    }
    public get length(): number {
        return this.list.length;
    }
    public get duration(): number {
        return this.list.reduce((acc, track) => acc + (track.duration ?? 0), 0);
    }
    public [Symbol.iterator](): Iterator<Track<unknown>, BuiltinIteratorReturn, unknown> {
        return this.values();
    }
    public values(): ArrayIterator<Track<unknown>> {
        return this.list.values();
    }
    public push(value: Track<unknown>): number {
        const length = this.list.push(value);
        if (this.list.length === 1 && value.shouldPreload) {
            value.prepare(this.player);
        }
        return length;
    }
    public shift(): Track<unknown> | undefined {
        const value = this.list.shift();
        const first = this.list[0];
        if (first?.shouldPreload) {
            first.prepare(this.player);
        }
        return value;
    }
    public get(index: number): Track<unknown> {
        if (index < 0 || index >= this.list.length) {
            throw new RangeError(`index ${index} is out of bounds`);
        }
        return this.list[index]!;
    }
    public set(index: number, value: Track<unknown>): void {
        if (index < 0 || index >= this.list.length) {
            throw new RangeError(`index ${index} is out of bounds`);
        }
        this.list[index] = value;
        if (index === 0 && value.shouldPreload) {
            value.prepare(this.player);
        }
    }
    public remove(index: number): Track<unknown> {
        if (index < 0 || index >= this.list.length) {
            throw new RangeError(`index ${index} is out of bounds`);
        }
        const value = this.list.splice(index, 1)[0]!;
        let first;
        if (index === 0 && (first = this.list[0])?.shouldPreload) {
            first.prepare(this.player);
        }
        return value;
    }
    public move(source: number, destination: number): void {
        if (source < 0 || source >= this.list.length) {
            throw new RangeError(`index ${source} is out of bounds`);
        }
        if (destination < 0 || destination >= this.list.length) {
            throw new RangeError(`index ${destination} is out of bounds`);
        }
        const value = this.list.splice(source, 1)[0];
        this.list.splice(destination, 0, value!);
        let first;
        if ((source === 0 || destination === 0) && (first = this.list[0])?.shouldPreload) {
            first.prepare(this.player);
        }
    }
    public splice(start: number, deleteCount?: number): Track<unknown>[] {
        // explicitly passing undefined for deleteCount in Array.splice is converted to 0
        const part = this.list.splice(start, deleteCount ?? Infinity);
        let first;
        if ((deleteCount == null || deleteCount > 0) && (first = this.list[0])?.shouldPreload) {
            first.prepare(this.player);
        }
        return part;
    }
    public clear(): void {
        this.splice(0);
    }
    public shuffle(): void {
        let currentIndex = this.list.length, randomIndex;
        while (currentIndex > 0) {
            randomIndex = Math.floor(Math.random() * currentIndex);
            currentIndex--;
            [this.list[currentIndex], this.list[randomIndex]] = [this.list[randomIndex]!, this.list[currentIndex]!];
        }
        let first = this.list[0];
        if (first?.shouldPreload) {
            first.prepare(this.player);
        }
    }
}

/**
 * Represents a player for a guild.
 */
export class Player extends EventEmitter<{ error: [Error]; }> {
    /**
     * The id of the guild the player is associated with.
     */
    public readonly guildId: Snowflake;
    /**
     * The player's {@link Queue} of tracks.
     */
    public readonly queue: Queue;
    _loop: boolean;
    /**
     * Whether the player should loop the current track.
     */
    public set loop(value: boolean) {
        this._loop = value;
        const nowPlaying = this.nowPlaying;
        if (value && nowPlaying) {
            nowPlaying.reset();
            if (nowPlaying.shouldPreload) {
                nowPlaying.prepare(this);
            }
        }
    }
    public get loop(): boolean {
        return this._loop;
    }
    public readonly botguard: BotguardService;
    private static readonly cache = new Map<Snowflake, Player>();
    private nowPlayingTrack: Track<unknown> | null;
    private nowPlayingResource: AudioResource | null;
    private volume: number;
    private subscription: PlayerSubscription | null;
    private connection: VoiceConnection | null;
    private audioPlayer: AudioPlayer;
    private readonly innertube: Promise<Innertube>;
    /**
     * The currently playing track.
     */
    public get nowPlaying(): Track<unknown> | null {
        return this.nowPlayingTrack;
    }

    private constructor(guildId: string) {
        super();
        this.guildId = guildId;
        this.queue = new Queue(this);
        this._loop = false;
        this.nowPlayingTrack = null;
        this.nowPlayingResource = null;
        this.volume = 1;
        this.connection = null;
        this.subscription = null;
        this.innertube = Innertube.create({
            cache: new UniversalCache(true, `./.cache/innertube/${guildId}`),
            client_type: ClientType.VISIONOS
        });
        this.botguard = new BotguardService();
        const audioPlayer = createAudioPlayer();
        audioPlayer.on(AudioPlayerStatus.Idle, async oldState => {
            if (oldState.status !== AudioPlayerStatus.Idle) {
                await this.next().catch(error => { this.emit('error', error); });
            }
        });
        audioPlayer.on('error', async error => {
            this.emit('error', error);
            await this.skip();
        });
        this.audioPlayer = audioPlayer;
    }

    /**
     * Returns the player associated with `guildId` or creates a new one if one does not yet exist.
     *
     * @param guildId A guild ID.
     */
    public static of(guildId: Snowflake): Player {
        let player = this.cache.get(guildId);
        if (!player) {
            player = new Player(guildId);
            player.on('error', error => {
                console.error(error);
            });
            this.cache.set(guildId, player);
        }
        return player;
    }
    /**
     * Returns whether the player is ready to play audio.
     */
    public isReady(): boolean {
        const connection = this.getConnection();
        return connection != null && connection.state.status !== VoiceConnectionStatus.Destroyed && connection.state.status !== VoiceConnectionStatus.Disconnected;
    }
    /**
     * Returns whether the player is currently playing a track.
     */
    public isPlaying(): this is this & { nowPlaying: Track } {
        return this.nowPlaying != null;
    }
    /**
     * Returns whether the player is paused.
     */
    public isPaused(): boolean {
        return this.audioPlayer.state.status === AudioPlayerStatus.Paused;
    }
    /**
     * Returns the volume of the player.
     */
    public getVolume(): number {
        return this.volume;
    }
    /**
     * Set the volume of the player.
     *
     * @param value A percentage.
     */
    public setVolume(value: number): void {
        if (value < 0) {
            throw new RangeError('volume must be a positive number');
        }
        this.volume = value;
        if (this.isPlaying() && this.nowPlayingResource?.volume != null) {
            this.nowPlayingResource.volume.setVolume(value);
        }
    }
    /**
     * Returns the {@link VoiceConnection} the player is subscribed to.
     */
    public getConnection(): VoiceConnection | null {
        if (this.connection == null || this.connection.state.status === VoiceConnectionStatus.Destroyed) {
            this.setConnection(getVoiceConnection(this.guildId) ?? null);
        }
        return this.connection;
    }
    /**
     * Set the {@link VoiceConnection} the player should be subscribed to.
     * 
     * @param value 
     */
    public setConnection(value: VoiceConnection | null): void {
        if (this.subscription != null) {
            this.subscription.unsubscribe();
        }
        if (value == null || value.state?.status === VoiceConnectionStatus.Destroyed || value.state?.status === VoiceConnectionStatus.Disconnected) {
            this.stop();
        } else if (value instanceof VoiceConnection) {
            this.setConnection(null);
            this.subscription = value.subscribe(this.audioPlayer)!;
            value.on('stateChange', (_oldState, newState) => {
                if (newState.status === VoiceConnectionStatus.Destroyed || newState.status === VoiceConnectionStatus.Disconnected) {
                    this.stop();
                }
            });
            value.on('error', error => {
                this.stop();
                this.emit('error', error);
            });
        } else {
            throw new TypeError('connection must be an instance of VoiceConnection or null');
        }
        this.connection = value;
    }
    /**
     * Plays a track or pushes it to the queue.
     *
     * @param track A track.
     */
    public async enqueue(track: Track<unknown>): Promise<number> {
        if (!this.isPlaying()) {
            return this.play(track).then(() => 0).catch(() => -1);
        }
        return this.queue.push(track);
    }
    /**
     * Pauses the player.
     */
    public pause(): boolean {
        if (this.isPlaying() && !this.isPaused()) {
            if (this.audioPlayer.pause()) {
                return true;
            } else {
                throw new Error('failed to pause the track');
            }
        }
        return false;
    }
    /**
     * Unpauses the player.
     */
    public unpause(): boolean {
        if (this.isPlaying() && this.isPaused()) {
            if (this.audioPlayer.unpause()) {
                return true;
            } else {
                throw new Error('failed to unpause the track');
            }
        }
        return false;
    }
    /**
     * Stops the player and clears the queue.
     */
    public stop(): void {
        this.queue.clear();
        this.loop = false;
        this.nowPlayingTrack = null;
        this.audioPlayer.stop(true);
    }
    /**
     * Skips the current track.
     */
    public async skip(): Promise<Track<unknown> | null> {
        this.loop = false;
        const track = this.nowPlaying;
        await this.next();
        return track;
    }
    /**
     * Destroys the player.
     */
    public destroy(): void {
        this.stop();
        Player.cache.delete(this.guildId);
    }

    public generateQueueMessage(page: number): MessagePayloadOption {
        const totalPages = Math.max(Math.ceil(this.queue.length / MAX_PAGE_SIZE) - 1, 0);
        if (page < 0 || totalPages > 0 && page > totalPages || !Number.isSafeInteger(page)) {
            throw new RangeError(`page ${page} is invalid`);
        }
        if (!this.isPlaying()) {
            return { components: [new TextDisplayBuilder().setContent('Nothing is playing.')] };
        }
        const container = new ContainerBuilder()
            .setAccentColor(Colors.DarkButNotBlack);
        // now playing
        if (page === 0) {
            container
                .addTextDisplayComponents(
                    new TextDisplayBuilder()
                        .setContent(
                            [
                                '### Now Playing:',
                                ...this.nowPlaying.compactLines
                            ].join('\n')
                        )
                );
        }
        // up next
        if (this.queue.length > 0) {
            if (page === 0) {
                container.addSeparatorComponents(new SeparatorBuilder());
            }
            const start = page * MAX_PAGE_SIZE;
            container.addTextDisplayComponents(
                new TextDisplayBuilder()
                    .setContent(
                        [
                            '### Up Next:',
                            ...this.queue.values()
                                .drop(start)
                                .take(MAX_PAGE_SIZE)
                                .map((track, index) => formatListItem(`${index + start + 1}.`, track.compactLines))
                        ].join('\n')
                    )
            );
        }
        // footer
        const footerLines = [
            `-# ${this.queue.length + 1} ${this.queue.length > 0 ? 'items' : 'item'} (${Duration.format((this.nowPlaying.duration ?? 0) + this.queue.duration)}) | ${time(new Date(), TimestampStyles.RelativeTime)}`
        ];
        if (this.queue.length > MAX_PAGE_SIZE) {
            footerLines.push(`-# Page ${page + 1}/${totalPages + 1}`);
        }
        container.addTextDisplayComponents(
            new TextDisplayBuilder()
                .setContent(footerLines.join('\n'))
        );
        // actions
        const actionRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
        if (page > 0) {
            actionRow.addComponents(
                new ButtonBuilder()
                    .setEmoji('⬅️')
                    .setStyle(ButtonStyle.Secondary)
                    .setCustomId(`QUEUE_PAGE:${page - 1}`)
            );
        }
        actionRow.addComponents(
            new ButtonBuilder()
                .setEmoji('🔄')
                .setStyle(ButtonStyle.Secondary)
                .setCustomId(`QUEUE_PAGE:${page}`)
        );
        if (page < totalPages) {
            actionRow.addComponents(
                new ButtonBuilder()
                    .setEmoji('➡️')
                    .setStyle(ButtonStyle.Secondary)
                    .setCustomId(`QUEUE_PAGE:${page + 1}`)
            );
        }
        return {
            flags: MessageFlags.IsComponentsV2,
            components: [container, actionRow]
        };
    }

    public async getInnertube(): Promise<Innertube> {
        return await this.innertube;
    }

    private async next(): Promise<void> {
        if (this.audioPlayer.state.status !== AudioPlayerStatus.Idle) {
            this.audioPlayer.stop(true);
            return;
        }
        if (this.loop && this.isPlaying()) {
            if (this.nowPlaying.isResolved()) {
                this.nowPlaying.reset();
            }
            await this.play(this.nowPlaying).catch(() => { this.skip() });
        } else {
            const track = this.queue.shift();
            if (track) {
                await this.play(track).catch(() => { this.skip() });
            } else {
                this.stop();
            }
        }
    }
    private async play(track: Track<unknown>): Promise<void> {
        if (!this.isReady()) {
            this.stop();
            throw new Error('the audio connection was invalidated');
        }
        this.nowPlayingTrack = track;
        let resource;
        try {
            resource = await track.resolve(this);
        } catch (e) {
            this.nowPlayingTrack = null;
            console.error(e);
            throw e;
        }
        if (this.nowPlayingTrack !== track) {
            // The player was stopped before the track resolved, so don't play it
            this.nowPlayingTrack = null;
            return;
        }
        this.nowPlayingResource = resource;
        if (resource.volume) {
            resource.volume.setVolume(this.getVolume());
        }
        this.audioPlayer.play(resource);
        if (this.isPaused()) {
            this.unpause();
        }
        if (this.loop) {
            // If looping, prepare the track again
            track.reset();
            track.resolve(this);
        }
    }
}

function validateResponse(res: Response): asserts res is Response & { body: Exclude<Response['body'], null> } {
    if (!res.ok) {
        throw new Error(`Request to ${res.url} responded with ${res.status} ${res.statusText}`);
    }
    if (!res.body) {
        throw new Error(`Request to ${res.url} did not return a response body.`);
    }
    const contentType = res.headers.get('Content-Type');
    if (!contentType || !contentType.startsWith('audio/') && !contentType.startsWith('video/')) {
        throw new Error(`Unsupported Mime Type: ${contentType}`);
    }
}

function _createInnertubePrepare(videoId: string, shouldDownload = SHOULD_DOWNLOAD): PrepareFunction {
    if (shouldDownload) {
        // Default to yt-dlp for downloads
        return _createYtDlpPrepare(videoId, shouldDownload);
    }
    return _createStreamPrepare(async (player) => {
        try {
            return Readable.fromWeb(
                await createStream(videoId, await player.getInnertube().then(({ actions }) => actions), player.botguard)
            )
        } catch (e) {
            console.warn('[WARNING]', `Couldn\'t play ${videoId} natively, falling back to yt-dlp`, e);
            return await ytdlp.createStream(videoId, MAX_RETRIES);
        }
    });
}

function _createYtDlpPrepare(videoId: string, shouldDownload = SHOULD_DOWNLOAD): PrepareFunction {
    if (shouldDownload) {
        return _createDownloadPrepare(videoId, path => ytdlp.download(videoId, path, MAX_RETRIES));
    } else {
        return _createStreamPrepare(() => ytdlp.createStream(videoId, MAX_RETRIES));
    }
}

function _createDownloadPrepare(id: string, fn: (path: string) => Promise<void>): PrepareFunction {
    if (!existsSync(AUDIO_CACHE_DIR)) {
        mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
    }
    const file = path.join(AUDIO_CACHE_DIR, `${id}.webm`);
    return async function prepare() {
        if (existsSync(file)) {
            return createAudioResource(file, DEFAULT_CREATE_AUDIO_RESOURCE_OPTIONS);
        } else {
            return fn(file).then(() => createAudioResource(file, DEFAULT_CREATE_AUDIO_RESOURCE_OPTIONS));
        }
    }
}

function _createStreamPrepare(fn: (player: Player) => Promise<Readable> | Readable): PrepareFunction {
    return async function (player) {
        return createAudioResource(await fn(player), DEFAULT_CREATE_AUDIO_RESOURCE_OPTIONS);
    }
}
