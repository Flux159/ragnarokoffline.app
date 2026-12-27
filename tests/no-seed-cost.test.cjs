'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

test('Call Homunculus removes only the Seed from the items rAthena selected', t => {
  const lua = ['lua5.4', 'lua', 'lua5.1'].find(bin => spawnSync(bin, ['-v']).status === 0);
  if (!lua) {
    assert.ok(!process.env.REQUIRE_LUA, 'REQUIRE_LUA is set, but no Lua interpreter was found');
    return t.skip('no Lua interpreter');
  }
  const mod = path.join(__dirname, '../registry/mods/no-seed-cost/lua/call_homunculus.lua');
  const input = `
    local hook
    function skill(name, hooks)
      assert(name == "AM_CALLHOMUN")
      hook = hooks.cost
    end
    ${fs.readFileSync(mod, 'utf8')}
    local function check(items, expected)
      local cost = {items = items, sp = 10}
      hook({}, cost)
      assert(cost.sp == 10 and #cost.items == #expected)
      for i, item in ipairs(expected) do assert(cost.items[i] == item) end
    end
    local embryo = {item = "Germination_Breed", amount = 1}
    local seed = {item = "Seed_Of_Life", amount = 1}
    local extra = {item = "Red_Potion", amount = 2}
    check({embryo}, {embryo})
    check({seed}, {})
    check({seed, extra}, {extra})
    check({}, {})
  `;
  const result = spawnSync(lua, ['-'], { input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
