import { BotGuardClient, parseChallengeData } from 'bgutils-js/botguard';
import type { IBotguardClientSideBgChallenge, WebPoSignalOutput } from 'bgutils-js/shared-types';
import { buildURL, GOOG_API_KEY, USER_AGENT } from 'bgutils-js/utils';
import { createColdStartToken, WebPoMinter } from 'bgutils-js/webpo';
// @ts-expect-error: @types/jsdom must not have it's typings included because it overrides some of node's global typings with
// incompatible DOM typings.
import { JSDOM } from 'jsdom';
import { normalizeOptions } from '../utils.js';

// Pretend we're YouTube, this is necessary to correctly execute the interpeter JS
const dom = new JSDOM('<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>', {
    url: 'https://www.youtube.com/',
    referrer: 'https://www.youtube.com/',
    resources: {
        userAgent: USER_AGENT
    }
});

// Assign dom properties to the global this
Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    origin: dom.window.origin
});

if (!Reflect.has(globalThis, 'navigator')) {
    Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator });
}

export class BotguardService {
    private readonly waaRequestKey = 'O43z0dpjhgX20SCx4KAo';

    public botguardClient: BotGuardClient | undefined;
    public initializationPromise: Promise<BotGuardClient | undefined> | null = null;
    public integrityTokenBasedMinter: WebPoMinter | undefined;
    public bgChallenge: IBotguardClientSideBgChallenge | undefined;

    async init() {
        if (this.initializationPromise) {
            return await this.initializationPromise;
        }

        return this.setup();
    }

    private async setup() {
        if (this.initializationPromise)
            return await this.initializationPromise;

        this.initializationPromise = this._initialize();

        try {
            this.botguardClient = await this.initializationPromise;
            return this.botguardClient;
        } finally {
            this.initializationPromise = null;
        }
    }

    private async _initialize() {
        // Fetch a challenge
        const challengeResponse = await fetch(buildURL('Create', true), {
            method: 'POST',
            headers: {
                'content-type': 'application/json+protobuf',
                'x-goog-api-key': GOOG_API_KEY,
                'x-user-agent': 'grpc-web-javascript/0.1'
            },
            body: JSON.stringify([this.waaRequestKey])
        });

        const challengeResponseData = await challengeResponse.json();

        if (typeof challengeResponseData !== 'object' || challengeResponseData === null) {
            console.error('[Botguard]', 'Unexpected challenge response data:', challengeResponseData);
            return;
        }

        // Parse challenge data
        const bgChallenge = this.bgChallenge = parseChallengeData(challengeResponseData);

        if (!bgChallenge) {
            console.error('[Botguard]', 'Could not parse challenge data.');
            return;
        }

        const interpreterHash = bgChallenge.interpreterHash;
        const interpreterJavascript = bgChallenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;

        if (!interpreterHash || !interpreterJavascript) {
            console.error('[Botguard]', 'Could not get interpreter javascript. Interpreter Hash:', bgChallenge.interpreterHash);
            return;
        }

        // Execute the interpreter script
        new Function(interpreterJavascript)();

        // Create a new client
        const botguardClient = this.botguardClient = await BotGuardClient.create(
            normalizeOptions({
                globalObject: globalThis,
                globalName: bgChallenge.globalName,
                program: bgChallenge.program
            })
        );

        const webPoSignalOutput: WebPoSignalOutput = [];
        const botguardResponse = await botguardClient.snapshot({ webPoSignalOutput });

        // Fetch the integrity token
        const integrityTokenResponse = await fetch(buildURL('GenerateIT', true), {
            method: 'POST',
            headers: {
                'content-type': 'application/json+protobuf',
                'x-goog-api-key': GOOG_API_KEY,
                'x-user-agent': 'grpc-web-javascript/0.1'
            },
            body: JSON.stringify([this.waaRequestKey, botguardResponse])
        });

        const integrityTokenResponseData = await integrityTokenResponse.json();

        if (!Array.isArray(integrityTokenResponseData)) {
            console.error('[Botguard]', 'Unexpected integrity token response data:', integrityTokenResponseData);
            return;
        }

        const integrityToken = integrityTokenResponseData[0];

        if (typeof integrityToken !== 'string') {
            console.error('[Botguard]', 'Could not get integrity token. Interpreter Hash:', bgChallenge.interpreterHash);
            return;
        }

        // Mint the PO token
        this.integrityTokenBasedMinter = await WebPoMinter.create({ integrityToken }, webPoSignalOutput);

        return this.botguardClient;
    }

    public mintColdStartToken(contentBinding: string) {
        return createColdStartToken(contentBinding);
    }

    public isInitialized() {
        return !!this.botguardClient && !!this.integrityTokenBasedMinter;
    }

    public dispose() {
        if (this.botguardClient && this.bgChallenge) {
            this.botguardClient.shutdown();
            this.botguardClient = undefined;
            this.integrityTokenBasedMinter = undefined;
        }
    }

    public async reinitialize() {
        if (this.initializationPromise)
            return this.initializationPromise;
        this.dispose();
        return this.setup();
    }
}

export const botguardService = new BotguardService();
