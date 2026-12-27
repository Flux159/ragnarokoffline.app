'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');

test('built-in loot stalls no longer roll stacks of thousands', () => {
	const stock = read('third-party/population-engine/files/db/population_vendors.yml');
	for (const key of ['field_drops', 'dungeon_drops']) {
		const entry = stock.split('  - VendorKey: "' + key + '"\n')[1].split('\n  - VendorKey:')[0];
		assert.match(entry, /^    MaxAmount: \[1, 30\]/m);
	}
});

test('pre-renewal sell pools keep 1z ammo and exclude placeholder loot', () => {
	const vendors = read('registry/mods/prontera-vendors/pre-re/db/population_vendors.yml');
	const stalls = vendors.split('\n  - VendorKey:').filter(entry => !entry.includes('Buying: true'));
	const cheap = new Set();
	for (const stall of stalls) {
		for (const row of stall.matchAll(/\{ Item: (\w+), Amount: \d+, Price: \[1, 2\]/g))
			cheap.add(row[1]);
	}
	assert.deepEqual(cheap, new Set(['Arrow', 'Bullet']));
	assert.doesNotMatch(stalls.join('\n'), /Item: (Crystal_Of_Snow|Pierre_Treasurebox),/);
});
