// Copyright (c) rAthena Dev Teams - Licensed under GNU GPL
// RAGNAROKMAC: included by population_engine.cpp before the strategy rules.
// Take one snapshot per walk. Nothing is marked impassable on the shared map.

#include <deque>

static bool pop_is_companion(const map_session_data *sd);

class CompanionTraps {
	struct Trap { int16 x, y, range; };
	const map_session_data *sd;
	std::vector<Trap> traps;

	static int32 collect(block_list *bl, va_list ap)
	{
		auto *scan = va_arg(ap, CompanionTraps *);
		const auto *unit = static_cast<const skill_unit *>(bl);
		const auto &group = unit->group;
		if (!unit->alive || !group || unit->range < 0 || group->interval == -1
			|| group->unit_id == UNT_USED_TRAPS || group->unit_id == UNT_FIREPILLAR_ACTIVE
			|| group->unit_id == UNT_TALKIEBOX)
			return 0;
		// Renewal's waiting Fire Pillar does not have IsTrap. Both eras
		// test the unit's trigger range, not just its tile or damage splash.
		if (group->unit_id != UNT_FIREPILLAR_WAITING && !skill_get_inf2(group->skill_id, INF2_ISTRAP))
			return 0;
		if (group->src_id == scan->sd->id
			|| (group->party_id != 0 && group->party_id == scan->sd->status.party_id)
			|| battle_check_target(unit, scan->sd, BCT_ENEMY) <= 0)
			return 0;
		scan->traps.push_back({unit->x, unit->y, unit->range});
		return 0;
	}

public:
	bool unsafe(int x, int y) const
	{
		for (const Trap &trap : traps)
			if (check_distance_xy(x, y, trap.x, trap.y, trap.range))
				return true;
		return false;
	}

	explicit CompanionTraps(const map_session_data *actor) : sd(actor)
	{
		if (!pop_is_companion(sd))
			return;
		// Include units just outside the walk whose trigger area overlaps it.
		const int r = battle_config.max_walk_path + AREA_SIZE;
		map_foreachinallarea(collect, sd->m, sd->x - r, sd->y - r, sd->x + r, sd->y + r, BL_SKILL, this);
	}

	bool crosses(const walkpath_data &path) const
	{
		if (traps.empty())
			return false;
		int x = sd->x, y = sd->y;
		for (int i = path.path_pos; i < path.path_len; ++i) {
			const auto dir = path.path[i];
			if (dir <= DIR_CENTER || dir >= DIR_MAX)
				return false;
			x += dirx[dir];
			y += diry[dir];
			if (unsafe(x, y))
				return true;
		}
		return false;
	}

	// Breadth first, so the first acceptable cell needs the fewest steps.
	// Each cell is queued once. The start itself may already be on a trap.
	template<class Goal>
	bool route(Goal goal, int16 &tx, int16 &ty, walkpath_data *path = nullptr) const
	{
		if (traps.empty())
			return false;
		constexpr int span = 2 * MAX_WALKPATH + 1;
		unsigned char entered[span][span] = {};
		auto step = [&](int x, int y) -> unsigned char & {
			return entered[MAX_WALKPATH + x - sd->x][MAX_WALKPATH + y - sd->y];
		};
		step(sd->x, sd->y) = DIR_MAX + 1;
		struct Cell { int x, y, depth; };
		std::deque<Cell> open{{sd->x, sd->y, 0}};
		auto wall = [&](int x, int y) { return map_getcell(sd->m, x, y, CELL_CHKNOPASS); };
		while (!open.empty()) {
			const Cell cell = open.front();
			open.pop_front();
			if (cell.depth >= battle_config.max_walk_path || cell.depth >= MAX_WALKPATH)
				continue;
			for (auto dir : {DIR_NORTH, DIR_WEST, DIR_SOUTH, DIR_EAST, DIR_NORTHWEST, DIR_SOUTHWEST, DIR_SOUTHEAST, DIR_NORTHEAST}) {
				int x = cell.x + dirx[dir], y = cell.y + diry[dir];
				if (step(x, y) || wall(x, y) || unsafe(x, y))
					continue;
				// Match path_search: a diagonal cannot cut the corner of a wall.
				if (dirx[dir] && diry[dir] && (wall(cell.x, y) || wall(x, cell.y)))
					continue;
				step(x, y) = dir + 1;
				const int depth = cell.depth + 1;
				bool found = goal(x, y);
#ifdef OFFICIAL_WALKPATH
				if (found && depth > 14 && !path_search_long(nullptr, sd->m, sd->x, sd->y, x, y, CELL_CHKNOPASS))
					found = false;
#endif
				if (!found) {
					open.push_back({x, y, depth});
					continue;
				}
				tx = x;
				ty = y;
				if (!path)
					return true; // Leave only needs the destination.
				path->path_pos = 0;
				path->path_len = depth;
				for (int i = depth - 1; i >= 0; --i) {
					const auto d = static_cast<directions>(step(x, y) - 1);
					path->path[i] = d;
					x -= dirx[d];
					y -= diry[d];
				}
				return true;
			}
		}
		return false;
	}
};

// Called after unit_walktoxy_sub has shortened a chase to the requested range.
// Keep the original walk intact when no legal detour reaches the destination.
void population_engine_companion_avoid_traps(map_session_data *sd)
{
	auto &ud = sd->ud;
	CompanionTraps traps(sd);
	if (!traps.crosses(ud.walkpath))
		return;
	const auto *target = ud.target_to && ud.chaserange > 0 ? map_id2bl(ud.target_to) : nullptr;
	if (!target && traps.unsafe(ud.to_x, ud.to_y))
		return;
	traps.route([&](int x, int y) {
		if (x == ud.to_x && y == ud.to_y)
			return true;
		// The chosen side of a monster may itself be mined.
		return target && target->m == sd->m && (x != target->x || y != target->y)
			&& check_distance_xy(x, y, target->x, target->y, ud.chaserange)
			&& path_search_long(nullptr, sd->m, x, y, target->x, target->y, CELL_CHKWALL);
	}, ud.to_x, ud.to_y, &ud.walkpath);
}
