-- rAthena has already selected the Embryo for creation or the Seed for
-- recall. An amount of zero still requires the item in inventory.
skill("AM_CALLHOMUN", {
  cost = function(c, cost)
    for i = #cost.items, 1, -1 do
      if cost.items[i].item == "Seed_Of_Life" then
        table.remove(cost.items, i)
      end
    end
  end,
})
