import { createMovement } from './MovementCore.mjs';

import { SCREENS } from './PregameViews.mjs';

const EVENTS = new Set(['map:enter', 'map:leave', 'connection', 'ui:append', 'ui:remove', 'movement:clear', 'preferences:change', 'item:use', 'exit', 'server:event', 'combat:damage']);
// A picture in the client's interface folder: plain names, no `..`.
const MENU_PICTURE = /^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./-]*\.(bmp|tga|png|jpe?g)$/i;
// NOTIFY_ACT actions that carry damage, as the client's own onEntityAction
// draws them: normal, endure, multi-hit, multi-hit endure, critical, lucky
// dodge and 13. Pick-up, sit and stand reuse the packet with no damage.
const DAMAGE_ACTIONS = new Set([0, 4, 8, 9, 10, 11, 13]);
const DAMAGE_SOURCES = new Set(['me', 'homun', 'merc', 'party', 'companion-pet', 'other']);
/**
 * The damage one received packet dealt: NOTIFY_ACT* (`skill` false) adds the
 * off-hand's leftDamage; NOTIFY_SKILL* carries the skill's total. A miss, a
 * heal or an action that is not an attack is 0.
 */
export function hitDamage(packet, { skill = false } = {}) {
    if (!packet || (!skill && !DAMAGE_ACTIONS.has(packet.action))) return 0;
    const part = value => (Number.isFinite(value) && value > 0 ? value : 0);
    return part(packet.damage) + (skill ? 0 : part(packet.leftDamage));
}
const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
function freeze(value) {
    if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
    return value;
}

// The map server writes a stored string's bytes outside ASCII as one \u00XX
// each (chat would mangle them otherwise); put the UTF-8 back together.
const utf8 = new TextDecoder('utf-8');
function storeText(value) {
    if (typeof value === 'string') {
        return /[\u0080-\u00ff]/.test(value) ? utf8.decode(Uint8Array.from(value, c => c.charCodeAt(0) & 0xff)) : value;
    }
    if (value && typeof value === 'object') {
        for (const key of Object.keys(value)) value[key] = storeText(value[key]);
    }
    return value;
}

