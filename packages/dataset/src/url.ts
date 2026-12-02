/**
 * The local Postgres 18 cluster, over its Unix socket: peer authentication as the
 * logged-in user, so no password is stored anywhere. Override with DATABASE_URL.
 */
export const DEFAULT_DATABASE_URL = "postgres:///tutomation?host=/var/run/postgresql&port=5433"
