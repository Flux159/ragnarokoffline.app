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
    let calls = 0;
    runtime.configure({ actorPositions: () => {
        calls++;
        return [
            Object.assign([3.5, 6], { objecttype: 0, isSelf: true }),
            Object.assign([3.5, 6], { objecttype: 0, isSelf: false }),
            Object.assign([12, 4.25], { objecttype: -7, isSelf: false }),
        ];
    } });
    const pairs = api.actors.positions();
    assert.deepEqual(pairs.map(([x, y]) => [x, y]), [[3.5, 6], [3.5, 6], [12, 4.25]]);
    assert.deepEqual(pairs.map(p => [p.objecttype, p.isSelf]), [[0, true], [0, false], [-7, false]]);
    assert.ok(pairs.every(p => p.length === 2));
    assert.equal(calls, 1);
    scope.dispose();
    assert.deepEqual(api.actors.positions(), []);
    assert.equal(calls, 1, 'disposed plugin does not query the bridge');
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

test('actor color uses the existing hook scope, binding and disposal', async () => {
    const { createRuntime } = await runtimeModule;
    const runtime = createRuntime();
    const scope = runtime.scope('tint');
    const { graphics } = scope.api;
    assert.equal(graphics.actorColorSupported(), false);
    let active;
    runtime.configure({
        actorColorSupported: () => true,
        graphicsHook(hook) { active = hook; return () => { active = null; }; },
    });
    assert.equal(graphics.actorColorSupported(), true);
    graphics.hook({
        color: [0.2, 0.4, 1],
        actorColor(actor) { return actor.isSelf ? this.color : null; },
    });
    assert.deepEqual(active.actorColor({ isSelf: true }), [0.2, 0.4, 1]);
    assert.equal(active.actorColor({ isSelf: false }), null);
    scope.dispose();
    assert.equal(active, null);
});

test('actor shadow overrides are optional and removed on unload', async () => {
    const { createRuntime } = await runtimeModule;
    const runtime = createRuntime();
    const scope = runtime.scope('example');
    const graphics = scope.api.graphics;
    assert.equal(graphics.actorShadowsSupported(), false);
    let active;
    runtime.configure({
        actorShadowsSupported: () => true,
        graphicsHook(spec) {
            active = spec;
            return () => { active = null; };
        },
    });
    assert.equal(graphics.actorShadowsSupported(), true);
    graphics.hook({ tint: [0.1, 0.2, 0.3], actorShadows() { return { mode: 'projected', color: this.tint }; } });
    assert.deepEqual(active.actorShadows(), { mode: 'projected', color: [0.1, 0.2, 0.3] });
    scope.dispose();
    assert.equal(active, null);
    assert.equal(graphics.actorShadowsSupported(), false);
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