export function createRuntime({ storage, report = (...args) => console.error(...args) } = {}) {
    const listeners = new Map();
    const components = new Map();
    const scopes = new Map();
    const inputBlocks = new Set();
    let bridge = {};
    let map = null;
    let serverMovement = { acknowledgements: 0, last: null };
    let connection = Object.freeze({ status: 'disconnected' });
    function emit(event, value) {
        for (const listener of [...(listeners.get(event) || [])]) {
            try { listener(value); } catch (error) { report(`[Client API] ${event}`, error); }
        }
    }
    const movement = createMovement({
        read: () => bridge.movementState?.(),
        destination: (...args) => bridge.destination?.(...args),
        send: position => bridge.sendMove?.(position),
        cancelled: value => emit('movement:clear', Object.freeze(value)),
    });
    function snapshot() {
        return freeze({ map, connection: { ...connection }, ...(copy(bridge.snapshot?.()) || {}),
            movement: movement.snapshot(), serverMovement: copy(serverMovement) });
    }
    function scope(name) {
        if (typeof name !== 'string' || !name.length || name.length > 512 || name.includes('\0')) throw new Error('Invalid plugin name');
        scopes.get(name)?.dispose();
        const cleanups = new Set();
        let disposed = false;
        const cleanup = fn => {
            if (typeof fn !== 'function') throw new TypeError('Cleanup must be a function');
            let done = false;
            const once = () => {
                if (done) return;
                done = true; cleanups.delete(once);
                try { Promise.resolve(fn()).catch(error => report(`[Plugin ${name}] cleanup`, error)); }
                catch (error) { report(`[Plugin ${name}] cleanup`, error); }
            };
            if (disposed) once(); else cleanups.add(once);
            return once;
        };
        const on = (event, listener, { replay = true } = {}) => {
            if (disposed) throw new Error(`Plugin ${name} is disposed`);
            if (!EVENTS.has(event) || typeof listener !== 'function') throw new TypeError('Unsupported client event');
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(listener);
            const off = cleanup(() => listeners.get(event)?.delete(listener));
            if (replay) queueMicrotask(() => {
                if (disposed || !listeners.get(event)?.has(listener)) return;
                const values = event === 'ui:append' ? [...components.values()] :
                    event === 'map:enter' && map ? [{ name: map }] : event === 'connection' ? [connection] : [];
                for (const value of values) { try { listener(value); } catch (error) { report(`[Plugin ${name}] replay`, error); } }
            });
            return off;
        };
        // api.ui.scale: each factor this plugin changed, as it found it, to
        // put back when it goes. `null` is the global factor.
        const scaledBefore = new Map();
        const changeScale = (window, value) => {
            if (disposed) throw new Error(`Plugin ${name} is disposed`);
            if (window !== null && typeof window !== 'string') throw new TypeError('scale: a window is named by a string');
            if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError('scale: a scale is a finite number');
            const scale = bridge.uiScale;
            if (!scale) return null;
            if (window !== null && !scale.windows().includes(window)) throw new TypeError(`scale: ${window} cannot be scaled`);
            const read = () => (window === null ? scale.getGlobal() : scale.get(window));
            const write = factor => (window === null ? scale.setGlobal(factor) : scale.set(window, factor));
            if (!scaledBefore.has(window)) {
                const before = read();
                scaledBefore.set(window, before);
                cleanup(() => write(before));
            }
            return write(value);
        };
        // api.monsters.friendly: the monsters this plugin marked, unmarked
        // when it goes.
        const friendlyGids = new Set();
        let friendlyCleanup = null;
        const api = Object.freeze({
            version: 1, name, cleanup, on, snapshot,
            input: Object.freeze({
                state: () => freeze(copy(bridge.inputState?.()) || { canMove: false }),
                shortcutConflict: code => Number.isInteger(code) && Boolean(bridge.shortcutConflict?.(code)),
                suspend() {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    const block = {};
                    inputBlocks.add(block); movement.clear('plugin-dialog');
                    return cleanup(() => inputBlocks.delete(block));
                },
            }),
            components: Object.freeze({ current: () => Object.freeze([...components.values()]) }),
            preferences: Object.freeze({
                get(key, fallback) {
                    try { const value = storage?.getItem(`ragnarok:plugin:${encodeURIComponent(name)}:${encodeURIComponent(key)}`); return value === null || value === undefined ? copy(fallback) : JSON.parse(value); }
                    catch { return copy(fallback); }
                },
                set(key, value) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    const serialized = JSON.stringify(value);
                    if (!serialized || serialized.length > 65536) throw new Error('Preference is too large or not JSON');
                    if (!storage) throw new Error('Browser preference storage is unavailable');
                    storage.setItem(`ragnarok:plugin:${encodeURIComponent(name)}:${encodeURIComponent(key)}`, serialized);
                    emit('preferences:change', freeze({ plugin: name, key, value: copy(value) }));
                },
            }),
            movement: Object.freeze({
                register(sourceName, onCancel) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    const source = movement.register(`${name}:${sourceName}`, reason => {
                        try { onCancel?.(reason); } catch (error) { report(`[Plugin ${name}] movement cancellation`, error); }
                    });
                    cleanup(() => source.dispose());
                    return source;
                },
            }),
            actions: Object.freeze({
                perform(action, payload) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    return bridge.action?.(action, copy(payload)) ?? false;
                },
                // Turn the camera by a step, clamped to the limits the map
                // allows. Returns false when it is already against one.
                rotateCamera(degrees) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    return bridge.rotateCamera?.(Number(degrees)) ?? false;
                },
                // Attack the nearest living monster, walking into range first
                // if needed. The server continues the attack on its own.
                attackNearest() {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    return bridge.attackNearest?.() ?? false;
                },
            }),
            // Raise the client's native target cursor -- the same one taming
            // items use -- and let the player click an entity. options.type picks
            // what is selectable: 'mob' (default), 'player' or 'any'. Resolves
            // with the clicked { classId, gid, name, kind }, or null if they
            // cancelled with ESC or a click on empty ground. One selection runs
            // at a time, and disposing the plugin (or a second pick) cancels a
            // pending one. The server stays authoritative: this reads what was
            // clicked, it does not act on it.
            targeting: Object.freeze({
                pick(options) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (typeof bridge.beginTargeting !== 'function') return Promise.resolve(null);
                    const release = cleanup(() => bridge.cancelTargeting?.());
                    return Promise.resolve(bridge.beginTargeting(copy(options)))
                        .then(result => result ? freeze(copy(result)) : null)
                        .finally(() => release());
                },
            }),
            // Send an @command to the server, exactly as if the player had typed
            // it in the chat box. Restricted to atcommands (@ or #) so a plugin
            // cannot speak in the player's voice, and gated server-side by the
            // player's own group like any command they could type themselves.
            // Returns whether it was sent, not whether the server accepted it.
            // Graphics passes: a full-screen GLSL fragment shader run on each
            // frame (GraphicsPasses.mjs supplies the frame, its depth, the
            // sun and the map's lights). Removed when the plugin is.
            graphics: Object.freeze({
                registerPass(spec) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (!spec || typeof spec !== 'object') throw new TypeError('registerPass takes { name, fragment, uniforms?, enabled? }');
                    const pass = {
                        name: typeof spec.name === 'string' && spec.name ? spec.name.slice(0, 80) : 'pass',
                        fragment: spec.fragment,
                        uniforms: typeof spec.uniforms === 'function' ? spec.uniforms : undefined,
                        enabled: typeof spec.enabled === 'function' ? spec.enabled : undefined,
                    };
                    if (typeof pass.fragment !== 'string' || !pass.fragment.includes('main') || pass.fragment.length > 65536)
                        throw new TypeError('registerPass: fragment must be GLSL with a main(), under 64 KB');
                    if (typeof bridge.registerPass !== 'function') return () => {};
                    const remove = bridge.registerPass(pass, error => report(`[Plugin ${name}] ${pass.name}`, error));
                    return cleanup(() => remove?.());
                },
                // Code that draws in the map renderer (MapHooks.js in the
                // fork): { name, init(gl, map), render(stage, ctx),
                // free(gl), light(light), actorColor(actor), actorShadows(),
                // replaces: ['water'] }. Taken out and freed with the plugin,
                // and by the renderer if it throws.
                hook(spec) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (!spec || typeof spec !== 'object') throw new TypeError('hook takes { name, init?, render?, free?, light?, actorColor?, actorShadows?, replaces? }');
                    const fn = key => (typeof spec[key] === 'function' ? spec[key].bind(spec) : undefined);
                    const replaces = Array.isArray(spec.replaces) ? spec.replaces.filter(stage => stage === 'water') : [];
                    const checked = {
                        name: `${name}: ${typeof spec.name === 'string' && spec.name ? spec.name.slice(0, 80) : 'hook'}`,
                        init: fn('init'), render: fn('render'), free: fn('free'), light: fn('light'),
                        actorColor: fn('actorColor'), actorShadows: fn('actorShadows'), replaces,
                    };
                    if (typeof bridge.graphicsHook !== 'function') return () => {};
                    const remove = bridge.graphicsHook(checked);
                    return cleanup(() => remove?.());
                },
                supported: () => Boolean(bridge.graphicsSupported?.()),
                actorColorSupported: () => Boolean(bridge.actorColorSupported?.()),
                actorShadowsSupported: () => !disposed && Boolean(bridge.actorShadowsSupported?.()),
                lights: () => freeze(copy(bridge.mapLights?.() || [])),
            }),
            // Map models drawn as glTF/GLB instead (GltfModels.mjs): names of
            // RSM files under data/model/, each to { url, size?, scale? }.
            // For maps loaded from now on; undone with the plugin.
            models: Object.freeze({
                replace(map) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (!map || typeof map !== 'object') throw new TypeError("replace takes { 'folder/name.rsm': { url } }");
                    const checked = {};
                    for (const [model, spec] of Object.entries(map)) {
                        if (typeof model !== 'string' || !/\.rsm2?$/i.test(model)) throw new TypeError(`replace: ${model} is not an .rsm name`);
                        const url = typeof spec === 'string' ? spec : spec?.url;
                        if (typeof url !== 'string' || !url) throw new TypeError(`replace: ${model} needs a url`);
                        checked[model] = {
                            url: String(new URL(url, location.href)),
                            size: Number.isFinite(spec?.size) ? spec.size : undefined,
                            scale: Number.isFinite(spec?.scale) ? spec.scale : undefined,
                            colors: spec?.colors && typeof spec.colors === 'object'
                                ? Object.fromEntries(Object.entries(spec.colors).filter(([, c]) => Array.isArray(c) && c.length >= 3 && c.every(Number.isFinite)).map(([k, c]) => [String(k), c.slice(0, 3).map(v => Math.min(Math.max(v, 0), 4))]))
                                : undefined,
                        };
                    }
                    if (typeof bridge.replaceModels !== 'function') return () => {};
                    const remove = bridge.replaceModels(checked, error => report(`[Plugin ${name}] models`, error));
                    return cleanup(() => remove?.());
                },
            }),
            // A window of the plugin's own: a titled, draggable frame whose
            // body (in its own shadow root) the plugin fills. Remembered where
            // the player left it; typing in it doesn't move the character.
            ui: Object.freeze({
                window(spec) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (!spec || typeof spec.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(spec.id)) throw new TypeError('window needs an id of letters, digits, - or _');
                    const size = (value, fallback) => Number.isFinite(value) ? Math.min(Math.max(value, 120), 2000) : fallback;
                    const checked = {
                        id: spec.id,
                        title: typeof spec.title === 'string' ? spec.title.slice(0, 80) : spec.id,
                        width: size(spec.width, 360),
                        height: size(spec.height, 280),
                        resizable: spec.resizable !== false,
                    };
                    if (typeof bridge.createWindow !== 'function') throw new Error('this client cannot open plugin windows');
                    const handle = bridge.createWindow(name, checked, {
                        suspendInput: () => api.input.suspend(),
                        load: key => api.preferences.get(key, null),
                        save: (key, value) => { try { api.preferences.set(key, value); } catch { /* storage full or off: forget the position */ } },
                    });
                    cleanup(() => handle.destroy());
                    return Object.freeze({
                        body: handle.body,
                        show: () => handle.show(), hide: () => handle.hide(), toggle: () => handle.toggle(),
                        isOpen: () => handle.isOpen(), setTitle: text => handle.setTitle(text),
                        onClose: fn => typeof fn === 'function' ? handle.onClose(fn) : () => {},
                    });
                },
                // The client's windows drawn larger or smaller (WindowScale.mjs
                // over the fork's UI/UIScale.js): a global factor times each
                // window's own, kept between 0.5 and 3. Only the windows
                // `windows()` names can be scaled. The client remembers
                // nothing, so a plugin keeps the player's choice itself.
                // Put back when the plugin goes.
                scale: Object.freeze({
                    supported: () => Boolean(bridge.uiScale),
                    windows: () => Object.freeze([...(bridge.uiScale?.windows() || [])]),
                    get(window) {
                        if (typeof window !== 'string') throw new TypeError('scale: a window is named by a string');
                        if (!bridge.uiScale) return 1;
                        if (!bridge.uiScale.windows().includes(window)) throw new TypeError(`scale: ${window} cannot be scaled`);
                        return bridge.uiScale.get(window);
                    },
                    set: (window, value) => changeScale(window, value),
                    global: () => (bridge.uiScale ? bridge.uiScale.getGlobal() : 1),
                    setGlobal: value => changeScale(null, value),
                }),
                // A button of the plugin's own in the option menu (the
                // window Escape opens), after the menu's settings buttons,
                // drawn from pictures in the client's interface folder that
                // the mod ships in data/texture/ui/: at rest, under the
                // pointer and pressed, 221 x 20 like the menu's own.
                // Returns a function that takes it out; it also goes when
                // the plugin does.
                menuButton(spec) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (!spec || typeof spec !== 'object') throw new TypeError('menuButton takes { background, hover?, down?, title?, onClick }');
                    for (const key of ['background', 'hover', 'down']) {
                        if (key !== 'background' && spec[key] === undefined) continue;
                        if (typeof spec[key] !== 'string' || !MENU_PICTURE.test(spec[key])) throw new TypeError(`menuButton: ${key} must be a picture in the interface folder, like 'esc_mymod_a.bmp'`);
                    }
                    if (typeof spec.onClick !== 'function') throw new TypeError('menuButton needs an onClick function');
                    const checked = {
                        background: spec.background, hover: spec.hover, down: spec.down,
                        title: typeof spec.title === 'string' ? spec.title.slice(0, 80) : '',
                        onClick: () => { try { spec.onClick(); } catch (error) { report(`[Plugin ${name}] menu button`, error); } },
                    };
                    if (typeof bridge.addMenuButton !== 'function') return () => {};
                    const remove = bridge.addMenuButton(checked);
                    return cleanup(() => remove?.());
                },
            }),
            // The client's item tables: what the game itself shows.
            items: Object.freeze({
                search: (text, limit = 50) => freeze(copy(bridge.searchItems?.(String(text ?? ''), Math.min(Math.max(Number(limit) || 50, 1), 200)) || [])),
                get: id => { const item = Number.isInteger(id) ? bridge.item?.(id) : null; return item ? freeze(copy(item)) : null; },
                icon: id => Promise.resolve(Number.isInteger(id) ? bridge.itemIcon?.(id) ?? null : null),
            }),
            // The screens before the game -- login, server list, character
            // select and creation -- drawn by the plugin in the client's
            // place (PregameScreens.mjs; the fork's UI/ScreenHooks.js). The
            // client's window still does the work: the plugin is handed the
            // screen's data and the window's own actions. Given back to the
            // client when the plugin goes, or if it throws.
            screens: Object.freeze({
                list: () => SCREENS,
                supported: () => Boolean(bridge.screensSupported?.()),
                replace(screen, hook) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (!SCREENS.includes(screen)) throw new TypeError(`replace: screen must be one of ${SCREENS.join(', ')}`);
                    if (!hook || typeof hook.show !== 'function') throw new TypeError('replace takes { show(view), update?(view), hide?() }');
                    const guard = (what, fn) => (...args) => {
                        try { return fn(...args); }
                        catch (error) { report(`[Plugin ${name}] ${screen} ${what}`, error); throw error; }
                    };
                    const checked = {
                        name: `${name}: ${screen}`,
                        show: guard('show', view => hook.show(view)),
                        update: typeof hook.update === 'function' ? guard('update', view => hook.update(view)) : undefined,
                        hide: guard('hide', () => hook.hide?.()),
                    };
                    if (typeof bridge.replaceScreen !== 'function') return () => {};
                    const remove = bridge.replaceScreen(screen, checked);
                    return cleanup(() => remove?.());
                },
                // A <canvas> the client draws characters on: the look of a
                // character from charSelect, or a look being made.
                stage(canvas, options = {}) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (typeof bridge.createStage !== 'function') throw new Error('this client cannot draw a stage');
                    const stage = bridge.createStage(canvas, { scale: Number(options?.scale) || 1 },
                        error => report(`[Plugin ${name}] stage`, error));
                    const release = cleanup(() => stage.dispose());
                    return Object.freeze({
                        add: (look, place) => stage.add(copy(look), copy(place)),
                        scale: value => stage.scale(Number(value)),
                        clear: () => stage.clear(),
                        dispose: () => release(),
                    });
                },
                // An image from the game data, as a URL; a bare name is in
                // the interface folder. Resolves null if there is none.
                image(path) {
                    if (typeof path !== 'string' || !path || path.length > 512 || path.includes('..') || /^[a-z]+:/i.test(path))
                        return Promise.reject(new TypeError('image: path must be a game-data path'));
                    return Promise.resolve(bridge.screenImage?.(path) ?? null);
                },
            }),
            // A remembered login (RememberLogin.mjs): the app or the friend
            // gateway keeps a credential the page never sees, and trades it
            // for a one-time login token. For the autologin mod; any plugin
            // may use it, and none can read the credential or a password.
            account: Object.freeze({
                status: () => Promise.resolve(bridge.account?.status() ?? { available: false, remembered: false })
                    .then(value => freeze(copy(value))),
                remember() {
                    if (disposed) return Promise.reject(new Error(`Plugin ${name} is disposed`));
                    if (!bridge.account) return Promise.reject(Object.assign(new Error('This client cannot remember logins'), { code: 'unavailable' }));
                    return bridge.account.remember().then(value => freeze(copy(value)));
                },
                resume() {
                    if (disposed) return Promise.reject(new Error(`Plugin ${name} is disposed`));
                    if (!bridge.account) return Promise.reject(Object.assign(new Error('This client cannot remember logins'), { code: 'unavailable' }));
                    return bridge.account.resume().then(value => freeze(copy(value)));
                },
                forget: () => Promise.resolve(bridge.account?.forget() ?? false),
            }),
            // How an account on the client's GM list (adminList) is drawn:
            // the GM sprite in place of its class, the GM name style and
            // GM-styled chat. Each can be turned off (the fork's
            // Session.AdminLook) -- a GM who wants to look like their class.
            // Applies to characters drawn from then on, so call it from init.
            // Put back when the plugin goes.
            players: Object.freeze({
                gmLookSupported: () => typeof bridge.gmLook === 'function',
                gmLook(parts = {}) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (!parts || typeof parts !== 'object') throw new TypeError('gmLook takes { sprite?, name?, chat? }');
                    const wanted = {};
                    for (const key of ['sprite', 'name', 'chat']) {
                        if (!(key in parts)) continue;
                        if (typeof parts[key] !== 'boolean') throw new TypeError(`gmLook: ${key} must be true or false`);
                        wanted[key] = parts[key];
                    }
                    if (typeof bridge.gmLook !== 'function') return null;
                    const before = bridge.gmLook();
                    const now = bridge.gmLook(wanted);
                    cleanup(() => bridge.gmLook(before));
                    return freeze(copy(now));
                },
            }),
            // [x, y] pairs with objecttype and isSelf on demand (players,
            // monsters, NPCs and companions; no items, warps, ground effects,
            // invisible triggers or vanishing entities, and no entity ids or
            // references). Empty outside a map or after disposal.
            actors: Object.freeze({
                positions: () => (disposed ? [] : bridge.actorPositions?.() || []),
            }),
            // A monster the player's party owns -- a pet the mod spawned for
            // a companion -- drawn with the plain cursor instead of the
            // attack one, and left out of actions.attackNearest. Only looks:
            // the server still decides what can be hit. Unmarked when the
            // plugin goes.
            monsters: Object.freeze({
                friendlySupported: () => typeof bridge.markFriendly === 'function',
                friendly(gid, on = true) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (!Number.isInteger(gid) || gid <= 0) throw new TypeError('friendly: a monster is named by its gid, a positive whole number');
                    if (typeof on !== 'boolean') throw new TypeError('friendly: on must be true or false');
                    if (typeof bridge.markFriendly !== 'function') return false;
                    if (on === friendlyGids.has(gid)) return true;
                    if (on) friendlyGids.add(gid); else friendlyGids.delete(gid);
                    bridge.markFriendly(gid, on);
                    friendlyCleanup ??= cleanup(() => {
                        for (const marked of friendlyGids) bridge.markFriendly(marked, false);
                        friendlyGids.clear();
                    });
                    return true;
                },
            }),
            // The mod's own host route (HostRoutes.mjs): its handler on the
            // host's machine, reached from the host's window and from a
            // friend's alike. Only this plugin's own: the name is bound here.
            host: Object.freeze({
                request(path, options = {}) {
                    if (disposed) return Promise.reject(new Error(`Plugin ${name} is disposed`));
                    if (typeof bridge.hostRequest !== 'function') return Promise.reject(new Error('this client cannot reach host routes'));
                    return Promise.resolve().then(() => bridge.hostRequest(name, path, copy(options)))
                        .then(value => freeze(copy(value)));
                },
            }),
            // The mod store (docs/MOD_STORE.md), read-only: what the mod's
            // server side keeps under `client`, answered by the map server's
            // @modstore as a server request. The name is bound here.
            store: Object.freeze({
                get(scope, path = 'client', options = {}) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (!['global', 'account', 'char'].includes(scope)) throw new TypeError("store.get: scope must be 'global', 'account' or 'char'");
                    if (typeof path !== 'string' || !/^client(\.[A-Za-z0-9_]+)*$/.test(path) || path.length > 255) {
                        throw new TypeError("store.get: a client reads paths under 'client', such as 'client.board'");
                    }
                    if (typeof bridge.serverRequest !== 'function') return Promise.reject(new Error('this client cannot make server requests'));
                    const timeout = Math.min(Math.max(Number(options.timeout) || 5000, 500), 30000);
                    return Promise.resolve(bridge.serverRequest('modstore', `${name} ${scope} ${path}`, timeout)).then(answer => {
                        const text = String(answer);
                        if (!text.startsWith('1 ')) throw new Error(`store.get: ${text.replace(/^0 /, '') || 'no answer'}`);
                        return freeze(storeText(JSON.parse(text.slice(2))));
                    });
                },
            }),
            server: Object.freeze({
                // Ask the mod's server script for something: it answers an
                // @command (bindatcmd) with @@reply lines (dispbottom).
                // Resolves with their text; see docs/MODDING.md.
                request(command, text = '', options = {}) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (typeof command !== 'string' || !/^[a-z][a-z0-9_]{1,23}$/.test(command)) throw new TypeError('request: command must be a lowercase @command name');
                    if (typeof text !== 'string' || text.length > 200 || /[\r\n]/.test(text)) throw new TypeError('request: text must be one line of at most 200 characters');
                    if (typeof bridge.serverRequest !== 'function') return Promise.reject(new Error('this client cannot make server requests'));
                    const timeout = Math.min(Math.max(Number(options.timeout) || 5000, 500), 30000);
                    return bridge.serverRequest(command, text, timeout);
                },
                command(text) {
                    if (disposed) throw new Error(`Plugin ${name} is disposed`);
                    if (typeof text !== 'string') return false;
                    return bridge.serverCommand?.(text) ?? false;
                },
            }),
        });
        const instance = { api, dispose() {
            if (disposed) return;
            disposed = true;
            for (const dispose of [...cleanups].reverse()) dispose();
            if (scopes.get(name) === instance) scopes.delete(name);
        } };
        scopes.set(name, instance);
        return instance;
    }
    return Object.freeze({
        configure(value) { bridge = value; }, scope, snapshot, movement,
        inputBlocked: () => inputBlocks.size > 0,
        recordMovement(move) {
            serverMovement = { acknowledgements: serverMovement.acknowledgements + 1, last: Array.from(move).slice(0, 4) };
        },
        enterMap(name) { map = name; movement.setActive(true); emit('map:enter', Object.freeze({ name })); },
        leaveMap(reason = 'loading') { const old = map; map = null; movement.setActive(false); if (old) emit('map:leave', Object.freeze({ name: old, reason })); },
        // The player used an inventory item. Fired from the packet the client
        // sends, so it carries the item's type id (ITID), resolved from the live
        // inventory before the server consumes the stack.
        useItem(itemId) { if (Number.isInteger(itemId)) emit('item:use', Object.freeze({ itemId })); },
        // A hit landed: { source, target, amount, skill, own }, from the packet
        // the client received. source and target are entity ids (GIDs), skill
        // the skill id or 0 for a plain attack, own true when the source is the
        // player's own character. Hits of 0 (misses) are not sent.
        // `by` says whose: 'me', 'homun' or 'merc' (the player's own), 'party'
        // (a party member, AI companions included), 'companion-pet' (a monster
        // marked with api.monsters.friendly) or 'other'; `name` is the source's
        // shown name for the player's side ('' otherwise).
        damage(event) {
            const { source, target, amount, skill = 0, own = false, by, name } = event || {};
            if (![source, target, amount, skill].every(Number.isInteger) || amount <= 0) return;
            const kind = DAMAGE_SOURCES.has(by) ? by : (own === true ? 'me' : 'other');
            const label = typeof name === 'string' && kind !== 'me' && kind !== 'other' ? name.slice(0, 40) : '';
            emit('combat:damage', Object.freeze({ source, target, amount, skill, own: kind === 'me', by: kind, name: label }));
        },
        // A mod's server script spoke first: `@@event <command> <text>`
        // (PluginWindows.mjs).
        serverEvent(command, text) {
            if (typeof command === 'string' && typeof text === 'string') emit('server:event', Object.freeze({ command, text }));
        },
        // The player chose to leave: { to: 'charSelect' | 'login', from:
        // 'escape' | 'charSelect' } (the fork's UI/ExitHooks.js). Not sent
        // for a disconnect.
        exit(event) {
            const to = event?.to, from = event?.from;
            if (!['charSelect', 'login'].includes(to)) return;
            emit('exit', Object.freeze({ to, from: String(from || '') }));
        },
        connection(status, kind) {
            connection = Object.freeze({ status, kind });
            if (status !== 'connected') {
                const old = map; map = null; movement.setActive(false);
                if (old) emit('map:leave', Object.freeze({ name: old, reason: 'disconnected' }));
            }
            emit('connection', connection);
        },
        appendComponent(component) {
            const item = Object.freeze({ name: component.name, root: component.getRoot(), host: component._host });
            components.set(component, item); emit('ui:append', item);
        },
        removeComponent(component) {
            const item = components.get(component);
            if (item) { components.delete(component); emit('ui:remove', item); }
        },
        dispose() { for (const item of [...scopes.values()]) item.dispose(); movement.clear('teardown'); },
        diagnostics() { return Object.freeze({ scopes: scopes.size, listeners: [...listeners.values()].reduce((sum, set) => sum + set.size, 0), components: components.size }); },
    });
}

let storage;
try { storage = globalThis.localStorage; } catch { /* sandboxed browser storage */ }
export default createRuntime({ storage });
