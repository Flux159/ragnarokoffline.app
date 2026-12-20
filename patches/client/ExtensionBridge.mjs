// The only adapter between the versioned plugin API and roBrowser internals.
// Imported by Online, never by GUIComponent or NetworkManager (avoids cycles).
import Runtime, { hitDamage } from './ExtensionRuntime.mjs';
import { install as installAgentHook } from './AgentHook.mjs';
import * as Graphics from './GraphicsPasses.mjs';
import * as Gltf from './GltfModels.mjs';
import * as Windows from './PluginWindows.mjs';
import { install as installSignIn } from './SignIn.mjs';
import * as Pregame from './PregameScreens.mjs';
import * as WindowScale from './WindowScale.mjs';
import * as MenuButtons from './MenuButtons.mjs';
import { createAccount } from './RememberLogin.mjs';
import { createHostRoutes } from './HostRoutes.mjs';
import { startPresence } from './DiscordPresence.mjs';
import ExitHooks from 'UI/ExitHooks.js';
import Session from 'Engine/SessionStorage.js';
import Camera from 'Renderer/Camera.js';
import Renderer from 'Renderer/Renderer.js';
import MapRenderer from 'Renderer/MapRenderer.js';
import EntityManager from 'Renderer/EntityManager.js';
import Altitude from 'Renderer/Map/Altitude.js';
import PathFinding from 'Utils/PathFinding.js';
import MapControl from 'Controls/MapControl.js';
import DB from 'DB/DBManager.js';
import KEYS from 'Controls/KeyEventHandler.js';
import BattleMode from 'Controls/BattleMode.js';
import Network from 'Network/NetworkManager.js';
import PACKET from 'Network/PacketStructure.js';
import PACKETVER from 'Network/PacketVerManager.js';
import UIManager from 'UI/UIManager.js';
import SkillTargetSelection from 'UI/Components/SkillTargetSelection/SkillTargetSelection.js';
import Cursor from 'UI/CursorManager.js';
import Entity from 'Renderer/Entity/Entity.js';

const visible = component => Boolean(component?.__active && component._host?.getClientRects().length &&
    getComputedStyle(component._host).display !== 'none' && getComputedStyle(component._host).visibility !== 'hidden');
let composing = false;
let installed = false;
let presence = null;

// Discord Rich Presence (DiscordPresence.mjs): the character, while it is in
// a map. null at login and character select. The job is the id; the app names
// it in English from rAthena's own table.
function presenceState() {
    const me = Session.Entity;
    if (!me || !Runtime.movement.snapshot().active) return null;
    const map = String(MapRenderer.currentMap || '').replace(/\.(gat|rsw)$/i, '');
    const members = Session.hasParty ? component('PartyFriends')?.getPartyMembers?.() : null;
    return {
        map,
        mapName: map ? DB.getMapName(map + '.gat', '') : '',
        name: String(me.display?.name || ''),
        job: Number.isInteger(me._job) ? me._job : null,
        baseLevel: me.clevel | 0,
        jobLevel: me.joblevel | 0,
        // Members online, self included; 1 when the list has not arrived yet.
        partySize: Session.hasParty ? Math.max(1, (members || []).filter(m => m.state === 0).length) : 0,
    };
}

function inputState() {
    const player = Session.Entity;
    const focused = KEYS.getDeepActiveElement();
    const editing = Boolean(focused && (/^(INPUT|TEXTAREA|SELECT)$/.test(focused.tagName) || focused.isContentEditable));
    // captureKeyEvents only selects DOM capture phase; ChatBox sets it even
    // while idle. It is not a declaration that the component is a modal.
    const capturing = Object.values(UIManager.components).some(component =>
        (component.isCapturing || component.mouseMode === 2 ||
            ['Escape', 'ShortCuts', 'WorldMap', 'SkillTargetSelection', 'CaptchaAnswer', 'CaptchaSelector', 'CaptchaUpload',
            // An open NPC dialogue owns space and enter -- they advance and
            // close it. Neither sets FreezeUI, so without naming them here a
            // capture-phase key handler silently takes those keys away from
            // the conversation. The server will not move a talking player
            // either, so treating a dialogue as blocking matches the game.
            'NpcBox', 'NpcMenu'].includes(component.name)) && visible(component));
    const battle = UIManager.components.ChatBox?.getRoot()?.querySelector('.battlemode');
    return {
        canMove: Boolean(player && Runtime.movement.snapshot().active && !document.hidden && !composing && !editing &&
            !capturing && !Runtime.inputBlocked() && !Session.FreezeUI && player.action !== player.ACTION.DIE &&
            player.action !== player.ACTION.SIT),
        editing, composing, capturing,
        battleMode: Boolean(battle && battle.style.display !== 'none'),
    };
}

