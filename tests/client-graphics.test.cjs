'use strict';
// api.graphics: the client API side of plugin graphics passes. The GL side
// (patches/client/GraphicsPasses.mjs) needs a browser; this checks what a
// plugin is allowed to hand over, and that its passes go when it does.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const runtimeModule = import('../patches/client/ExtensionRuntime.mjs');

test('mods can read actor coordinate pairs on demand and stop receiving them on disposal', async () => {
    const { createRuntime } = await runtimeModule;
    const runtime = createRuntime();
    const scope = runtime.scope('positions');
    const { api } = scope;
    assert.ok(Object.isFrozen(api.actors));
    assert.deepEqual(api.actors.positions(), []);
    assert.deepEqual(api.actors.typedPositions(), []);
    let calls = 0;
    runtime.configure({
        actorPositions: () => { calls++; return [[3.5, 6], [12, 4.25]]; },
        typedActorPositions: () => { calls++; return [{ x: 3, y: 4, kind: 'npc' }]; },
    });
    assert.deepEqual(api.actors.positions(), [[3.5, 6], [12, 4.25]]);
    assert.deepEqual(api.actors.typedPositions(), [{ x: 3, y: 4, kind: 'npc' }]);
    assert.equal(calls, 2);
    scope.dispose();
    assert.deepEqual(api.actors.typedPositions(), []);
    assert.deepEqual(api.actors.positions(), []);
    assert.equal(calls, 2, 'disposed plugin does not query the bridge');
});

test('typed positions use the same visible actors, even on a shared tile', async () => {
    const { actorPositions } = await import('../patches/client/ActorPositions.mjs');
    const types = { TYPE_PC: 0, TYPE_DISGUISED: 1, TYPE_MOB: 5, TYPE_NPC: 6, TYPE_PET: 7,
        TYPE_HOM: 8, TYPE_MERC: 9, TYPE_ELEM: 10, TYPE_NPC2: 12, TYPE_NPC_ABR: 13,
        TYPE_NPC_BIONIC: 14, TYPE_WUG: -7, TYPE_FALCON: -6 };
    const actor = (objecttype, extra) => ({ objecttype, position: [1.5, 2, 9], GID: 42, ...extra });
    const player = actor(types.TYPE_PC);
    const friendly = actor(types.TYPE_MOB);
    const enemy = actor(types.TYPE_MOB, { position: [8, 4] });
    const actors = [player, actor(types.TYPE_PC), actor(types.TYPE_DISGUISED),
        actor(types.TYPE_NPC), actor(types.TYPE_NPC2), enemy, friendly,
        ...[7, 8, 9, 10, 13, 14, -7, -6].map(type => actor(type)),
        actor(6, { _job: 111 }), actor(12, { _job: 139 }), actor(5, { remove_tick: 1 }),
        actor(5, { position: [NaN, 2] }), actor(2), actor(-1), actor(3)];
    const readFlat = () => actorPositions(types, actors, player, () => assert.fail('unexpected lookup'), false);
    const read = () => actorPositions(types, actors, player, entity => entity === friendly, true);
    const rows = read();
    assert.deepEqual(rows.map(row => row.kind), ['player', 'otherPlayer', 'otherPlayer',
        'npc', 'npc', 'enemy', ...Array(9).fill('other')]);
    assert.deepEqual(rows[5], { x: 8, y: 4, kind: 'enemy' });
    assert.deepEqual(readFlat(), rows.map(({ x, y }) => [x, y]));
    rows[0].x = 0;
    assert.deepEqual(read()[0], { x: 1.5, y: 2, kind: 'player' });
});

test('a pass is handed to the bridge checked, and removed when the plugin is disposed', async () => {
    const { createRuntime } = await runtimeModule;
    const runtime = createRuntime();
    const added = [];
    let removed = 0;
    runtime.configure({
        registerPass: (spec, report) => { added.push({ spec, report }); return () => { removed++; }; },
        graphicsSupported: () => true,
        mapLights: () => [{ x: 10, y: 20, height: 3, color: [1, 0.8, 0.5], radius: 4 }],
    });
    const scope = runtime.scope('graphics-plus');
    const enabled = () => true;
    const remove = scope.api.graphics.registerPass({ name: 'Grade', fragment: 'void main() { fragColor = texture(uTexture, vUv); }', enabled, extra: 'ignored' });
    assert.equal(added.length, 1);
    assert.deepEqual(Object.keys(added[0].spec).sort(), ['enabled', 'fragment', 'name', 'uniforms']);
    assert.equal(added[0].spec.name, 'Grade');
    assert.equal(added[0].spec.enabled, enabled);
    assert.equal(added[0].spec.uniforms, undefined);
    assert.equal(typeof added[0].report, 'function');
    assert.equal(scope.api.graphics.supported(), true);
    assert.deepEqual(scope.api.graphics.lights(), [{ x: 10, y: 20, height: 3, color: [1, 0.8, 0.5], radius: 4 }]);
    assert.ok(Object.isFrozen(scope.api.graphics.lights()));

    remove();
    assert.equal(removed, 1, 'the returned function removes it');
    scope.api.graphics.registerPass({ fragment: 'void main() {}' });
    scope.dispose();
    assert.equal(removed, 2, 'disposing the plugin removes what is left');
});

test('map hooks go to the renderer named for their plugin, and are taken out with it', async () => {
    const { createRuntime } = await runtimeModule;
    const runtime = createRuntime();
    const added = [];
    let removed = 0;
    runtime.configure({ graphicsHook: hook => { added.push(hook); return () => { removed++; }; } });
    const scope = runtime.scope('graphics-plus');
    const seen = [];
    const spec = { name: 'Grass', render(stage) { seen.push([stage, this === spec]); }, replaces: ['water', 'ground'], extra: 1 };
    scope.api.graphics.hook(spec);
    assert.equal(added.length, 1);
    assert.equal(added[0].name, 'graphics-plus: Grass');
    assert.deepEqual(added[0].replaces, ['water'], 'only the water stage can be taken over');
    assert.equal(added[0].init, undefined);
    added[0].render('models');
    assert.deepEqual(seen, [['models', true]], 'called on the plugin\'s own object');
    assert.throws(() => scope.api.graphics.hook('grass'), TypeError);
    scope.dispose();
    assert.equal(removed, 1);
    assert.throws(() => scope.api.graphics.hook({}), /disposed/);
});

test('what is not a shader is refused before it reaches the GPU', async () => {
    const { createRuntime } = await runtimeModule;
    const runtime = createRuntime();
    runtime.configure({ registerPass: () => () => {} });
    const { api } = runtime.scope('bad');
    assert.throws(() => api.graphics.registerPass(), TypeError);
    assert.throws(() => api.graphics.registerPass({ fragment: 42 }), TypeError);
    assert.throws(() => api.graphics.registerPass({ fragment: 'no entry point' }), TypeError);
    assert.throws(() => api.graphics.registerPass({ fragment: 'void main(){}' + ' '.repeat(70000) }), TypeError);
});

test('on a client without graphics passes, registering does nothing and says so', async () => {
    const { createRuntime } = await runtimeModule;
    const runtime = createRuntime();
    const { api } = runtime.scope('old-client');
    assert.equal(api.graphics.supported(), false);
    assert.equal(typeof api.graphics.registerPass({ fragment: 'void main() {}' }), 'function');
    assert.deepEqual(api.graphics.lights(), []);
});
