// Run the engine's walk hook on a small grid, with only the map and combat APIs stubbed.
#include <algorithm>
#include <cassert>
#include <cstdarg>
#include <cstdint>
#include <cstdlib>
#include <vector>

using int16 = int16_t;
using int32 = int32_t;
enum directions { DIR_CENTER = -1, DIR_NORTH, DIR_NORTHWEST, DIR_WEST, DIR_SOUTHWEST,
	DIR_SOUTH, DIR_SOUTHEAST, DIR_EAST, DIR_NORTHEAST, DIR_MAX };
const int dirx[] = {0,-1,-1,-1,0,1,1,1}, diry[] = {1,1,0,-1,-1,-1,0,1};
enum { MAX_WALKPATH = 32, AREA_SIZE = 14, CELL_CHKNOPASS, CELL_CHKWALL, BL_SKILL, BCT_ENEMY,
	INF2_ISTRAP, UNT_USED_TRAPS, UNT_FIREPILLAR_ACTIVE, UNT_FIREPILLAR_WAITING, UNT_TALKIEBOX, UNT_LANDMINE };
#define OFFICIAL_WALKPATH
struct walkpath_data { unsigned char path_len, path_pos; directions path[MAX_WALKPATH]; };
struct block_list { int16 x = 5, y = 5; int id = 1, m = 0; };
struct group_data { int interval = 1000, unit_id = UNT_FIREPILLAR_WAITING, skill_id = 80, src_id = 2, party_id = 0; };
struct skill_unit : block_list { bool alive = true; int16 range = 1; group_data *group = nullptr; };
struct map_session_data : block_list {
	struct { int party_id = 42; } status;
	struct { int16 to_x = 11, to_y = 5; int target_to = 0, chaserange = 0; walkpath_data walkpath{}; } ud;
};
struct { int max_walk_path = 17; } battle_config;
static bool pop_is_companion(const map_session_data *sd) { return sd->status.party_id > 0; }
bool check_distance_xy(int x, int y, int tx, int ty, int range) {
	return std::max(std::abs(x - tx), std::abs(y - ty)) <= range;
}
bool walls[40][40] = {};
bool map_getcell(int, int x, int y, int) { return x < 0 || y < 0 || x >= 40 || y >= 40 || walls[x][y]; }
bool path_search_long(void *, int, int, int, int, int, int) { return true; }
bool skill_get_inf2(int id, int) { return id == 116; } // Land Mine. Renewal Fire Pillar lacks IsTrap.
int battle_check_target(const skill_unit *u, const map_session_data *, int) { return u->group->src_id == 2 ? 1 : -1; }
block_list target{12, 5};
block_list *map_id2bl(int) { return &target; }
skill_unit unit;
void map_foreachinallarea(int32 (*cb)(block_list *, va_list), int, int, int, int, int, int type, ...) {
	va_list ap;
	va_start(ap, type);
	cb(&unit, ap);
	va_end(ap);
}
#include "../third-party/population-engine/files/src/map/population_engine/runtime/population_companion_traps.cpp"

int main()
{
	group_data group;
	unit.group = &group;
	unit.x = 8;
	map_session_data sd;
	auto &ud = sd.ud;
	auto direct = [&]() {
		ud.walkpath = {};
		ud.walkpath.path_len = 6;
		std::fill_n(ud.walkpath.path, 6, DIR_EAST);
	};
	auto unchanged = [&]() {
		direct();
		population_engine_companion_avoid_traps(&sd);
		assert(ud.walkpath.path_len == 6);
		for (int i = 0; i < 6; ++i)
			assert(ud.walkpath.path[i] == DIR_EAST);
	};
	auto detour = [&]() {
		direct();
		population_engine_companion_avoid_traps(&sd);
		assert(!ud.walkpath.path_pos && ud.walkpath.path_len <= battle_config.max_walk_path);
		int x = sd.x, y = sd.y;
		for (int i = 0; i < ud.walkpath.path_len; ++i) {
			auto dir = ud.walkpath.path[i];
			x += dirx[dir];
			y += diry[dir];
			assert(!check_distance_xy(x, y, unit.x, unit.y, unit.range));
			assert(!map_getcell(0, x, y, CELL_CHKNOPASS));
		}
		assert(x == ud.to_x && y == ud.to_y);
	};
	detour(); // Waiting Fire Pillar cast by a monster (party_id = 0).
	unit.y = 6;
	detour(); // Original walk misses the center, still steps into range.
	unit.y = 5;
	group.unit_id = UNT_FIREPILLAR_ACTIVE;
	group.skill_id = 116; // Even when IsTrap is set, active pillars have already fired.
	unchanged();
	group.unit_id = UNT_LANDMINE;
	detour();
	group.party_id = 42;
	unchanged();
	group.party_id = 0;
	group.src_id = 3; // non-hostile
	unchanged();
	group.src_id = 2;
	group.unit_id = UNT_USED_TRAPS;
	unchanged();
	group.unit_id = UNT_LANDMINE;
	group.interval = -1;
	unchanged();
	group.interval = 1000;
	sd.status.party_id = 0;
	unchanged(); // An unpartied actor gets the normal path past that same monster.
	sd.status.party_id = 42;
	walls[6][4] = walls[6][6] = true;
	battle_config.max_walk_path = 6;
	unchanged(); // Detour too long.
	battle_config.max_walk_path = 17;
	detour();
	walls[5][4] = walls[5][6] = walls[6][4] = walls[6][6] = walls[4][5] = true;
	unchanged(); // Corridor. Diagonal wall cutting would escape it.
	walls[5][4] = walls[5][6] = walls[6][4] = walls[6][6] = walls[4][5] = false;
	unit.x = 10;
	ud.target_to = 7;
	ud.chaserange = 1;
	detour(); // Approach the monster from another side.
	assert(check_distance_xy(ud.to_x, ud.to_y, target.x, target.y, 1));
	assert(ud.to_x != target.x || ud.to_y != target.y);
	// Leave: nearest exit outside the field and the trap's trigger area.
	unit.x = 7;
	int16 tx, ty;
	CompanionTraps traps(&sd);
	assert(traps.route([](int x, int y) { return (x == 6 && y == 5) || y == 3; }, tx, ty));
	assert(ty == 3 && !traps.unsafe(tx, ty));
	// North is direction zero. Its visited marker must be nonzero.
	walkpath_data north{};
	assert(traps.route([](int x, int y) { return x == 5 && y == 8; }, tx, ty, &north));
	assert(north.path_len == 3 && north.path[0] == DIR_NORTH && north.path[2] == DIR_NORTH);
	// Exhaust the maximum search window at a map edge. Failed searches
	// leave both the endpoint and the old path untouched.
	battle_config.max_walk_path = MAX_WALKPATH;
	tx = ty = 0;
	direct();
	assert(!traps.route([](int, int) { return false; }, tx, ty, &ud.walkpath));
	assert(!tx && !ty && ud.walkpath.path_len == 6);
}