function destination(position, vector) {
    const start = position.map(Math.round);
    const path = new Int16Array(64);
    // PathFinding.search includes the starting cell. Limit to three accepted
    // steps; releasing a key stops new requests, not the server's current path.
    for (let distance = 3; distance >= 1; distance--) {
        const x = Math.round(position[0] + vector[0] * distance);
        const y = Math.round(position[1] + vector[1] * distance);
        if (x < 0 || y < 0 || x >= Altitude.width || y >= Altitude.height ||
            !(Altitude.getCellType(x, y) & Altitude.TYPE.WALKABLE)) continue;
        const count = PathFinding.search(start[0], start[1], x, y, 0, path);
        if (count >= 2 && count <= 4) return [x, y];
    }
    return null;
}

const WINDOWS = new Set(['Inventory', 'Equipment', 'SkillList', 'Quest', 'WorldMap', 'PartyFriends', 'WinStats', 'Storage']);
function component(name) {
    // UIManager resolves version aliases (Inventory -> InventoryV3, etc.).
    try { return UIManager.getComponent(name); } catch { return null; }
}
function action(name, value) {
    if (!Runtime.movement.snapshot().active || Session.FreezeUI) return false;
    if (name === 'menu') {
        const menu = component('Escape');
        if (!menu?.onKeyDown) return false;
        Runtime.movement.clear('menu');
        menu.onKeyDown({ key: 'Escape', which: KEYS.ESCAPE });
        return true;
    }
    if (name === 'window' && WINDOWS.has(value?.name)) {
        const windowUI = component(value.name);
        if (value.open && visible(windowUI)) {
            Runtime.movement.clear('window');
            windowUI.focus();
            return true;
        }
        if (!windowUI?.onShortCut) return false;
        Runtime.movement.clear('window');
        windowUI.onShortCut({ cmd: 'TOGGLE' });
        return true;
    }
    if (name === 'storage:transfer' && Number.isInteger(value?.index)) {
        const storage = component('Storage');
        if (!visible(storage)) return false;
        const deposit = value.direction === 'deposit';
        if (!deposit && value.direction !== 'withdraw') return false;
        const item = (deposit ? component('Inventory') : storage)?.getItemByIndex(value.index);
        if (!item || (deposit && item.WearState)) return false;
        const maximum = item.count || 1;
        const count = value.count === 'all' ? maximum : value.count;
        if (!Number.isInteger(count) || count < 1 || count > maximum) return false;
        // These are the same callbacks used after the native drag quantity
        // dialog; the server still authorizes and acknowledges the transfer.
        if (deposit) storage.reqAddItem(item.index, count);
        else storage.reqRemoveItem(item.index, count);
        return true;
    }
    if (name === 'shortcut' && Number.isInteger(value?.index) && value.index >= 0 && value.index < 36) {
        const shortcuts = component('ShortCut');
        if (!shortcuts?.onShortCut) return false;
        shortcuts.onShortCut({ cmd: `EXECUTE${value.index}` });
        return true;
    }
    if (name === 'shortcut:assign' && Number.isInteger(value?.slot) && value.slot >= 0 && value.slot < 36 && Number.isInteger(value?.id)) {
        const shortcuts = component('ShortCut');
        if (!shortcuts) return false;
        const row = Math.floor(value.slot / 9);
        if (value.kind === 'item') {
            const item = component('Inventory')?.getItemByIndex(value.id);
            if (!item) return false;
            shortcuts.removeElement(false, item.ITID, row);
            shortcuts.addElement(value.slot, false, item.ITID, 0);
            shortcuts.onChange(value.slot, false, item.ITID, 0);
            return true;
        }
        if (value.kind === 'skill') {
            const skill = shortcuts.getSkillById(value.id);
            if (!skill || skill.level < 1) return false;
            const level = Math.max(1, Math.min(skill.level, skill.selectedLevel || skill.level));
            shortcuts.removeElement(true, skill.SKID, row, level);
            shortcuts.addElement(value.slot, true, skill.SKID, level);
            shortcuts.onChange(value.slot, true, skill.SKID, level);
            return true;
        }
    }
    const buttons = { attack: '#attackButton', target: '#toggleAutoTargetButton', interact: '#talktonpcButton', pickup: '#pickupButton' };
    if (Object.hasOwn(buttons, name)) {
        const button = UIManager.components.MobileUI?.getRoot()?.querySelector(buttons[name]);
        if (!button) return false;
        button.click();
        return true;
    }
    return false;
}

