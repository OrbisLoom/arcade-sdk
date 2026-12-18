import type { SharedVaultEntry } from '../protocol';

export interface VaultResolverOptions {
    /**
     * Base URL prefix serving immutable shared assets on the sandbox domain.
     * Defaults to `'/vault/shared/'` (same-origin on the game sandbox host, zero CORS preflight).
     */
    readonly vaultBaseUrl?: string;
    /**
     * Mount prefix used inside game code (defaults to `'assets/'` matching `./assets/...`).
     */
    readonly localMountPrefix?: string;
}

/**
 * Transparently rewrites declared `sharedVault` relative asset requests (`./assets/<relPath>`)
 * to the global immutable Shared Vault URL (`/vault/shared/<relPath>`) across `fetch`,
 * `XMLHttpRequest`, and `HTMLImageElement.src`.
 *
 * Preserves directory hierarchy so relative companion files inside `.fnt` (`pixel12_0.png`),
 * `.glb` (`atlas.png`), and `.json` (`voice_bank.wav`) resolve seamlessly while achieving
 * 100% browser HTTP disk-cache reuse across multiple games hosted on the same sandbox origin.
 */
export function createSharedVaultUrlMapper(
    entries: readonly SharedVaultEntry[],
    opts: VaultResolverOptions = {},
): (rawUrl: string) => string {
    const vaultBase = (opts.vaultBaseUrl ?? '/vault/shared/').replace(/\/+$/, '/');
    const localPrefix = (opts.localMountPrefix ?? 'assets/').replace(/^\/+|\/+$/g, '') + '/';

    // Map normalized mountPath (e.g. "assets/fonts/generated/pixel12.fnt") -> short sha256 tag
    const table = new Map<string, string>();
    for (const e of entries) {
        const clean = e.mountPath.replace(/\\/g, '/').replace(/^\.?\//, '');
        table.set(clean, e.sha256.slice(0, 12));
    }

    return (rawUrl: string): string => {
        if (!rawUrl || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) return rawUrl;
        const qIdx = rawUrl.indexOf('?');
        const pathPart = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;

        // Normalize `./assets/foo` or `assets/foo` or `/g/<id>/<ver>/assets/foo`
        let normalized = pathPart.replace(/\\/g, '/');
        if (normalized.startsWith('./')) {
            normalized = normalized.slice(2);
        } else if (typeof window !== 'undefined' && (normalized.startsWith('http://') || normalized.startsWith('https://'))) {
            try {
                const u = new URL(normalized);
                if (u.origin !== window.location.origin) return rawUrl;
                normalized = u.pathname;
            } catch {
                return rawUrl;
            }
        }

        // Match trailing `assets/<relPath>` when mounted under `/g/<gameId>/<ver>/`
        const markerIdx = normalized.indexOf(localPrefix);
        if (markerIdx < 0) return rawUrl;
        if (markerIdx > 0 && normalized[markerIdx - 1] !== '/') return rawUrl;

        const mountKey = normalized.slice(markerIdx); // "assets/<relPath>"
        const hashTag = table.get(mountKey);
        if (!hashTag) return rawUrl;

        const relInsideVault = mountKey.slice(localPrefix.length);
        return `${vaultBase}${relInsideVault}?v=${hashTag}`;
    };
}

export function installSharedVaultResolver(
    entries: readonly SharedVaultEntry[],
    opts: VaultResolverOptions = {},
): () => void {
    if (typeof window === 'undefined' || entries.length === 0) return () => {};

    const mapUrl = createSharedVaultUrlMapper(entries, opts);
    const disposers: Array<() => void> = [];

    // 1. Intercept window.fetch
    if (typeof window.fetch === 'function') {
        const origFetch = window.fetch.bind(window);
        window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
            if (typeof input === 'string') {
                return origFetch(mapUrl(input), init);
            }
            if (input instanceof URL) {
                return origFetch(mapUrl(input.toString()), init);
            }
            if (typeof Request !== 'undefined' && input instanceof Request) {
                const mapped = mapUrl(input.url);
                if (mapped !== input.url) {
                    return origFetch(new Request(mapped, input), init);
                }
            }
            return origFetch(input, init);
        };
        disposers.push(() => {
            window.fetch = origFetch;
        });
    }

    // 2. Intercept XMLHttpRequest.prototype.open (used by some WebGL/WASM loaders)
    if (typeof XMLHttpRequest !== 'undefined') {
        const origOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function (
            method: string,
            url: string | URL,
            async: boolean = true,
            username?: string | null,
            password?: string | null,
        ) {
            const mapped = mapUrl(typeof url === 'string' ? url : url.toString());
            return origOpen.call(this, method, mapped, async, username ?? null, password ?? null);
        };
        disposers.push(() => {
            XMLHttpRequest.prototype.open = origOpen;
        });
    }

    // 3. Intercept HTMLImageElement.prototype.src (used by Three.js TextureLoader / Texture2D)
    if (typeof HTMLImageElement !== 'undefined') {
        const desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
        if (desc?.set && desc?.get) {
            Object.defineProperty(HTMLImageElement.prototype, 'src', {
                configurable: true,
                enumerable: desc.enumerable,
                get: desc.get,
                set(val: string) {
                    desc.set!.call(this, mapUrl(String(val)));
                },
            });
            disposers.push(() => {
                Object.defineProperty(HTMLImageElement.prototype, 'src', desc);
            });
        }
    }

    return () => {
        for (let i = disposers.length - 1; i >= 0; i--) disposers[i]();
    };
}
