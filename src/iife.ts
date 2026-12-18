import { createArcade } from './client/createArcade';
import { installSharedVaultResolver } from './client/vaultResolver';
import { ARCADE_CHANNEL, ARCADE_SDK_VERSION } from './protocol';

const api = {
    version: ARCADE_SDK_VERSION,
    channel: ARCADE_CHANNEL,
    createArcade,
    installSharedVaultResolver,
};

if (typeof window !== 'undefined') {
    (window as unknown as Record<string, unknown>).OrbisArcade = api;
}

export default api;