// --- Target picker -------------------------------------------------------
// Reuse the client's own target-selection cursor -- the one taming items raise
// through ZC_START_CAPTURE (see Engine/MapEngine/Pet.js) -- so a plugin can ask
// the player to click an entity and hand it back. `type` chooses what is
// selectable: 'mob' (default, the taming flag), 'player' (friendly actors) or
// 'any'. NPCs are not skill-targetable and so cannot be picked. Only one
// selection runs at a time (the component is a singleton), so a second pick or
// a plugin disposal cancels the pending one, and so does the client raising
// the cursor for itself (a skill from the skill list, a taming item): the
// player's own action wins, and the plugin gets null.
let activePick = null;
let settingPick = false;
// Requested target type -> the client's skill-target flags. Evaluated at call
// time: SkillTargetSelection.TYPE is filled during the component's lazy init.
function flagForType(type) {
    const TYPE = SkillTargetSelection.TYPE;
    switch (type) {
        case 'player': return TYPE.FRIEND;                                      // PCs, homun, merc, elementals
        case 'any': return TYPE.ENEMY | TYPE.FRIEND | TYPE.PET | TYPE.TRAP | TYPE.HOMUN;
        case 'mob':
        default: return TYPE.PET;                                               // monsters, same as taming
    }
}
// A friendly kind name on the result, so an 'any' pick can tell what it got.
function kindOf(entity) {
    switch (entity.objecttype) {
        case Entity.TYPE_MOB:
        case Entity.TYPE_UNIT: return 'mob';
        case Entity.TYPE_PC: return 'player';
        case Entity.TYPE_HOM: return 'homun';
        case Entity.TYPE_MERC: return 'merc';
        case Entity.TYPE_ELEM: return 'elemental';
        case Entity.TYPE_TRAP: return 'trap';
        default: return 'other';
    }
}
function settleTargeting(result) {
    const pick = activePick;
    if (!pick) return;
    activePick = null;
    SkillTargetSelection.onPetSelected = pick.savedPet;
    SkillTargetSelection.onUseSkillToId = pick.savedId;
    SkillTargetSelection.onRemove = pick.savedRemove;
    pick.resolve(result);
}
function beginTargeting(options) {
    if (activePick) settleTargeting(null);
    return new Promise(resolve => {
        const savedPet = SkillTargetSelection.onPetSelected;
        const savedId = SkillTargetSelection.onUseSkillToId;
        const savedRemove = SkillTargetSelection.onRemove;
        activePick = { resolve, savedPet, savedId, savedRemove };
        const picked = gid => {
            const entity = gid == null ? null : EntityManager.get(gid);
            settleTargeting(entity
                ? { classId: entity._job ?? entity.job, gid: entity.GID, name: entity.display?.name || '', kind: kindOf(entity) }
                : null);
        };
        // onPetSelected fires for a mob under the PET flag; onUseSkillToId is the
        // path every other flag (and touch targeting) takes. Both hand back the
        // clicked entity, so the picker does not care which one fired.
        SkillTargetSelection.onPetSelected = gid => picked(gid);
        SkillTargetSelection.onUseSkillToId = (skid, level, gid) => picked(gid);
        // A pick removes the component before its callback, and ESC or a click on
        // empty ground removes it without one -- onRemove is the single teardown
        // path, so a microtask after it settles null unless a pick got there
        // first (which nulls activePick synchronously).
        SkillTargetSelection.onRemove = function () {
            savedRemove.apply(this, arguments);
            queueMicrotask(() => settleTargeting(null));
        };
        const label = typeof options?.label === 'string' && options.label ? options.label.slice(0, 40) : 'Select a target';
        SkillTargetSelection.append();
        settingPick = true;
        try { SkillTargetSelection.set({ SKID: -10, level: 0 }, flagForType(options?.type), label); } finally { settingPick = false; }
    });
}
function cancelTargeting() {
    if (!activePick) return;
    try { SkillTargetSelection.remove(); } catch { /* not mounted */ }
    settleTargeting(null);
}

