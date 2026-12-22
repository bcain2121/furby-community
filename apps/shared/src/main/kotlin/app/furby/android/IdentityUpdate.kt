package app.furby.android

internal data class IdentityUpdateResult(val state: FurbyState, val sameRoute: Boolean)

/** A completed edit can refresh its identity without taking over a newer navigation choice. */
internal fun applyIdentityUpdate(
    current: FurbyState,
    expected: Agent,
    updated: Agent,
    origin: NavigationEntry,
    destination: AppPage,
): IdentityUpdateResult {
    require(
        updated.id == expected.id &&
            updated.kind == expected.kind &&
            updated.parentId == expected.parentId &&
            updated.mainThreadId == expected.mainThreadId &&
            updated.revision >= expected.revision
    ) {
        "The returned identity does not match the edited profile."
    }
    require(destination !in AppDestination.entityPages)
    val agents =
        current.agents.map { existing ->
            if (existing.id == updated.id && existing.revision <= updated.revision) updated
            else existing
        }
    val sameRoute = current.route == origin
    return IdentityUpdateResult(
        current.copy(
            agents = agents,
            route = if (sameRoute) current.route.moveTo(page = destination) else current.route,
        ),
        sameRoute,
    )
}
