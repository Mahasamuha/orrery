/** Only the Vikunja fields Orrery uses. Shapes verified against Vikunja v2.8.0 source. */

export interface VikunjaLabel {
  id: number;
  title: string;
  [key: string]: unknown;
}

/**
 * A task as returned by the API. The index signature keeps unknown fields so that
 * update_task can send back everything it read (POST /tasks/{id} overwrites every field).
 */
export interface VikunjaTask {
  id: number;
  title: string;
  description?: string;
  done?: boolean;
  done_at?: string | null;
  due_date?: string | null;
  priority?: number;
  project_id: number;
  identifier?: string;
  index?: number;
  percent_done?: number;
  repeat_after?: number;
  labels?: VikunjaLabel[] | null;
  created?: string;
  updated?: string;
  [key: string]: unknown;
}

/** Body for create/update: a task without the server-assigned id. */
export type VikunjaTaskWrite = Record<string, unknown>;

export interface VikunjaProject {
  id: number;
  title: string;
  description?: string;
  parent_project_id?: number | null;
  is_archived?: boolean;
  [key: string]: unknown;
}

export interface VikunjaUser {
  id: number;
  username: string;
  [key: string]: unknown;
}

export interface VikunjaOidcProvider {
  name?: string;
  key: string;
  /** The provider's authorization endpoint (Vikunja exposes the OIDC `authorization_endpoint`). */
  auth_url: string;
  client_id: string;
  scope?: string;
}

export interface VikunjaInfo {
  auth?: {
    openid_connect?: {
      enabled?: boolean;
      providers?: VikunjaOidcProvider[] | null;
    };
  };
  [key: string]: unknown;
}