// --- Friendly monsters -----------------------------------------------------
// A monster the player's party owns (api.monsters.friendly): a pet a mod
// spawned for a companion. The client gives every monster the attack cursor
// (EntityControl.onMouseOver), and attackNearest would walk up and swing at
// it. Counted, so two mods marking the same one both have to let it go.
const friendlyMonsters = new Map();
function markFriendly(gid, on) {
    const count = friendlyMonsters.get(gid) || 0;
    if (on) friendlyMonsters.set(gid, count + 1);
    else if (count > 1) friendlyMonsters.set(gid, count - 1);
    else friendlyMonsters.delete(gid);
}
const isFriendly = entity => Boolean(entity && entity.objecttype === Entity.TYPE_MOB && friendlyMonsters.has(entity.GID));

// --- Loaded actor positions ------------------------------------------------
// Map-coordinate pairs for api.actors.positions(): visible players, monsters,
// NPCs and companions, excluding items, warps, ground effects, invisible
// trigger NPCs (jobs 111 and 139) and vanishing entities.
const ACTOR_TYPES = new Set([Entity.TYPE_PC, Entity.TYPE_DISGUISED, Entity.TYPE_MOB,
    Entity.TYPE_NPC, Entity.TYPE_NPC2, Entity.TYPE_NPC_ABR, Entity.TYPE_NPC_BIONIC,
    Entity.TYPE_PET, Entity.TYPE_HOM, Entity.TYPE_MERC, Entity.TYPE_ELEM, Entity.TYPE_WUG, Entity.TYPE_FALCON]);
function actorPositions() {
    const positions = [];
    if (!Session.Entity || !Runtime.movement.snapshot().active) return positions;
    EntityManager.forEach(entity => {
        if (entity.remove_tick || !ACTOR_TYPES.has(entity.objecttype)) return;
        if ((entity.objecttype === Entity.TYPE_NPC || entity.objecttype === Entity.TYPE_NPC2) &&
            (entity._job === 111 || entity._job === 139)) return;
        const p = entity.position;
        if (!Number.isFinite(p?.[0]) || !Number.isFinite(p[1])) return;
        const pair = [p[0], p[1]];
        pair.objecttype = entity.objecttype;
        pair.isSelf = entity === Session.Entity;
        positions.push(pair);
    });
    return positions;
}

// Send an @command the way the chat box does for the player's own input: a
// public-chat packet the server reads as an atcommand. Atcommands only (@ or #),
// so a plugin cannot put words in the player's mouth, and the server authorises
// it by the player's group exactly as if they had typed it.
function serverCommand(text) {
    const player = Session.Entity;
    if (!player || typeof text !== 'string') return false;
    const trimmed = text.trim();
    if (trimmed[0] !== '@' && trimmed[0] !== '#') return false;
    const packet = new PACKET.CZ.REQUEST_CHAT();
    packet.msg = player.display.name + ' : ' + trimmed;
    Network.sendPacket(packet);
    return true;
}

