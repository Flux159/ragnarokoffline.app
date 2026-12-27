'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('companions avoid hostile trigger areas on walks, chases and Leave', t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-traps-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const exe = path.join(dir, process.platform === 'win32' ? 'traps.exe' : 'traps');
	const build = spawnSync(process.env.CXX || 'c++',
		['-std=c++17', path.join(__dirname, 'companion-traps.cpp'), '-o', exe], { encoding: 'utf8' });
	if (build.error?.code === 'ENOENT')
		return t.skip('no C++ compiler available');
	assert.equal(build.status, 0, build.stderr);
	const run = spawnSync(exe, [], { encoding: 'utf8' });
	assert.equal(run.status, 0, run.stderr);
});
