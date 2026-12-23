import Innertube, { UniversalCache } from 'youtubei.js';

const instance = Innertube.create({
    cache: new UniversalCache(true)
});

export async function getInnertube() {
    return await instance;
}
