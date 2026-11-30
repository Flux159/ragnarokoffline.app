# Level Up

Talk to the Level Trainer in Prontera to raise either your base level or job
level by 1, 5, 10, or to the active class's maximum level.

The NPC uses rAthena's native level parameter setter. The server applies its
class-specific level cap and updates the normal level-derived state, including
status points for base levels and skill points for job levels. As with the
native setter, the experience bar for the level changed is reset; the other
experience bar is left alone. This sets levels directly instead of awarding
experience, so it does not run the usual experience-granted level-up event
hooks or effects.

Install **level-up** from Settings → Mods → Find Mods. The mod is optional and
does not change class or levels until a character uses the NPC.
