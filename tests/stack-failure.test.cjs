'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const main = read('electron/main.js');
const logged = [];
const failure = vm.runInNewContext('(' + main.match(/function stackFailure\([^]*?\n\}/)[0] + ')',
	{ appLog: line => logged.push(line) });
// Use the actual last line from the supervisor, so changes to the wording
// cannot silently bring back the wall of mod messages.
const policy = read('stack/src/hosting.rs').match(/"(\{count\} enabled GM\/admin [^"]+)"/)[1].replace('{count}', '2');

test('Apply, startup and Repair show the account remedy and log the full mod list', () => {
	const progress = 'Starting…\r\n' + 'mods: entries added after another mod\r\n'.repeat(60);
	const err = 'mods: player-commands supplies conf/groups.yml\r\n' + policy + '\r\n';
	for (const verb of ['up', 'repair']) {
		assert.equal(failure(verb, 1, progress, err), policy);
		assert.equal(logged.pop(), verb + ' failed: ' + (progress + err).trim());
	}
});

test('unrelated failures retain context and the exit code fallback', () => {
	assert.equal(failure('up', 1, 'Starting…\n', 'Cannot load a mod\nSee the log\n'), 'Starting…\nCannot load a mod\nSee the log');
	assert.equal(failure('up', 1, '', policy + '\nOther failure'), policy + '\nOther failure');
	assert.equal(failure('down', 1, 'Output\n', policy), 'Output\n' + policy);
	assert.equal(failure('repair', 3, '', ''), 'the supervisor exited with code 3');
});
