export const leavingSchema = "CREATE TABLE entity_leaving (scope TEXT PRIMARY KEY, until TEXT NOT NULL) WITHOUT ROWID";

export const messageTime = "replace(e.body ->> '$.timestamp', '+', '~')";

const isLeaving = `l.scope = e.scope AND e.kind = 'message' AND l.until >= CASE WHEN e.removed_at IS NULL THEN ${messageTime} END`;

const isNoneLeaving = "NOT EXISTS (SELECT 1 FROM entity_leaving)";

export const stays = `(${isNoneLeaving} OR NOT EXISTS (SELECT 1 FROM entity_leaving l WHERE ${isLeaving}))`;

export const staysIn = (event: string) => `(${isNoneLeaving} OR NOT EXISTS (SELECT 1 FROM entity e CROSS JOIN entity_leaving l ON ${isLeaving} WHERE e.kind = ${event}.kind AND e.id = ${event}.id))`;
