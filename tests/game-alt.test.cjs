'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const preload = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
function page(platform, protocol) {
	const window = new EventTarget();
	vm.runInNewContext(preload, {
		window, location: { protocol }, process: { platform },
		require: () => ({ contextBridge: { exposeInMainWorld() {} }, ipcRenderer: { sendSync() {} } }),
	});
	return window;
}

function send(window, key, props = {}, type = 'keydown') {
	const event = Object.assign(new Event(type, { cancelable: true }), { key, ...props });
	window.dispatchEvent(event);
	return event.defaultPrevented;
}

test('Alt alone stays in the game while the client still sees the whole chord', () => {
	for (const [os, protocol] of [['win32', 'http:'], ['linux', 'https:']]) {
		const window = page(os, protocol);
		const seen = [];
		for (const type of ['keydown', 'keyup']) window.addEventListener(type, e => seen.push(e.key));
		assert.equal(send(window, 'Alt', { altKey: true }), true);
		assert.equal(send(window, 'E', { altKey: true }), false);
		assert.equal(send(window, 'E', { altKey: true }, 'keyup'), false);
		assert.equal(send(window, 'Alt', {}, 'keyup'), false);
		assert.deepEqual(seen, ['Alt', 'E', 'E', 'Alt']);
		for (const flag of ['ctrlKey', 'metaKey', 'shiftKey', 'isComposing'])
			assert.equal(send(window, 'Alt', { [flag]: true }), false);
		assert.equal(send(window, 'AltGraph'), false);
	}
});

test('local pages and the macOS Option key retain their default behavior', () => {
	for (const [os, protocol] of [['win32', 'file:'], ['linux', 'file:'], ['darwin', 'http:']])
		assert.equal(send(page(os, protocol), 'Alt'), false);
});
