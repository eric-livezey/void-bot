import type { ReloadPlaybackContext } from 'googlevideo/protos';
import { SabrStream } from 'googlevideo/sabr-stream';
import { buildSabrFormat, EnabledTrackTypes } from 'googlevideo/utils';
import type { ReadableStream } from 'node:stream/web';
import Innertube, { Constants, Platform, UniversalCache, Utils, YT, YTMusic, type Actions, type ApiResponse, type Types } from 'youtubei.js';
import type { BotguardService } from './botguard.js';

Platform.shim.eval = async (data: Types.BuildScriptResult) => {
    return new Function(data.output)();
};

const innertube = Innertube.create({
    cache: new UniversalCache(true, './.cache/innertube')
});

export async function getInnertube() {
    return await innertube;
}

/**
 * Creates a stream of the best audio track available for a video.
 * 
 * @param videoId The ID of a YouTube video
 * @param actions An `Actions` instance to dispatch requests with
 * @param botguardService A `BotguardService` instance
 * @returns A readable stream
 */
export async function createStream(videoId: string, actions: Actions, botguardService: BotguardService): Promise<ReadableStream> {
    const playerResponse = await fetchPlayer(videoId, actions);

    const cpn = Utils.generateRandomString(16);
    const trackInfo = new YTMusic.TrackInfo([playerResponse], actions, cpn);
    const { playability_status: playabilityStatus, basic_info: basicInfo, streaming_data: streamingData } = trackInfo;

    if (playabilityStatus?.status !== 'OK') {
        throw new Error(`Cannot play video: ${playabilityStatus?.reason}`);
    }

    const isLive = basicInfo.is_live;
    const isPostLiveDvr = basicInfo.is_post_live_dvr === true ||
        (basicInfo.is_live_content === true && (streamingData?.dash_manifest_url ?? streamingData?.hls_manifest_url) !== undefined);

    const serverAbrStreamingUrl = streamingData?.server_abr_streaming_url;
    if (!serverAbrStreamingUrl) {
        // Stream is not SABR, so use the standard download method.
        return trackInfo.download({ type: 'audio', quality: 'best' });
    }

    // Handle PO token minting
    let playbackWebPoTokenContentBinding: string = videoId;
    let playbackWebPoTokenCreationLock = false;
    let playbackWebPoToken: Uint8Array<ArrayBufferLike> | undefined;
    let coldStartToken: Uint8Array<ArrayBufferLike> | undefined;

    async function mintContentWebPO() {
        if (!playbackWebPoTokenContentBinding || playbackWebPoTokenCreationLock) return;

        playbackWebPoTokenCreationLock = true;
        try {
            coldStartToken = Buffer.from(botguardService.mintColdStartToken(playbackWebPoTokenContentBinding));

            if (!botguardService.isInitialized()) {
                await botguardService.reinitialize();
            }

            if (botguardService.integrityTokenBasedMinter) {
                playbackWebPoToken = await botguardService.integrityTokenBasedMinter.mint(decodeURIComponent(playbackWebPoTokenContentBinding));
            }
        } catch (err) {
            console.error('[Player]', 'Error minting WebPO token', err);
        } finally {
            playbackWebPoTokenCreationLock = false;
        }
    }

    const { context: { client }, player } = actions.session;
    if (!player) {
        throw new Error('No player found.');
    }

    const videoPlaybackUstreamerConfig = trackInfo.player_config?.media_common_config
        ?.media_ustreamer_request_config?.video_playback_ustreamer_config;
    if (!videoPlaybackUstreamerConfig) {
        throw new Error('Video streaming config not found.');
    }

    // Configure SABR stream
    const sabr = new SabrStream({
        videoId,
        serverAbrStreamingUrl: await player.decipher(
            serverAbrStreamingUrl
        ),
        videoPlaybackUstreamerConfig,
        clientInfo: {
            osName: client.osName,
            osVersion: client.osVersion,
            clientName: parseInt(Constants.CLIENT_NAME_IDS[client.clientName as keyof typeof Constants.CLIENT_NAME_IDS]),
            clientVersion: client.clientVersion
        },
        formats: streamingData.adaptive_formats
            .filter(format => format.is_original !== false)
            .map(buildSabrFormat),
        callbacks: {
            async onMintPoToken() {
                if (!playbackWebPoToken) {
                    if (isLive) {
                        await mintContentWebPO();
                    } else {
                        mintContentWebPO();
                    }
                }

                return playbackWebPoToken ?? coldStartToken ?? Buffer.from([]);
            },
            async onReloadPlayerResponse(reloadContext) {
                console.info('[SABR]', 'Reloading player response...');

                const actions = trackInfo.actions;
                const reloadedPlayerResponse = await fetchPlayer(videoId, actions, reloadContext);

                const reloadedVideoInfo = new YT.VideoInfo([reloadedPlayerResponse], actions, cpn);

                const player = actions.session.player;
                if (!player) {
                    throw new Error('No player found.');
                }

                const videoPlaybackUstreamerConfig = trackInfo.player_config?.media_common_config
                    ?.media_ustreamer_request_config?.video_playback_ustreamer_config;
                if (!videoPlaybackUstreamerConfig) {
                    throw new Error('Video streaming config not found.');
                }

                return {
                    serverAbrStreamingUrl: await player.decipher(reloadedVideoInfo.streaming_data?.server_abr_streaming_url),
                    videoPlaybackUstreamerConfig
                }
            }
        }
    });

    sabr.on('error', (e) => {
        console.error('[SABR]', 'Error', e);
    });

    sabr.on('streamProtectionStatusUpdate', (status) => {
        if (status.status !== 1) {
            console.info('[SABR]', 'Status', status);
        }
    });

    // Start the stream
    const { audioStream } = sabr.start({
        audioPreferences: {
            preferredAudioCodec: 'opus'
        },
        enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
        isPostLiveDvr
    });

    return audioStream;
}

export async function fetchPlayer(videoId: string, actions: Actions, reloadContext?: ReloadPlaybackContext): Promise<ApiResponse> {
    return actions.execute('/player', {
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
        playbackContext: {
            contentPlaybackContext: {
                signatureTimestamp: actions.session.player?.signature_timestamp
            },
            reloadPlaybackContext: reloadContext
        }
    });
}
