import { BotGuardClient, parseChallengeData } from 'bgutils-js/botguard';
import type { IBotguardClientSideBgChallenge, WebPoSignalOutput } from 'bgutils-js/shared-types';
import { buildURL, GOOG_API_KEY, USER_AGENT } from 'bgutils-js/utils';
import { createColdStartToken, WebPoMinter } from 'bgutils-js/webpo';
// @ts-expect-error: @types/jsdom must not have it's typings included because it overrides some of node's global typings with
// incompatible DOM typings.
import { JSDOM } from 'jsdom';
import { normalizeOptions } from '../utils.js';

// Override the instanceof operators for Function and Uint8Array to include dom constructors since bgutils uinterally checks
// the minting functions against these types
const functionConstructors: (abstract new () => any)[] = [];
const functionHasInstance = Function[Symbol.hasInstance];
Object.defineProperty(Function, Symbol.hasInstance, {
    value: function (value: unknown) {
        return functionHasInstance.call(Function, value)
            || functionConstructors.some((constructor) => value instanceof constructor)
    }
});
const uint8ArrayConstructors: (abstract new () => any)[] = [];
const uint8ArrayHasInstance = Uint8Array[Symbol.hasInstance];
Object.defineProperty(Uint8Array, Symbol.hasInstance, {
    value: function (value: unknown) {
        return uint8ArrayHasInstance.call(Uint8Array, value)
            || uint8ArrayConstructors.some((constructor) => value instanceof constructor)
    }
});

function createDOM() {
    const dom = new JSDOM('<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>', {
        url: 'https://www.youtube.com/',
        referrer: 'https://www.youtube.com/',
        resources: {
            userAgent: USER_AGENT
        },
        runScripts: 'dangerously'
    });

    // Add constructors to instanceof
    functionConstructors.push(dom.window.Function);
    uint8ArrayConstructors.push(dom.window.Uint8Array);

    return dom;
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

        // Create a DOM
        const dom = createDOM();

        // Execute the interpreter script
        dom.window.eval(interpreterJavascript);

        // Create a new client
        const botguardClient = this.botguardClient = await BotGuardClient.create(
            normalizeOptions({
                globalObject: dom.window.globalThis,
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