export function init() {
    if (installed) return;
    installed = true;
    // Test harness only; inert unless scripts/rotest opted this page in.
    installAgentHook();
    // Google/Apple sign-in buttons on the login window; inert unless the
    // friend gateway says the host has set it up.
    installSignIn();
    // The player choosing to leave (Escape menu, character select's Cancel),
    // as the plugin event 'exit'.
    ExitHooks.on(event => Runtime.exit(event));
    // A mod's NPC script telling its plugin something unasked, as the plugin
    // event 'server:event'.
    // `stylist` also goes to the stylist window: an NPC's prices and the
    // command that takes the player's way to pay (patches/Stylist.js).
    Windows.listen((command, text) => {
        if (command === 'stylist') {
            component('Stylist')?.setOffer?.(text, (name, line) => Windows.request(name, line, 5000, serverCommand));
        }
        Runtime.serverEvent(command, text);
    });
    // Any other set() is the client targeting for itself. Hand it back its own
    // callbacks first, or the pending plugin pick would swallow the click and
    // the skill would never be cast.
    const clientSet = SkillTargetSelection.set;
    SkillTargetSelection.set = function () {
        if (activePick && !settingPick) settleTargeting(null);
        return clientSet.apply(this, arguments);
    };
    // A friendly monster under the mouse gets the plain cursor, as a pet does
    // (the client sets the attack one in onMouseOver, just before this). The
    // map calls this every frame and setType restarts the cursor's animation,
    // so switch only once.
    const clientOver = EntityManager.setOverEntity;
    EntityManager.setOverEntity = function (target) {
        const result = clientOver.apply(this, arguments);
        if (isFriendly(target) && !Camera.action?.active && Cursor.getActualType() !== Cursor.ACTION.DEFAULT) {
            Cursor.setType(Cursor.ACTION.DEFAULT);
        }
        return result;
    };
    // Emit item:use so mods can react to a consumable being used. The id is the
    // item type (ITID), resolved from the live inventory at send time -- before
    // the server consumes the stack. Wrapping the send keeps this independent of
    // which use-item packet the current packet version emits.
    const send = Network.sendPacket;
    Network.sendPacket = function (packet) {
        try {
            if (packet instanceof PACKET.CZ.USE_ITEM || (PACKET.CZ.USE_ITEM2 && packet instanceof PACKET.CZ.USE_ITEM2)) {
                const item = component('Inventory')?.getItemByIndex?.(packet.index);
                if (item) Runtime.useItem(item.ITID);
            }
        } catch { /* a hook must never break the packet send */ }
        return send.apply(this, arguments);
    };
    // Emit combat:damage for every hit the client is told about, mods' DPS
    // meters and the like. The map engine hooks these packets after init()
    // (once per map-server connection), so wrap the callback as it is hooked
    // rather than editing Entity.js. The client handles the packet either way.
    const actPackets = new Set([PACKET.ZC.NOTIFY_ACT, PACKET.ZC.NOTIFY_ACT2, PACKET.ZC.NOTIFY_ACT3].filter(Boolean));
    const skillPackets = new Set([PACKET.ZC.NOTIFY_SKILL, PACKET.ZC.NOTIFY_SKILL2, PACKET.ZC.NOTIFY_SKILL_POSITION].filter(Boolean));
    // Who the player's party is, from the same packets PartyFriends reads (its
    // own list is private): the full list, a join, a leave. A player's AID is
    // its entity GID, so the damage packets' source can be looked up here.
    const partyList = new Set([PACKET.ZC.GROUP_LIST, PACKET.ZC.GROUP_LIST2, PACKET.ZC.GROUP_LIST3].filter(Boolean));
    const partyJoin = new Set([PACKET.ZC.ADD_MEMBER_TO_GROUP, PACKET.ZC.ADD_MEMBER_TO_GROUP2, PACKET.ZC.ADD_MEMBER_TO_GROUP3, PACKET.ZC.ADD_MEMBER_TO_GROUP4].filter(Boolean));
    const partyLeave = PACKET.ZC.DELETE_MEMBER_FROM_GROUP;
    const party = new Set();
    const trackParty = (packet, pkt) => {
        if (partyList.has(packet)) { party.clear(); (pkt.groupInfo || []).forEach(m => party.add(m.AID)); }
        else if (partyJoin.has(packet)) party.add(pkt.AID);
        else if (packet === partyLeave) { if (pkt.AID === Session.AID) party.clear(); else party.delete(pkt.AID); }
    };
    // Whose hit it was, as combat:damage's `by`.
    const sourceKind = source => {
        if (source === Session.Entity?.GID) return 'me';
        if (Session.homunId && source === Session.homunId) return 'homun';
        if (Session.mercId && source === Session.mercId) return 'merc';
        if (party.has(source)) return 'party';
        if (friendlyMonsters.has(source)) return 'companion-pet';
        return 'other';
    };
    const hookPacket = Network.hookPacket;
    Network.hookPacket = function (packet, callback) {
        if (packet && (partyList.has(packet) || partyJoin.has(packet) || packet === partyLeave) && typeof callback === 'function') {
            const handle = callback;
            callback = function (pkt) {
                try { trackParty(packet, pkt); } catch { /* a hook must never break the packet handler */ }
                return handle.apply(this, arguments);
            };
        }
        const skill = skillPackets.has(packet);
        if ((skill || actPackets.has(packet)) && typeof callback === 'function') {
            const handle = callback;
            callback = function (pkt) {
                try {
                    const amount = hitDamage(pkt, { skill });
                    if (amount > 0) {
                        const source = skill ? pkt.AID : pkt.GID;
                        const by = sourceKind(source);
                        const name = by === 'me' || by === 'other' ? '' : String(EntityManager.get(source)?.display?.name || '');
                        Runtime.damage({ source, target: skill ? pkt.targetID : pkt.targetGID, amount, skill: skill ? pkt.SKID : 0, own: by === 'me', by, name });
                    }
                } catch { /* a hook must never break the packet handler */ }
                return handle.apply(this, arguments);
            };
        }
        return hookPacket.call(this, packet, callback);
    };
    Runtime.configure({
        inputState,
        shortcutConflict(keyCode) { return inputState().battleMode && Boolean(BattleMode.match(keyCode)); },
        movementState() { return { ...inputState(), position: Array.from(Session.Entity?.position || []).slice(0, 2), cameraDirection: Camera.direction, cameraAngle: Camera.angle?.[1] }; },
        destination,
        sendMove(position) {
            MapControl.onRequestStopWalk();
            Session.autoFollow = false;
            Session.moveAction = null;
            const packet = PACKETVER.value >= 20180307 ? new PACKET.CZ.REQUEST_MOVE2() : new PACKET.CZ.REQUEST_MOVE();
            packet.dest[0] = position[0]; packet.dest[1] = position[1];
            Network.sendPacket(packet);
        },
        actorPositions,
        snapshot() {
            const player = Session.Entity;
            const target = EntityManager.getFocusEntity();
            return { packetVersion: PACKETVER.value, input: inputState(),
                player: player ? { id: player.GID, characterId: Number(Session.GID) || null, name: String(player.display?.name || ''), position: Array.from(player.position).slice(0, 2), action: player.action,
                    hp: player.life.hp, maxHp: player.life.hp_max, sp: player.life.sp, maxSp: player.life.sp_max } : null,
                camera: { direction: Camera.direction },
                target: target ? { id: target.GID, class: target._job ?? target.job, name: target.display?.name || '', hp: target.life?.hp, maxHp: target.life?.hp_max } : null };
        },
        // Turn the camera by a step, honouring the same limits the mouse obeys.
        // Indoor maps clamp yaw to a narrow window (-60..-25 for prt_in), so a
        // key press there moves as far as it can and then stops, rather than
        // silently building an angle the renderer will never adopt.
        rotateCamera(degrees) {
            if (!Number.isFinite(degrees) || !Camera.angleFinal) return false;
            const indoor = DB.isIndoor(Camera.currentMap);
            const low = indoor ? Camera.indoorRotationFrom : Camera.rotationFrom;
            const high = indoor ? Camera.indoorRotationTo : Camera.rotationTo;
            const wanted = Camera.angleFinal[1] + degrees;
            const next = Math.min(high, Math.max(low, wanted));
            const moved = next !== Camera.angleFinal[1];
            Camera.angleFinal[1] = next;
            return moved;
        },
        // Attack the nearest living monster, keeping the current target while
        // it lives. Action 7 is RO's *continuous* attack: the server keeps
        // swinging until the target dies or the player does something else, so
        // there is no loop here and nothing that hunts on the player's behalf.
        // Out of reach, this walks into range and lets the queued action fire,
        // exactly as a click on the monster does.
        attackNearest() {
            const player = Session.Entity;
            if (!player || !inputState().canMove) return false;
            const MOB = player.constructor.TYPE_MOB;
            let target = EntityManager.getFocusEntity();
            if (!target || target.objecttype !== MOB || target.action === target.ACTION.DIE || isFriendly(target)) {
                target = EntityManager.getClosestEntity(player, MOB);
                // A friendly monster nearest: the nearest of the others in sight.
                if (isFriendly(target)) {
                    target = EntityManager.getEntitiesSortedByDistance?.(player, MOB)?.find(entity => !isFriendly(entity)) || null;
                }
            }
            if (!target) return false;
            const path = [];
            const count = PathFinding.search(
                player.position[0] | 0, player.position[1] | 0,
                target.position[0] | 0, target.position[1] | 0,
                player.attack_range + 1, path);
            if (!count) return false;
            // Held movement keys would otherwise send a destination on the next
            // tick and cancel the attack before the first swing lands.
            Runtime.movement.clear('attack');
            EntityManager.setFocusEntity(target);
            const attack = PACKETVER.value >= 20180307
                ? new PACKET.CZ.REQUEST_ACT2() : new PACKET.CZ.REQUEST_ACT();
            attack.action = 7;
            attack.targetGID = target.GID;
            if (count < 2) { Network.sendPacket(attack); return true; }
            Session.moveAction = attack;
            const move = PACKETVER.value >= 20180307
                ? new PACKET.CZ.REQUEST_MOVE2() : new PACKET.CZ.REQUEST_MOVE();
            move.dest[0] = path[(count - 1) * 2 + 0];
            move.dest[1] = path[(count - 1) * 2 + 1];
            Network.sendPacket(move);
            return true;
        },
        action,
        // Native target-cursor pick (api.targeting.pick) and the @command
        // channel (api.server.command); both defined above.
        beginTargeting,
        cancelTargeting,
        serverCommand,
        // api.monsters.friendly; defined above.
        markFriendly,
        // Graphics passes (api.graphics); GraphicsPasses.mjs.
        registerPass: Graphics.registerPass,
        actorColorSupported: Graphics.actorColorSupported,
        actorShadowsSupported: Graphics.actorShadowsSupported,
        graphicsHook(spec) {
            const tint = spec.actorColor;
            if (tint) spec.actorColor = actor => ACTOR_TYPES.has(actor.objecttype) ? tint(actor) : null;
            return Graphics.hook(spec);
        },
        replaceModels: Gltf.replace,
        // Plugin windows, item tables, server requests (PluginWindows.mjs).
        createWindow: Windows.createWindow,
        searchItems: Windows.searchItems,
        item: Windows.item,
        itemIcon: Windows.itemIcon,
        serverRequest: (command, text, timeout) => Windows.request(command, text, timeout, serverCommand),
        graphicsSupported: Graphics.supported,
        mapLights: Graphics.mapLights,
        // The screens before the game (api.screens); PregameScreens.mjs.
        screensSupported: Pregame.supported,
        replaceScreen: Pregame.replace,
        createStage: Pregame.createStage,
        screenImage: Pregame.image,
        // api.ui.scale: windows drawn larger or smaller (WindowScale.mjs).
        // Needs a client pinned with the fork's UI/UIScale.js.
        uiScale: WindowScale.supported() ? WindowScale : undefined,
        // api.ui.menuButton: a button in the option menu (MenuButtons.mjs).
        // Needs a client pinned with the fork's UI/MenuHooks.js.
        addMenuButton: MenuButtons.supported() ? MenuButtons.add : undefined,
        // api.players.gmLook: which parts of the GM look an admin gets. Absent
        // on a client without the fork's Session.AdminLook.
        gmLook: Session.AdminLook ? (parts = {}) => {
            for (const key of ['sprite', 'name', 'chat']) {
                if (typeof parts[key] === 'boolean') Session.AdminLook[key] = parts[key];
            }
            return { ...Session.AdminLook };
        } : undefined,
        // api.account (RememberLogin.mjs). The proof of login goes to the app
        // or the gateway, never to a plugin.
        // api.host.request (HostRoutes.mjs): the app over IPC on the host's
        // own window, /_friend/mod/ on a friend's.
        hostRequest: createHostRoutes({ invoke: window.__ELECTRON__?.core?.invoke }),
        account: createAccount({
            session: () => Session.AID ? { accountId: Session.AID, webToken: String(Session.WebToken || '').replace(/\0[\s\S]*$/, '') } : null,
            invoke: window.__ELECTRON__?.core?.invoke,
        }),
    });
    presence = startPresence({ invoke: window.__ELECTRON__?.core?.invoke, read: presenceState });
    const clear = () => Runtime.movement.clear('focus-lost');
    const compose = () => { composing = true; clear(); };
    const composed = () => { composing = false; };
    const visibility = () => { if (document.hidden) clear(); };
    window.addEventListener('blur', clear);
    window.addEventListener('compositionstart', compose, true);
    window.addEventListener('compositionend', composed, true);
    document.addEventListener('visibilitychange', visibility);
    document.addEventListener('focusin', () => { if (!inputState().canMove) clear(); });
    // Read-only diagnostics for browser/gameplay evidence. No account data,
    // state mutation or raw network access is exposed.
    Object.defineProperty(window, 'roClientDiagnostics', { configurable: true, value: Object.freeze({
        snapshot: Runtime.snapshot, lifecycle: Runtime.diagnostics,
    }) });
}

const tick = now => Runtime.movement.tick(now);
export function enterMap(name) {
    Runtime.enterMap(name);
    presence?.poke();
    // Renderer.stop() clears all callbacks during a warp; register on each map.
    Renderer.render(tick);
}
