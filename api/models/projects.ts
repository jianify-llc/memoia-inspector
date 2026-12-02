import type { IssuedKey, KeyCreate, Keys, ManagedProject, Projects, ProjectUpdate } from "@jianify/memoia";
import { scopeHeaders, type ProjectScope } from "@/api/models/memobase";
import service, { type Res } from "@/api/http";

const path = (project: string) => `/api/memoia/projects/${encodeURIComponent(project)}`;
export const ADMIN_PAGE_SIZE = 20;
export const listProjects = (scope: ProjectScope, page: number, signal?: AbortSignal): Promise<Res<Projects>> => service.get("/api/memoia/projects", { limit: ADMIN_PAGE_SIZE, offset: page * ADMIN_PAGE_SIZE }, scopeHeaders(scope), signal);
export const createProject = (scope: ProjectScope, projectId: string): Promise<Res<ManagedProject>> => service.post("/api/memoia/projects", { project_id: projectId }, scopeHeaders(scope));
export const updateProject = (scope: ProjectScope, project: string, input: ProjectUpdate): Promise<Res<ManagedProject>> => service.patch(path(project), input, scopeHeaders(scope));
export const listKeys = (scope: ProjectScope, project: string, page: number, signal?: AbortSignal): Promise<Res<Keys>> => service.get(`${path(project)}/keys`, { limit: ADMIN_PAGE_SIZE, offset: page * ADMIN_PAGE_SIZE }, scopeHeaders(scope), signal);
export const createKey = (scope: ProjectScope, project: string, input: KeyCreate): Promise<Res<IssuedKey>> => service.post(`${path(project)}/keys`, input, scopeHeaders(scope));
export const revokeKey = (scope: ProjectScope, project: string, keyId: string): Promise<Res<null>> => service.delete(`${path(project)}/keys/${encodeURIComponent(keyId)}`, undefined, scopeHeaders(scope));
