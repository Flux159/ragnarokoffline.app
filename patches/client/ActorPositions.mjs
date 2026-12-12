// Keep the actor allowlist and exclusions identical for both on-demand queries.
export function actorPositions(Entity, entities, player, isFriendly, typed) {
    const positions = [];
    entities.forEach(entity => {
        if (entity.remove_tick) return;
        const p = entity.position;
        if (!Number.isFinite(p?.[0]) || !Number.isFinite(p[1])) return;
        let kind;
        switch (entity.objecttype) {
            case Entity.TYPE_PC:
            case Entity.TYPE_DISGUISED:
                kind = 'otherPlayer';
                break;
            case Entity.TYPE_NPC:
            case Entity.TYPE_NPC2:
                if (entity._job === 111 || entity._job === 139) return;
                kind = 'npc';
                break;
            case Entity.TYPE_MOB:
                kind = typed && isFriendly(entity) ? 'other' : 'enemy';
                break;
            case Entity.TYPE_NPC_ABR:
            case Entity.TYPE_NPC_BIONIC:
            case Entity.TYPE_PET:
            case Entity.TYPE_HOM:
            case Entity.TYPE_MERC:
            case Entity.TYPE_ELEM:
            case Entity.TYPE_WUG:
            case Entity.TYPE_FALCON:
                kind = 'other';
                break;
            default: return;
        }
        positions.push(typed ? { x: p[0], y: p[1], kind: entity === player ? 'player' : kind } : [p[0], p[1]]);
    });
    return positions;
}
