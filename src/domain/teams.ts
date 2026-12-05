import type { Role } from "../config.js";
import type pg from "pg";
import { tx, type Client, type Db } from "../db/pool.js";
import { notFound } from "../errors.js";

export interface TeamAccess {
  role: Role;
  coveredTeamIds: string[] | null;
  leadTeamIds: string[];
}

// Call within a transaction, then recheck authorization after acquiring the lock.
export async function lockTeamOrg(c: Client, orgId: string): Promise<void> {
  await c.query("SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE", [orgId]);
}

// Call only within a transaction, before checking access and locking event rows.
export async function lockTeamAccess(c: Client, orgId: string): Promise<void> {
  await c.query("SELECT id FROM orgs WHERE id = $1 FOR SHARE", [orgId]);
}

export async function withTeamRead<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return tx(db, async (c) => {
    await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    return fn(c);
  });
}

export async function loadTeamAccess(c: Client, orgId: string, userId: string): Promise<TeamAccess> {
  if (orgId.includes("\0") || userId.includes("\0")) throw notFound("Organization");
  const { rows: [access] } = await c.query<TeamAccess>(
    `WITH RECURSIVE assigned AS (
       SELECT tm.team_id, tm.role
         FROM team_memberships tm
        WHERE tm.org_id = $1 AND tm.user_id = $2
     ), coverage AS (
       SELECT team_id, role = 'lead' AS is_lead FROM assigned
       UNION
       SELECT t.id, coverage.is_lead
         FROM coverage JOIN teams t ON t.org_id = $1 AND t.parent_team_id = coverage.team_id
     )
     SELECT m.role,
            CASE WHEN m.role = 'owner' OR NOT EXISTS (SELECT 1 FROM assigned) THEN NULL
                 ELSE ARRAY(SELECT DISTINCT team_id FROM coverage ORDER BY team_id) END AS "coveredTeamIds",
            ARRAY(SELECT DISTINCT team_id FROM coverage WHERE is_lead ORDER BY team_id) AS "leadTeamIds"
       FROM memberships m WHERE m.org_id = $1 AND m.user_id = $2`,
    [orgId, userId],
  );
  if (!access) throw notFound("Organization");
  return access;
}

export function canCoverTeam(access: TeamAccess, teamId: string | null): boolean {
  return teamId === null || access.coveredTeamIds === null || access.coveredTeamIds.includes(teamId);
}
